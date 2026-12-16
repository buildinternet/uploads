/**
 * Shared service behind `POST /v1/:workspace/github/comment` (phase 2 PR B)
 * and the hosted MCP `put`/`comment` tools (issue #392). Workspace-authed
 * callers only — renders the calling workspace's own attachments + galleries
 * for a PR/issue and, when the App is installed with write, upserts the
 * managed comment as the bot. Never throws on an integration failure — a
 * bot-post problem returns `{ posted: false, reason }` so callers can fall
 * back (the CLI to its local-gh path; the hosted MCP surfaces the decline).
 */
import { withSpan } from "@uploads/observability/tracing";
import { recordAdoptionSafe } from "./adoption";
import { gatherCommentBody, upsertBotComment } from "./github-comment";
import { syncPrArtifact } from "./github-pr-artifact";
import { syncUploadsCheck } from "./github-check-run";
import { fetchPrActors, githubAppConfig, installationForRepo } from "./github-app";
import type { GithubAppConfig } from "./github-app";
import { isEntitledToClaimRepo } from "./github-claim-authz";
import { resolveUploaderAccountId } from "./uploader-identity";
import { findRepoLinkStrict, recordRepoLink } from "./github-repo-links";
import type { GhTarget } from "./github-comment-render";
import type { WorkspaceRecord } from "./workspace";
import { dbFor } from "./db-session";

/**
 * Cross-tenant authorization gate (issue #297). The App is installed
 * org-wide, so every workspace's token can resolve an installation for *any*
 * org's repo — without this check, workspace A could post/deface
 * `uploads-sh[bot]` comments on workspace B's repo using A's own uploaded
 * images under a crafted `gh/<B's org>/...` key prefix, simply by being the
 * first to call this endpoint for that repo (the implicit-claim call below
 * has no entitlement check of its own).
 *
 * Uses the strict lookup (`findRepoLinkStrict`) deliberately: a D1 failure
 * here must propagate (5xx via the app's error handler) rather than degrade
 * to "unbound", which would silently allow posting during an outage.
 *
 * - Bound to this workspace → `null` (allowed).
 * - Bound to a different workspace → decline; never re-checked against
 *   entitlement (grandfathered — a legitimately-bound repo keeps working even
 *   if the binder's GitHub link later changes or lapses).
 * - Unbound → gated by `isEntitledToClaimRepo` (github-claim-authz.ts): only a
 *   caller whose linked GitHub identity has push/maintain/admin access to
 *   `repo` may make the first claim. This is also what closes the communal
 *   `default` workspace's exposure — its tokens have no minting user, so they
 *   can never claim a new repo (though they can still act on repos already
 *   bound to `default`).
 */
export async function checkRepoAuthorization(
  env: Env,
  repo: string,
  workspaceName: string,
  mintingUserId: string | null,
  installId: number | null,
): Promise<{ posted: false; reason: "not_authorized"; message: string } | null> {
  const link = await findRepoLinkStrict(dbFor(env), repo);
  if (link) {
    if (link.workspaceName === workspaceName) return null;
    return {
      posted: false,
      reason: "not_authorized",
      message:
        `${repo} is bound to a different workspace ("${link.workspaceName}") — this ` +
        `workspace is not authorized to post the uploads-sh[bot] comment there. If it ` +
        `should be yours, ask the uploads team to reassign it (\`uploads report\` or the ` +
        `MCP \`feedback\` tool).`,
    };
  }
  const entitled = await isEntitledToClaimRepo(
    env,
    repo,
    mintingUserId,
    fetch,
    installId ?? undefined,
  );
  if (!entitled) {
    return {
      posted: false,
      reason: "not_authorized",
      message:
        `${repo} isn't linked to any workspace yet, and this workspace couldn't be ` +
        `verified as entitled to claim it. Link a GitHub account with push access ` +
        `to ${repo}, or ask the uploads team to bind it (\`uploads report\` or the MCP ` +
        `\`feedback\` tool).`,
    };
  }
  return null;
}

