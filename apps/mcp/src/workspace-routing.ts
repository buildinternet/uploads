/**
 * Per-call workspace choice for the hosted MCP. An OAuth token on `/mcp`
 * carries every workspace its user belongs to (`workspaces` claim), but the
 * request authenticates as the default one (picked at consent, else the oldest membership). A call
 * moves to another of those workspaces when it names one with `workspace`,
 * or when its `repo` is bound to one, so a person in two workspaces gets
 * the right one per repo without a second connector.
 *
 * A call whose `repo` is linked to a workspace the user isn't in can still
 * run there when uploads-api says the user may upload for that repo as a
 * GitHub collaborator (`collaboratorWorkspace`, from `/github/repo-link`).
 * uploads-api checks every request of the routed call again, so this only
 * picks the workspace; it grants nothing.
 *
 * `up_` tokens, the `/<workspace>/mcp` route and single-workspace users have
 * no `choices`: their tools get no `workspace` argument, and only move by
 * `repo` to a collaborator workspace (when `collaboratorWorkspace` is set).
 */
import { usage, type McpTool } from "@buildinternet/uploads/mcp";
import { AppError } from "@uploads/errors";
import type { WorkspacePolicy } from "./session";

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

/** `owner/name` from `repo`, or from `feed_create`'s `github` (`owner/name#1` or a github.com URL). */
export function repoFromArgs(args: Record<string, unknown>): string | null {
  if (typeof args.repo === "string" && REPO_RE.test(args.repo)) return args.repo;
  if (typeof args.github !== "string") return null;
  const match = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)(?:#|\/|$)/.exec(args.github);
  return match ? match[1]! : null;
}

export const WORKSPACE_ARG_SCHEMA = {
  type: "string",
  description:
    "Workspace to act in, when you belong to more than one (`whoami` lists them). Omit it: a call with `repo` uses the workspace that repo is linked to, otherwise your default.",
} as const;

/**
 * Which workspace a call runs in. An explicit `requested` must be one this
 * connection may use. Without one, `repoWorkspace` (the repo's bound
 * workspace) wins when the user belongs to it; otherwise the default.
 */
export function chooseWorkspace(opts: {
  defaultName: string;
  choices: readonly string[] | undefined;
  requested?: string;
  repoWorkspace?: string | null;
}): string {
  const { defaultName, choices, requested, repoWorkspace } = opts;
  const allowed = choices ?? [defaultName];
  if (requested !== undefined) {
    if (allowed.includes(requested)) return requested;
    usage(
      choices
        ? `you are not a member of workspace "${requested}"; this connection can use: ${allowed.join(", ")}`
        : `this token only acts in workspace "${defaultName}"`,
    );
  }
  if (choices && repoWorkspace && choices.includes(repoWorkspace)) return repoWorkspace;
  return defaultName;
}

type RoutingOptions = {
  defaultName: string;
  choices: readonly string[] | undefined;
  /** Whether `repo` is linked to workspace `name` (uploads-api `github/repo-link`). */
  linkedTo: (name: string, repo: string) => Promise<boolean>;
  /**
   * The workspace `repo` is linked to, when the user isn't a member there
   * but may upload for the repo as a GitHub collaborator; else null. Unset
   * on routes pinned to one workspace.
   */
  collaboratorWorkspace?: (repo: string) => Promise<string | null>;
  /**
   * Tools a collaborator's call may be routed for: the ones whose API calls
   * the collaborator grant allows (repo-collaborator.ts). Others stay in the
   * user's own workspaces. Unset means every tool that takes a repo.
   */
  collaboratorTools?: ReadonlySet<string>;
  /**
   * Workspace `name`'s policy (uploads-api `mcp/session`); throws if it is
   * gone. `repo` is the call's, which a collaborator's session needs.
   */
  policyFor: (name: string, repo?: string) => Promise<WorkspacePolicy>;
  toolsFor: (policy: WorkspacePolicy, name: string) => McpTool[];
};

/**
 * Wraps each tool so a call can run in another workspace: adds the optional
 * `workspace` argument (with two or more choices) and, when the chosen
 * workspace differs from the default, runs the same tool built for that
 * workspace via `toolsFor`.
 */
