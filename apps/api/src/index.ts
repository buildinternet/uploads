import { mcpSession, workspaceMcp } from "./routes/mcp-host";
import { AppError, NotFoundError } from "@uploads/errors";
import { reportHandledError } from "@uploads/observability";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { dbFor } from "./db-session";
import { requestDbSession } from "./request-db-session";
import { traceRoute } from "./trace-route";
import { respondError } from "./error-response";
import { workspaceAuth, type WorkspaceVars } from "./workspace";
import { files } from "./routes/files";
import { usage } from "./routes/usage";
import { admin } from "./routes/admin";
import { adminUi } from "./routes/admin-ui";
import { auth } from "./routes/auth";
import { tokens } from "./routes/tokens";
import { workspaces } from "./routes/workspaces";
import { workspaceFiles } from "./routes/workspace-files";
import { workspaceGalleries } from "./routes/workspace-galleries";
import { workspaceUsage } from "./routes/workspace-usage";
import { workspaceGithub } from "./routes/workspace-github";
import { workspaceMembers } from "./routes/workspace-members";
import { workspaceServiceTokens } from "./routes/workspace-service-tokens";
import { workspaceSettings } from "./routes/workspace-settings";
import { me } from "./routes/me";
import { runClassifierRetrySweep } from "./classifier-retry-sweep";
import { runRetentionSweep } from "./retention-sweep";
import { runUsageAlertSweep } from "./usage-alert-sweep";
import { runActiveContentHostSweep } from "./active-content-hosts";
import { runWeeklyDigestSweep, WEEKLY_DIGEST_CRON } from "./weekly-digest-sweep";
import { runObservabilityRetention } from "./observability-retention";
import { purgeExpiredIdempotencyRequests } from "./idempotency-core";
import { galleries } from "./routes/galleries";
import { publicGalleries } from "./routes/public-galleries";
import { feeds } from "./routes/feeds";
import { workspaceFeeds } from "./routes/workspace-feeds";
import { workspaceScope } from "./routes/workspace-scope";
import { publicFeeds } from "./routes/public-feeds";
import { publicFiles } from "./routes/public-files";
import { publicGithubAvatars } from "./routes/public-github-avatars";
import { telemetry } from "./routes/telemetry";
import { reports } from "./routes/reports";
import { abuse } from "./routes/abuse";
import { githubWebhook } from "./routes/github-webhook";
import { handleGithubWebhookBatch } from "./github-webhook-queue";
import { installImageWasm } from "./image-wasm-install";
import { installPdfPreviewRenderer } from "./pdf-preview";
import { githubComment } from "./routes/github-comment";
import { githubPrivatePrefix } from "./routes/github-private-prefix";
import { githubPromote } from "./routes/github-promote";
import { githubLink } from "./routes/github-link";
import { githubHealth } from "./routes/github-health";
import { githubActivity } from "./routes/github-activity";
import { internalBilling } from "./routes/internal-billing";
import { internalClassify } from "./routes/internal-classify";
import { internalSlack } from "./routes/internal-slack";
import { protectedResourceMetadata, requestOrigin } from "./well-known";
import { ROBOTS_TXT } from "./robots";

installPdfPreviewRenderer();
installImageWasm();

/** Loopback origins are trusted only outside production — mirrors
 *  apps/auth/src/trusted-origins.ts. */
