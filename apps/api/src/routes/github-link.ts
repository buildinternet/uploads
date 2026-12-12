/**
 * `/v1/:workspace/github/link` (phase 4b). Explicit claim/inspect for the
 * workspace<->repo binding (`github_repo_links`, see ../github-repo-links.ts)
 * that has, until now, only ever been created implicitly as a side effect of
 * a successful `/github/comment` or `/github/promote` call. Same
 * first-claim-wins semantics as those implicit claims: `recordRepoLink` is
 * `INSERT OR IGNORE`, so a POST from a workspace that doesn't already own the
 * binding never steals it — the response reports who actually owns it
 * (`claimed: false`, `owner`) rather than silently pretending to succeed.
 */
import { ValidationError, ForbiddenError } from "@uploads/errors";
import { Hono, type Context } from "hono";
import { isEntitledToClaimRepo } from "../github-claim-authz";
import {
  deleteRepoLinkForWorkspace,
  deriveRepoBinding,
  findRepoLink,
  findRepoLinkStrict,
  recordRepoLink,
  type RepoLink,
} from "../github-repo-links";
import { writeRateLimit } from "../guards";
import { loadWorkspaceRecord, requireScope, type WorkspaceVars } from "../workspace";
import { jsonBody } from "./json-body";
import { dbFor } from "../db-session";
import { hasRepoWriteAccess, repoCollaboratorAccessOn } from "../repo-collaborator";
import { mintingUserIdOf } from "../uploader-identity";
import { membershipsForUser, workspacesFromMembership } from "../org-workspaces";

// Same owner/name grammar + dot-only-segment guard as routes/github-comment.ts's
// parseTarget (this repo string is looked up/stored, not interpolated into an
// api.github.com path here, but the same shape is worth validating consistently).
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const DOTS_ONLY_RE = /^\.+$/;

function parseRepo(repo: unknown): string {
  if (
    typeof repo !== "string" ||
    !REPO_RE.test(repo) ||
    repo.split("/").some((seg) => DOTS_ONLY_RE.test(seg))
  ) {
    throw new ValidationError("repo must be owner/name.", { code: "invalid_repo" });
  }
  return repo;
}

function linkResponse(repo: string, link: RepoLink | null) {
  return {
    repo,
    linked: link !== null,
    workspace: link?.workspaceName ?? null,
    source: link?.source ?? null,
    createdAt: link?.createdAt ?? null,
  };
}

/**
 * Handler bodies (issue #613 phase 3): extracted to named functions so the
 * canonical dual-auth vertical (`routes/workspace-github.ts`) can reuse them
 * verbatim — same pattern as `routes/galleries.ts`'s phase-2 extraction.
 */
export async function githubLinkGetHandler(c: Context<WorkspaceVars>) {
  const repo = parseRepo(c.req.query("repo"));
  const link = await findRepoLink(dbFor(c.env), repo);
  return c.json(linkResponse(repo, link));
}

// `/repo-link` (issue #398): a deliberately minimal, cross-tenant-safe
// counterpart to `/link` above. `/link` names the owning workspace in its
// response — fine for an authenticated inspect/claim flow the caller
// initiated for their own repo, but wrong for the `attach --branch` stage
// warning, which fires for ANY repo the CLI happens to detect from local
// git context. That warning must be able to say "this repo belongs to
// someone else" without ever saying to whom, so this route collapses the
// full link record down to a tri-state relative to the calling workspace:
// "self" (bound to me), "other" (bound, not to me), or "none" (unbound).
// Uses the lenient `findRepoLink` (never throws — a D1 blip degrades to
// "none", not a 5xx) because this is advisory-only; the CLI already
// silences anything but a clean 200.
//
// The one exception to "never say to whom": when the caller's own account
// is a member of the owning workspace, or can write to the repo on GitHub
// and that workspace allows repo collaborators, "other" also carries `workspace`, so the CLI can send the upload there
// with the same token (a personal token acts in every workspace its user
// belongs to, and for one repo's uploads in the workspace that repo is
// linked to; see `workspaceAuthWith` and repo-collaborator.ts).
// A member already knows that name, so nothing leaks.
export async function githubRepoLinkGetHandler(c: Context<WorkspaceVars>) {
  const repo = parseRepo(c.req.query("repo"));
  const workspaceName = c.get("workspaceName");
  const link = await findRepoLink(dbFor(c.env), repo);
  const binding = deriveRepoBinding(link, workspaceName);
  if (binding === "other" && link) {
    const userId = mintingUserIdOf(c.get("uploaderIdentity"));
    // Members, and anyone who can write to the repo on GitHub where the
    // workspace allows it (they may upload for it there, see repo-collaborator.ts).
    if (
      userId &&
      ((await isMemberOf(c.env, userId, link.workspaceName)) ||
        (await collaboratorMayUpload(c.env, repo, userId, link.workspaceName)))
    ) {
      return c.json({ binding, workspace: link.workspaceName });
    }
  }
  return c.json({ binding });
}

