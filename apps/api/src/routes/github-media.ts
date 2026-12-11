/**
 * Staged and attached media reads for the hosted MCP's media tools
 * (`list_staged_media`, `list_attached_media`, `resolve_media_context`,
 * `list_staged_scopes`, and `promote`'s renamed-branch hint). uploads-mcp
 * calls these over its service binding; they hold the logic the MCP used to
 * run against D1 and R2 itself.
 *
 *   GET github/media?repo=&branch=        staged files on one branch
 *   GET github/media?repo=&pr=            files attached to one pull request
 *   GET github/pull-context?repo=&branch= the open PR for a branch, and its title
 *   GET github/pull-context?repo=&pr=     one PR's title (linked repos only)
 *   GET github/staged-scopes              repo/branch pairs with staged files
 *   GET github/staged-branches?repo=      recent staged branches in one repo
 */
import { ValidationError } from "@uploads/errors";
import type { Context } from "hono";
import { hydrateFeedItems, unwrapFeedMutation } from "../feed-service";
import { normalizeFeedRepo } from "../feeds";
import { searchFilesByNameAndMeta } from "../file-search";
import { findOpenPullForBranch, pullTitle, repoBoundToWorkspace } from "../github-pull-context";
import { parseLimit } from "../query-params";
import { listStagedScopes, recentStagedBranches } from "../staged-scopes";
import type { WorkspaceVars } from "../workspace";
import { validateBranch } from "./github-target-validation";

function repoParam(c: Context<WorkspaceVars>): string {
  return unwrapFeedMutation(normalizeFeedRepo(c.req.query("repo"))).value;
}

function prParam(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const pr = Number(raw);
  if (!Number.isSafeInteger(pr) || pr < 1) {
    throw new ValidationError("pr must be a positive integer.", { code: "invalid_pr" });
  }
  return pr;
}

/**
 * One page of staged (`branch=`) or attached (`pr=`) media, hydrated for the
 * public audience: private and held files come back as placeholders.
 * `metadata` carries each match's tags by object key.
 */
export async function githubMediaHandler(c: Context<WorkspaceVars>) {
  const repo = repoParam(c);
  const branch = c.req.query("branch");
  const pr = prParam(c.req.query("pr"));
  if ((branch === undefined) === (pr === undefined)) {
    throw new ValidationError("Pass exactly one of branch or pr.", { code: "invalid_scope" });
  }
  const filters: Record<string, string> =
    pr === undefined
      ? {
          "gh.repo": repo,
          "gh.kind": "branch",
          "gh.branch": validateBranch(branch).toLowerCase(),
          "gh.status": "staged",
        }
      : { "gh.repo": repo, "gh.kind": "pull", "gh.number": String(pr) };
  const workspace = c.get("workspace");
  const workspaceName = c.get("workspaceName");
  const page = await searchFilesByNameAndMeta(c.env, workspace, workspaceName, {
    filters,
    pageSize: parseLimit(c.req.query("limit"), 24, 50),
    cursor: c.req.query("cursor"),
  });
  const items = await hydrateFeedItems(c.env, { ...workspace, name: workspaceName }, page.matches, {
    audience: "public",
    requirePublicUrls: false,
  });
  return c.json({
    items,
    metadata: Object.fromEntries(page.matches.map((match) => [match.key, match.metadata])),
    cursor: page.cursor,
  });
}

/**
 * A branch name to look up on GitHub. Looser than `validateBranch`, which
 * guards what is stored as staging metadata: any non-empty name without
 * control characters, so `feature/é` can still find its PR.
 */
function lookupBranch(raw: string | undefined): string {
  if (
    !raw ||
    raw.length > 255 ||
    [...raw].some((ch) => ch.charCodeAt(0) < 0x20 || ch === "\u007f")
  ) {
    throw new ValidationError("branch is required", { code: "invalid_branch" });
  }
  return raw;
}

/**
 * GitHub context for `put`'s auto-attach and `resolve_media_context`. With
 * `branch=`, the one open same-repository PR for it (`null` when none or
 * ambiguous); with `pr=`, that PR. `title` is the PR's title when found.
 * GitHub is asked only when the repository is linked to this workspace.
 * `branch` is the GitHub spelling: branch names are case-sensitive there.
 */
export async function githubPullContextHandler(c: Context<WorkspaceVars>) {
  const repo = repoParam(c);
  const explicit = prParam(c.req.query("pr"));
  const branch = explicit === undefined ? lookupBranch(c.req.query("branch")) : undefined;
  if (!(await repoBoundToWorkspace(c.env, repo, c.get("workspaceName")))) {
    return c.json({ linked: false, pr: null, title: null });
  }
  const pr = explicit ?? (await findOpenPullForBranch(c.env, repo, branch!));
  const title = pr === null ? null : await pullTitle(c.env, repo, pr);
  return c.json({ linked: true, pr, title: title ?? null });
}

export async function githubStagedScopesHandler(c: Context<WorkspaceVars>) {
  return c.json(
    await listStagedScopes(c.env, c.get("workspaceName"), {
      cursor: c.req.query("cursor"),
      limit: parseLimit(c.req.query("limit"), 100, 200),
    }),
  );
}

export async function githubStagedBranchesHandler(c: Context<WorkspaceVars>) {
  const exclude = c.req.query("exclude");
  return c.json({
    branches: await recentStagedBranches(
      c.env,
      c.get("workspaceName"),
      repoParam(c),
      exclude ? { exclude } : {},
    ),
  });
}