function devOriginAllowed(origin: string, env: { ENVIRONMENT?: string }): boolean {
  if (env.ENVIRONMENT === "production") return false;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

// The single browser CORS surface for the api. Reflects the web origin (and
// dev loopback) for token-authenticated cross-origin calls. CORS is not the
// security boundary — bearer tokens are — but without these headers a
// preflight for Authorization fails.
//
// #731 phase E: this is UNCREDENTIALED (no `Access-Control-Allow-Credentials`).
// Since the same-origin migration (phases B–D) the browser reaches every
// cookie-authenticated surface (`/me`, `/admin-ui`, and the cookie-authed
// `/v1/workspaces`+`/v1/tokens`) through the web origin's `/api` proxy over the
// service binding — never a credentialed cross-origin request to api directly.
// So api no longer advertises credentialed CORS: it is token-only at the edge,
// which also removes the localhost-cookie-theft vector the old credentialed
// reflection had to guard against. Non-browser callers (the CLI) send
// `Authorization: Bearer` and are unaffected — CORS does not apply to them.
const consoleCors = cors({
  origin: (origin, c) => {
    if (origin === (c.env.WEB_ORIGIN || "https://uploads.sh")) return origin;
    if (devOriginAllowed(origin, c.env)) return origin;
    return null;
  },
  // PATCH: file metadata + galleries, admin workspace limits / OAuth client
  // edits, /me member role + file-visibility updates.
  allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  allowHeaders: ["Authorization", "Content-Type", "Idempotency-Key"],
  maxAge: 86400,
});

/** Hono app — also re-exported for vitest (`app.request`). */
export const app = new Hono<WorkspaceVars>()
  .use("*", traceRoute)
  .use("*", requestDbSession)
  .get("/health", (c) => c.json({ ok: true }))
  .get("/robots.txt", (c) =>
    c.text(ROBOTS_TXT, 200, {
      "Cache-Control": "public, max-age=86400",
      "Content-Type": "text/plain; charset=utf-8",
    }),
  )
  // RFC 9728 discovery: this API is an OAuth resource server (workspace bearer
  // tokens with `files:*` scopes). Public, uncached-cross-origin so browser
  // agents can read it. See src/well-known.ts.
  .get("/.well-known/oauth-protected-resource", (c) =>
    c.json(
      protectedResourceMetadata({
        resource: requestOrigin(c.req.url),
        resourceName: "uploads.sh REST API",
        webOrigin: c.env.WEB_ORIGIN || "https://uploads.sh",
      }),
      200,
      { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
    ),
  )
  // One uncredentialed CORS surface across the api (#731 phase E). The
  // cookie-authenticated routes (`/admin-ui/*`, `/me/*`, and the
  // `/v1/workspaces`+`/v1/tokens` self-serve/mint surfaces) are reached by the
  // browser same-origin through web's `/api` proxy over the service binding, so
  // they no longer need — and no longer get — credentialed cross-origin CORS.
  .use("/admin/*", consoleCors)
  .use("/admin-ui/*", consoleCors)
  .use("/me/*", consoleCors)
  .use("/v1/*", consoleCors)
  .route("/admin", admin)
  .route("/admin-ui", adminUi)
  .route("/me", me)
  .route("/auth", auth)
  .route("/public/galleries", publicGalleries)
  .route("/public/feeds", publicFeeds)
  // Public single-object metadata for the file page (#135). Like public
  // galleries, fetched server-side by apps/web; no CORS (not a browser call).
  .route("/public/files", publicFiles)
  // Public GitHub owner avatar proxy (file byline + connected-work rail).
  // Edge-cached image bytes; unauthenticated. See github-avatars.ts.
  .route("/public/github/avatars", publicGithubAvatars)
  // Session-authenticated workspace-token mint (Phase 4). Registered BEFORE the
  // `/v1/:workspace/*` bearer guard: `/v1/tokens` does NOT match that pattern
  // (no trailing segment), so `workspaceAuth` never runs for it — this route
  // brings its own session auth. See routes/tokens.ts.
  .route("/v1/tokens", tokens)
  // Hosted MCP plumbing, relay host only (routes/mcp-host.ts).
  .route("/v1/mcp", mcpSession)
  .route("/v1/workspaces", workspaceMcp)
  .route("/v1/workspaces", workspaces)
  // Canonical dual-auth files vertical (issue #613 phase 1):
  // `/v1/workspaces/:workspace/files*`, session cookie OR bearer token. Same
  // `/v1/workspaces` mount prefix as the lifecycle router above, distinct
  // sub-router — same "same base path, distinct sub-app" pattern already
  // used five times below for `/v1/:workspace/github`. Brings its own auth
  // (`dualWorkspaceAuth`, applied per-route inside workspace-files.ts), so
  // it does not sit behind the `workspaceAuth` guard further down.
  .route("/v1/workspaces", workspaceFiles)
  // Canonical dual-auth galleries + usage verticals (issue #613 phase 2):
  // `/v1/workspaces/:workspace/galleries*` and `/v1/workspaces/:workspace/usage*`.
  // Same "self-contained sub-router, own auth + error boundary" shape as
  // `workspaceFiles` above.
  .route("/v1/workspaces", workspaceGalleries)
  .route("/v1/workspaces", workspaceFeeds)
  // Files views (spec 2026-10-04): `/pulls`, `/repos`, `/scope/:owner/:repo/files`.
  // Dual-auth, files:read; own auth + error boundary like the verticals above.
  .route("/v1/workspaces", workspaceScope)
  .route("/v1/workspaces", workspaceUsage)
  // Canonical dual-auth github vertical (issue #613 phase 3):
  // `/v1/workspaces/:workspace/github/*`, collapsing the five sub-routers
  // mounted separately below into one router. Same "self-contained
  // sub-router, own auth + error boundary" shape as `workspaceFiles` above.
  .route("/v1/workspaces", workspaceGithub)
  // Canonical invites/members vertical (issue #613 phase 3):
  // `/v1/workspaces/:workspace/members`, `/people`, `/invites*`,
  // `/members/:memberId*` — session-only (a bearer 403s
  // `members_requires_session`; see `routes/workspace-members.ts`'s
  // docblock for why this vertical mints no new bearer capability). The one
  // route in this vertical with a real bearer capability,
  // `POST /:name/invites`, is NOT here — it was upgraded in place inside
  // `workspaces` above (now `dualGovernanceAuth`-guarded) rather than
  // parallel-registered, to avoid a same-path double-registration/shadowing
  // hazard with the pre-existing governance-token route.
  .route("/v1/workspaces", workspaceMembers)
  // `/v1/workspaces/:workspace/service-tokens*` (issue #1026) — workspace-
  // owned tokens for CI and bots. Session-only, admin/owner-gated, same
  // posture as `workspaceMembers`.
  .route("/v1/workspaces", workspaceServiceTokens)
  // Canonical comment-settings, poster-settings, storage, and billing/summary
  // verticals (issue #613 phase 3): `/v1/workspaces/:workspace/comment-settings`,
  // `/poster-settings`, `/storage`, `/storage/verify`, `/summary`, `/billing`
  // — session-only, two privilege tiers (member for summary/billing,
  // admin/owner for comment-settings/poster-settings/storage). A bearer 403s
  // `billing_requires_session` or
  // `settings_requires_session` depending on the tier; see
  // `routes/workspace-settings.ts`'s docblock. No new bearer capability
  // minted for any route here, same posture as `workspaceMembers` above.
  .route("/v1/workspaces", workspaceSettings)
  // Anonymous CLI/MCP usage pings — no auth, before workspace guard.
  .route("/v1/telemetry", telemetry)
  // Explicit opt-in diagnostic reports (message + optional log) — no auth.
  .route("/v1/reports", reports)
  // Public content / abuse reports from the file page — no auth; emails abuse@.
  .route("/v1/abuse", abuse)
  // GitHub App webhooks (phase 2 PR A). HMAC-verified, no session/bearer auth.
  // MUST stay before the `/v1/:workspace/*` guard below: that pattern matches
  // this path, so registration order is what keeps workspaceAuth from running.
  .route("/v1/github/webhook", githubWebhook)
  // Remote screenshot rendering was removed (#1432). Older CLIs still POST
  // here for `--via remote` or the no-browser auto fallback; answer 410 with
  // an actionable message instead of the generic 404.
  .all("/v1/render", (c) => respondError(c, renderRemovedError()))
  .use("/v1/:workspace/*", workspaceAuth)
  .route("/v1/:workspace/galleries", galleries)
  .route("/v1/:workspace/feeds", feeds)
  .route("/v1/:workspace/files", files)
  .route("/v1/:workspace/usage", usage)
  // Bot-owned managed comment (phase 2 PR B). Workspace-authed (unlike the
  // HMAC-public /v1/github/webhook above) — behind the workspaceAuth guard.
  .route("/v1/:workspace/github", githubComment)
  // Issue #631: resolves the plain-vs-randomized-private-prefix key mode for
  // an attachment stage, same base path, distinct sub-route "/private-prefix".
  .route("/v1/:workspace/github", githubPrivatePrefix)
  // Phase 2a: promotes branch-staged attachments into a PR's attachment
  // prefix. Same base path as the comment route above (workspace-authed,
  // distinct sub-route "/promote" vs "/comment").
  .route("/v1/:workspace/github", githubPromote)
  // Phase 4b: explicit claim/inspect for the workspace<->repo binding (see
  // github-repo-links.ts) — same base path, distinct sub-route "/link".
  .route("/v1/:workspace/github", githubLink)
  // Issue #293 follow-up: App-level webhook event subscription check, same
  // base path, distinct sub-route "/health".
  .route("/v1/:workspace/github", githubHealth)
  // Issue #338: recent-PRs-with-media feed, same base path, distinct
  // sub-route "/activity".
  .route("/v1/:workspace/github", githubActivity)
  // Internal plan-set route (Stripe phase 2, task 3): secret-gated via the
  // `x-internal-billing-key` header, not session/bearer auth, so it's outside
  // /v1 and the workspaceAuth guard entirely — same "brings its own auth"
  // treatment as /v1/github/webhook above. See routes/internal-billing.ts.
  .route("/internal/billing", internalBilling)
  // uploads-slack's Approve button on a held-upload DM. Service-binding only
  // (host api.internal); see routes/internal-slack.ts.
  .route("/internal/slack", internalSlack)
  // uploads-mcp hands hosted uploads over to be classified here. Same
  // service-binding-only guard; see routes/internal-classify.ts.
  .route("/internal/classify", internalClassify)
  .onError((err, c) => respondError(c, err))
  .notFound((c) => respondError(c, new NotFoundError()));

/** 410 for the removed `/v1/render` route. */
function renderRemovedError(): AppError {
  return new AppError({
    code: "render_removed",
    type: "not_found",
    status: 410,
    message:
      "Remote screenshot rendering was removed. Update the uploads CLI and install Chrome (or run `npx playwright install chromium`); screenshots now capture locally.",
  });
}

const DAILY_MAINTENANCE_CRON = "0 6 * * *";

/** Worker entry: fetch + daily retention cron + weekly digest + GitHub webhook queue. */
export default {
  fetch: app.fetch.bind(app),
  // GitHub webhook ingestion queue + its DLQ (issue #287); see
  // github-webhook-queue.ts. Batch handling never throws.
  queue: handleGithubWebhookBatch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    // A second cron must not re-run retention. An unset cron (tests) keeps
    // the daily sweeps, which is what those tests drive.
    if (controller.cron === WEEKLY_DIGEST_CRON) {
      ctx.waitUntil(
        runWeeklyDigestSweep(env).catch((err) => {
          reportHandledError(err);
        }),
      );
      return;
    }
    if (controller.cron && controller.cron !== DAILY_MAINTENANCE_CRON) return;
    ctx.waitUntil(
      runRetentionSweep(env).catch((err) => {
        reportHandledError(err);
      }),
    );
    ctx.waitUntil(
      runObservabilityRetention(env).catch((err) => {
        reportHandledError(err);
      }),
    );
    ctx.waitUntil(
      purgeExpiredIdempotencyRequests(dbFor(env)).catch((err) => {
        reportHandledError(err);
      }),
    );
    ctx.waitUntil(
      runUsageAlertSweep(env).catch((err) => {
        reportHandledError(err);
      }),
    );
    ctx.waitUntil(
      runClassifierRetrySweep(env).catch((err) => {
        reportHandledError(err);
      }),
    );
    ctx.waitUntil(
      runActiveContentHostSweep(env).catch((err) => {
        reportHandledError(err);
      }),
    );
  },
};