/**
 * Whether `userId` may upload for `repo` in `workspace` as a GitHub
 * collaborator: the workspace allows it and they can write to the repo.
 * Advisory, like `isMemberOf`: any failure reads as no.
 */
async function collaboratorMayUpload(
  env: Env,
  repo: string,
  userId: string,
  workspace: string,
): Promise<boolean> {
  try {
    const record = await loadWorkspaceRecord(env, workspace);
    if (!record || !repoCollaboratorAccessOn(record)) return false;
    return await hasRepoWriteAccess(env, repo, userId);
  } catch {
    return false;
  }
}

/** Advisory membership check: an auth outage reads as "not a member". */
async function isMemberOf(env: Env, userId: string, workspace: string): Promise<boolean> {
  try {
    const [membership] = await membershipsForUser(env, userId, { slug: workspace });
    return membership !== undefined && workspacesFromMembership(membership).includes(workspace);
  } catch {
    return false;
  }
}

export async function githubLinkPostHandler(c: Context<WorkspaceVars>) {
  const repo = parseRepo((await jsonBody(c)).repo);
  const workspaceName = c.get("workspaceName");

  const before = await findRepoLink(dbFor(c.env), repo);
  if (before) {
    // Already bound — honestly report the owner rather than claiming
    // success. First-claim-wins: this call never overwrites it, whether
    // the owner is this workspace or another one.
    return c.json({
      claimed: before.workspaceName === workspaceName,
      ...linkResponse(repo, before),
    });
  }

  // Cross-tenant authorization (issue #297): this is the explicit-claim
  // counterpart to the implicit claims in routes/github-comment.ts and
  // routes/github-promote.ts — same gate, because this endpoint has even
  // less friction (no upload, no GitHub API call of its own) than either
  // of those. An unbound repo can only be claimed when this workspace's
  // linked GitHub identity is verified (via the App's installation token)
  // to have push/maintain/admin access to it. Soft-decline, not an error —
  // `uploads github link` reports this the same way it reports "someone
  // else owns it".
  const entitled = await isEntitledToClaimRepo(
    c.env,
    repo,
    mintingUserIdOf(c.get("uploaderIdentity")),
  );
  if (!entitled) {
    return c.json({
      claimed: false,
      reason: "not_authorized" as const,
      ...linkResponse(repo, null),
    });
  }

  await recordRepoLink(dbFor(c.env), repo, workspaceName, "cli");
  const after = await findRepoLink(dbFor(c.env), repo);
  return c.json({
    claimed: after?.workspaceName === workspaceName,
    ...linkResponse(repo, after),
  });
}

// Self-serve unlink (issue #318): a workspace can only remove a binding it
// owns — this never lets one workspace unclaim another's repo. Use the
// admin-gated route (routes/admin-ui.ts) to reassign or remove someone
// else's stuck/abandoned binding.
export async function githubLinkDeleteHandler(c: Context<WorkspaceVars>) {
  const repo = parseRepo(c.req.query("repo"));
  const workspaceName = c.get("workspaceName");

  // Strict lookup: unlike the GET/POST handlers above (where a D1 blip
  // degrading to "unclaimed" is an acceptable inspect-only fallback), a
  // D1 read failure here must surface as a 5xx, not silently report
  // `{unlinked: false, reason: "not_linked"}` (CodeRabbit, issue #318).
  const before = await findRepoLinkStrict(dbFor(c.env), repo);
  if (!before) {
    return c.json({ repo, unlinked: false, reason: "not_linked" as const });
  }
  if (before.workspaceName !== workspaceName) {
    throw new ForbiddenError(
      `${repo} is bound to a different workspace ("${before.workspaceName}") — ask the uploads team to reassign it (\`uploads report\` or the MCP \`feedback\` tool)`,
      { code: "not_link_owner" },
    );
  }
  const removed = await deleteRepoLinkForWorkspace(dbFor(c.env), repo, workspaceName);
  return c.json({ repo, unlinked: removed });
}

export const githubLink = new Hono<WorkspaceVars>()
  .get("/link", requireScope("files:read"), githubLinkGetHandler)
  .get("/repo-link", requireScope("files:read"), githubRepoLinkGetHandler)
  .post("/link", writeRateLimit, requireScope("files:write"), githubLinkPostHandler)
  .delete("/link", writeRateLimit, requireScope("files:write"), githubLinkDeleteHandler);