/**
 * Actor-on-PR gate (issue #297, control 2) — a best-effort augment on top of
 * `checkRepoAuthorization`, never a replacement: it narrows *already-
 * authorized* intra-workspace calls to actors actually on the target thread
 * (author / assignee / requested reviewer, compared by numeric GitHub id).
 *
 * Degrade matrix, by design (every "can't tell" resolves to allow — a lookup
 * failure must never produce a false decline):
 * - token has no minting user (legacy/enrollment/shared) → skip
 * - minting user has no linked GitHub account → skip
 * - PR/issue actor fetch fails → skip
 * - caller not on the thread + workspace opted in
 *   (`githubCommentRequireActorOnPr: true`) → decline `actor_not_authorized`
 * - caller not on the thread + workspace NOT opted in → log-only dry-run
 *   (the signal for whether to ever flip the default)
 */
async function checkActorAuthorization(
  env: Env,
  cfg: GithubAppConfig,
  ws: WorkspaceRecord,
  workspaceName: string,
  mintingUserId: string | null,
  target: GhTarget,
  installId: number,
): Promise<{ posted: false; reason: "actor_not_authorized"; message: string } | null> {
  const actorId = await resolveUploaderAccountId(env, mintingUserId);
  if (actorId === null) return null;
  const actors = await fetchPrActors(env, cfg, installId, target.repo, target.kind, target.num);
  if (actors === null || actors.includes(actorId)) return null;
  if (ws.githubCommentRequireActorOnPr !== true) {
    console.log(
      JSON.stringify({
        message: "actor-on-pr dry-run: would decline",
        workspace: workspaceName,
        repo: target.repo,
        num: target.num,
        kind: target.kind,
        actorId,
      }),
    );
    await recordAdoptionSafe(env, {
      metric: "comment_actor_dryrun_decline",
      workspace: workspaceName,
    });
    return null;
  }
  return {
    posted: false,
    reason: "actor_not_authorized",
    message:
      `Your linked GitHub account isn't the author, an assignee, or a requested ` +
      `reviewer on ${target.repo}#${target.num}, and this workspace requires the ` +
      `caller to be on the thread before uploads-sh[bot] will comment there.`,
  };
}

/**
 * Actionable body for a `forbidden` (App installed, write not yet approved)
 * decline. `fixUrl` is the org install's permission-review page — this product
 * installs on orgs, so the org form is the right target; the message stands on
 * its own if an install is ever user-owned.
 */
function forbiddenDecline(repo: string, installId: number) {
  const owner = repo.split("/")[0];
  return {
    posted: false as const,
    reason: "forbidden" as const,
    message:
      `The uploads.sh GitHub App is installed on ${repo} but needs Issues and ` +
      `Pull requests write access approved before it can comment as ` +
      `uploads-sh[bot]. An org admin must approve the updated permissions.`,
    fixUrl: `https://github.com/organizations/${owner}/settings/installations/${installId}/permissions/update`,
    required: ["issues:write", "pull_requests:write"],
  };
}

export type PostCommentResult =
  | { posted: false; reason: "app_unconfigured" }
  | { posted: false; reason: "not_installed" }
  | { posted: false; reason: "not_authorized"; message: string }
  | { posted: false; reason: "actor_not_authorized"; message: string }
  | { posted: false; reason: "unavailable" }
  | {
      posted: false;
      reason: "forbidden";
      message: string;
      fixUrl: string;
      required: string[];
    }
  | { posted: true; action: "skipped"; count: 0 }
  | {
      posted: true;
      action: "created" | "updated";
      count: number;
      commentUrl: string;
      /** Files on this PR or issue held for review (`upload-hold.ts`), when any. */
      held?: number;
    };

/**
 * Gather + upsert the managed comment for `target` on behalf of
 * `workspaceName`. Same ordering as the REST route: app-config, then
 * installation lookup, then the cross-tenant gate, then gather, then upsert.
 * Gather always renders a body (the neutral empty state when nothing is
 * staged); the create-vs-patch decision is the upsert's `createIfMissing`
 * gate (`count > 0`), so an emptied PR rewrites an existing comment but never
 * creates one. On an actual post, best-effort records `target.repo` as bound
 * to `workspaceName` (first-claim-wins, never affects the return value).
 *
 * `opts.resync` marks the call as an explicit "make the comment state
 * correct" request (the `uploads comment` command and its MCP equivalents)
 * rather than a background sync: it forces the marker hunt, and with it the
 * duplicate-comment dedupe, instead of trusting the cached comment id (issue
 * #480). Costs one extra listing, so ordinary attach/promote syncs leave it off.
 */