export function withWorkspaceRouting(tools: McpTool[], opts: RoutingOptions): McpTool[] {
  const choosable = (opts.choices?.length ?? 0) >= 2;
  // Nothing to choose and no repo routing: keep the schemas (and tools/list) as they were.
  if (!choosable && !opts.collaboratorWorkspace) return tools;
  return tools.map((tool) => {
    const schema = tool.inputSchema as { properties?: Record<string, unknown> };
    if (!schema.properties || "workspace" in schema.properties) return tool;
    // Repo routing only applies to tools that take a repo and that the
    // collaborator grant covers.
    const collaborates =
      !!opts.collaboratorWorkspace &&
      ("repo" in schema.properties || "github" in schema.properties) &&
      (opts.collaboratorTools?.has(tool.name) ?? true);
    if (!choosable && !collaborates) return tool;
    const routing = collaborates ? opts : { ...opts, collaboratorWorkspace: undefined };
    return {
      ...tool,
      inputSchema: choosable
        ? {
            ...tool.inputSchema,
            properties: { ...schema.properties, workspace: WORKSPACE_ARG_SCHEMA },
          }
        : tool.inputSchema,
      async handler(args, call) {
        // Without choices the tool has no `workspace` argument to read.
        const { workspace: requested, ...rest } = choosable
          ? args
          : { workspace: undefined, ...args };
        if (requested !== undefined && typeof requested !== "string") {
          usage("workspace must be a string");
        }
        const repo = repoFromArgs(rest);
        const target = await routeCall(routing, requested, repo);
        if (target === opts.defaultName) return tool.handler(rest, call);
        const policy = await opts.policyFor(target, repo ?? undefined).catch((err: unknown) => {
          // An auth answer means the workspace (or this token's access to
          // it) is gone; anything else is an outage and stays one.
          const status = err instanceof AppError ? err.status : 0;
          if (status === 401 || status === 403 || status === 404) {
            usage(`workspace "${target}" no longer exists`);
          }
          throw err;
        });
        const routed = opts.toolsFor(policy, target).find((t) => t.name === tool.name);
        if (!routed) usage(`${tool.name} is not available in workspace "${target}"`);
        return routed.handler(rest, call);
      },
    };
  });
}

/**
 * Which workspace a call runs in: `chooseWorkspace` over the user's own
 * workspaces, else the repo's collaborator workspace, else the default.
 */
async function routeCall(
  opts: RoutingOptions,
  requested: string | undefined,
  repo: string | null,
): Promise<string> {
  const allowed = opts.choices ?? [opts.defaultName];
  if (requested !== undefined && !allowed.includes(requested)) {
    // Naming the repo's collaborator workspace is allowed too.
    if (repo && (await collaboratorChoice(opts, repo)) === requested) return requested;
    return chooseWorkspace({ defaultName: opts.defaultName, choices: opts.choices, requested });
  }
  // Only look the repo up when the answer could move the call.
  const repoWorkspace = requested === undefined && repo ? await linkedChoice(opts, repo) : null;
  const target = chooseWorkspace({
    defaultName: opts.defaultName,
    choices: opts.choices,
    requested,
    repoWorkspace,
  });
  if (requested !== undefined || repoWorkspace || !repo) return target;
  const collaborator = await collaboratorChoice(opts, repo);
  return collaborator && !allowed.includes(collaborator) ? collaborator : target;
}

/** The repo's collaborator workspace, if any. A failed lookup stops the call, like `linkedChoice`. */
async function collaboratorChoice(opts: RoutingOptions, repo: string): Promise<string | null> {
  if (!opts.collaboratorWorkspace) return null;
  return opts
    .collaboratorWorkspace(repo)
    .catch(() =>
      usage(`couldn't check which workspace ${repo} is linked to; pass workspace to choose one`),
    );
}

/**
 * The one choice `repo` is linked to, if any. A lookup that fails stops the
 * call: guessing "unlinked" could store the file in the wrong workspace.
 */
async function linkedChoice(
  opts: {
    choices: readonly string[] | undefined;
    linkedTo: (name: string, repo: string) => Promise<boolean>;
  },
  repo: string,
): Promise<string | null> {
  const choices = opts.choices ?? [];
  const linked = await Promise.all(
    choices.map((name) =>
      opts
        .linkedTo(name, repo)
        .catch(() =>
          usage(
            `couldn't check which workspace ${repo} is linked to; pass workspace to choose one`,
          ),
        ),
    ),
  );
  return choices[linked.indexOf(true)] ?? null;
}