export function postManagedComment(
  ...args: Parameters<typeof postManagedCommentUntraced>
): ReturnType<typeof postManagedCommentUntraced> {
  const target = args[4];
  return withSpan(
    "uploads.github.comment",
    {
      "vcs.repository.name": target.repo,
      "vcs.change.id": String(target.num),
      "uploads.github.target": target.kind,
      "uploads.github.resync": args[5]?.resync === true,
    },
    async (span) => {
      const result = await postManagedCommentUntraced(...args);
      span.setAttributes(
        result.posted
          ? {
              "uploads.github.comment.action": result.action,
              "uploads.github.comment.files": result.count,
              "uploads.github.comment.held": "held" in result ? result.held : undefined,
            }
          : { "uploads.github.comment.skipped": result.reason },
      );
      return result;
    },
  );
}

async function postManagedCommentUntraced(
  env: Env,
  ws: WorkspaceRecord,
  workspaceName: string,
  mintingUserId: string | null,
  target: GhTarget,
  opts: { resync?: boolean } = {},
): Promise<PostCommentResult> {
  const cfg = githubAppConfig(env);
  if (!cfg) return { posted: false, reason: "app_unconfigured" };
  const installId = await installationForRepo(env, cfg, target.repo);
  if (installId === null) return { posted: false, reason: "not_installed" };

  const decline = await checkRepoAuthorization(
    env,
    target.repo,
    workspaceName,
    mintingUserId,
    installId,
  );
  if (decline) return decline;

  const actorDecline = await checkActorAuthorization(
    env,
    cfg,
    ws,
    workspaceName,
    mintingUserId,
    target,
    installId,
  );
  if (actorDecline) return actorDecline;

  const gathered = await gatherCommentBody(env, ws, workspaceName, target, {
    detectUiChanges: true,
  });

  // Patch-only when empty: never create a comment just to say "empty" (see
  // upsertBotComment's createIfMissing). `gathered.body` already renders the
  // neutral empty state when count is 0, or the no-uploads how-to, which
  // may create one.
  const result = await upsertBotComment(
    env,
    cfg,
    installId,
    target,
    gathered.body,
    workspaceName,
    fetch,
    {
      createIfMissing: gathered.count > 0 || gathered.noUploads,
      forceHunt: opts.resync === true,
    },
  );
  if ("degrade" in result) {
    // A 403 means the App is installed but lacks Issues/PR write (pending org
    // approval). Enrich that one reason with actionable guidance so callers
    // can tell the user instead of silently falling back. Mirrors the
    // IntegrationAuthorizationError vocabulary (@uploads/errors) for the soft,
    // never-throwing decline path.
    if (result.degrade === "forbidden") return forbiddenDecline(target.repo, installId);
    return { posted: false, reason: result.degrade };
  }
  await syncUploadsCheck(env, cfg, installId, target, gathered, {
    commentUrl: "commentUrl" in result ? result.commentUrl : null,
    workspaceName,
  });
  await syncPrArtifact(env, cfg, installId, target, gathered, workspaceName);
  // Empty + no existing comment: nothing posted, nothing to claim.
  if (result.action === "skipped") return { posted: true, action: "skipped", count: 0 };

  // Implicit claim (phase 3): the comment actually posted, so this
  // workspace has proven authenticated write access to this repo's
  // PR/issue thread — best-effort record it as the repo's bound workspace.
  // First-claim-wins (recordRepoLink) and never affects this response.
  await recordRepoLink(dbFor(env), target.repo, workspaceName, "comment", installId);

  // Both `created` and `updated` converge here — editing an existing managed
  // comment counts as one posted comment, not zero. `skipped` and every
  // decline path above return before reaching this point.
  await recordAdoptionSafe(env, { metric: "comment_posted", workspace: workspaceName });

  return {
    posted: true,
    action: result.action,
    count: gathered.count,
    commentUrl: result.commentUrl,
    ...(gathered.heldCount > 0 ? { held: gathered.heldCount } : {}),
  };
}
