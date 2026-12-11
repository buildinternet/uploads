/**
 * Signed-in Files views (spec .context/2026-10-04-pr-first-workspace-and-live-links.md):
 * `GET /:workspace/pulls`, `GET /:workspace/repos`, and (Task 6)
 * `GET /:workspace/scope/:owner/:repo/files`, mounted at `/v1/workspaces`.
 * Dual-auth (session or bearer), `files:read`, tight read limiter: each
 * request fans out into one D1 scope query per row for thumbnails.
 */
import { parseLimit } from "../query-params";
import { afterResponse } from "../after-response";
import { ValidationError } from "@uploads/errors";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { boundedDataRead } from "../data-read-bounds";
import { dbFor } from "../db-session";
import { dualWorkspaceAuth, type DualAuthVars } from "../dual-workspace-auth";
import { respondError } from "../error-response";
import {
  countPrivateScopeItems,
  PRIVATE_COUNT_PROBE_CAP,
  feedItemUrl,
  feedUrl,
  hydrateFeedItems,
  unwrapFeedMutation,
} from "../feed-service";
import {
  findFeedByScope,
  normalizeFeedNumber,
  normalizeFeedPath,
  normalizeFeedRepo,
} from "../feeds";
import { parseFileTypeQuery, parseSinceQuery, parseSurfaceQuery } from "../file-type-sql";
import {
  backfillPrActivityState,
  countOpenPullsByRepo,
  getPrActivityRow,
  isPrState,
  listPrActivityPage,
  PULLS_DEFAULT_LIMIT,
  PULLS_DEFAULT_WINDOW_DAYS,
  PULLS_MAX_LIMIT,
  type PrState,
} from "../github-pr-activity";
import { linkedRepoSet } from "../github-repo-links";
import { resolveTitles, withPublicTitleBudget, type TitleInfo } from "../github-titles";
import {
  decodeScopeCursor,
  encodeScopeCursor,
  listWorkspaceRepos,
  prScopeFirstPages,
  prScopeQuery,
  REPOS_DEFAULT_LIMIT,
  REPOS_MAX_LIMIT,
  scanScopeKeys,
  SCOPE_DEFAULT_LIMIT,
  SCOPE_MAX_LIMIT,
} from "../pr-scope";
import { heavyReadRateLimit } from "../read-limits";
import { THUMB_META_KEYS, toThumbItem } from "../scope-service";
import type { PullsResponse, ReposResponse, ScopeFilesResponse } from "../scope-wire";
import { objectPublicUrls, storageConfig } from "../storage";
import { requireScope } from "../workspace";

const THUMBNAIL_LIMIT = 4;

function scoped(scope: Parameters<typeof requireScope>[0]): MiddlewareHandler<DualAuthVars> {
  return requireScope(scope) as unknown as MiddlewareHandler<DualAuthVars>;
}
const heavyRead = heavyReadRateLimit as unknown as MiddlewareHandler<DualAuthVars>;

function parseState(raw: string | undefined): PrState | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (isPrState(raw)) return raw;
  throw new ValidationError("state must be open, closed, or merged.", { code: "invalid_state" });
}

/** `?all=1` opts out of the recency window; any other value keeps it. */
function pullsSince(all: string | undefined, now: number = Date.now()): string | undefined {
  if (all === "1") return undefined;
  return new Date(now - PULLS_DEFAULT_WINDOW_DAYS * 86_400_000).toISOString();
}

/** Lowercased `owner/repo`; 400 `feed_invalid_field` otherwise. */
function parseRepo(raw: string): string {
  return unwrapFeedMutation(normalizeFeedRepo(raw)).value;
}

/**
 * How long `/pulls` waits for titles when every row already has a stored
 * title to show: long enough for the KV cache reads, not for GitHub. The
 * full resolve keeps running after the response and backfills the rows.
 */
const STORED_TITLE_WAIT_MS = 250;

/**
 * Signed-in title lookup for PR rows (member audience, #1065): private titles
 * resolve only for repos linked to this workspace; every other ref uses the
 * public ladder. `pending` is the whole resolve; `titles` is what landed
 * within `waitMs` (the public title budget by default), so a slow GitHub
 * never stalls the list.
 */
function resolvePullTitles(
  env: Env,
  refs: string[],
  linkedRepos: ReadonlySet<string>,
  waitMs?: number,
): {
  pending: Promise<Record<string, TitleInfo | null>>;
  titles: Promise<Record<string, TitleInfo | null>>;
} {
  if (refs.length === 0) return { pending: Promise.resolve({}), titles: Promise.resolve({}) };
  const pending = resolveTitles(env, refs, { audience: "member", linkedRepos });
  return { pending, titles: withPublicTitleBudget(pending, waitMs).then((found) => found ?? {}) };
}

/**
 * A PR title stored on the rollup row, served only when this workspace may see
 * the repo's private titles (the repo is linked to it). A stored title may
 * predate a link change or a repo going private, or come from another
 * workspace that owned the row.
 */
function storedTitleFor(
  linkedRepos: ReadonlySet<string>,
  repo: string,
  title: string | null,
): string | null {
  return linkedRepos.has(repo) ? title : null;
}

export async function pullsHandler(c: Context<DualAuthVars>) {
  const workspace = c.get("workspaceName");
  const db = dbFor(c.env);
  const limit = parseLimit(c.req.query("limit"), PULLS_DEFAULT_LIMIT, PULLS_MAX_LIMIT);
  const state = parseState(c.req.query("state"));
  const repoParam = c.req.query("repo");
  const repo = repoParam ? parseRepo(repoParam) : undefined;
  // Narrows thumbnails only: a PR with no media of this type stays listed.
  const type = parseFileTypeQuery(c.req.query("type"));
  const surface = parseSurfaceQuery(c.req.query("surface"));
  const cursor = decodeScopeCursor(c.req.query("cursor"));
  // Recency window instead of a row cap: only PRs with media in the last 90
  // days unless `all=1` (the Files list's "Show older pull requests"). An
  // explicit `since` replaces the window and also narrows the thumbnails.
  const uploadedSince = parseSinceQuery(c.req.query("since"));
  const since = uploadedSince ?? pullsSince(c.req.query("all"));
  // `thumbnails=0` skips the per-PR thumbnail queries (the repo page's
  // "Recent pull requests" list shows titles only); rows carry `[]`.
  const withThumbnails = c.req.query("thumbnails") !== "0";

  const [page, linkedRepos, cfg] = await Promise.all([
    boundedDataRead(
      c,
      () => listPrActivityPage(db, workspace, { repo, state, since, cursor, limit }),
      { name: "d1_pulls_list" },
    ),
    linkedRepoSet(db, workspace),
    // Only thumbnails need storage; a names-only read works without it.
    withThumbnails ? storageConfig(c.env, c.get("workspace")) : null,
  ]);
  // Stale-while-revalidate: when every row can show its stored title, wait
  // only for cache hits. GitHub misses resolve after the response.
  const allStored = page.rows.every(
    (row) => storedTitleFor(linkedRepos, row.repo, row.title) !== null,
  );
  // `titles=0` (the hosted MCP's `list_activity`) keeps the stored titles and
  // asks GitHub nothing.
  const lookup = resolvePullTitles(
    c.env,
    c.req.query("titles") === "0" ? [] : page.rows.map((row) => row.ref),
    linkedRepos,
    allStored ? STORED_TITLE_WAIT_MS : undefined,
  );
  const [titles, thumbs] = await Promise.all([
    lookup.titles,
    withThumbnails
      ? boundedDataRead(
          c,
          () =>
            prScopeFirstPages(
              db,
              workspace,
              page.rows.map((row) => ({
                repo: row.repo,
                number: row.prNumber,
                type,
                surface,
                since: uploadedSince,
                limit: THUMBNAIL_LIMIT,
              })),
              { metaKeys: THUMB_META_KEYS },
            ),
          { name: "d1_pulls_thumbs" },
        )
      : [],
  ]);
  // Best effort, off the response path, once the whole resolve settles (it
  // may outlast the wait above). Every resolved title here came from the
  // member audience built from this workspace's own links, and the UPDATE is
  // scoped to this workspace's rows.
  await afterResponse(
    c,
    lookup.pending
      .then((resolved) =>
        backfillPrActivityState(
          db,
          workspace,
          page.rows.flatMap((row) => {
            const info = resolved[row.ref];
            return info && (info.title !== row.title || info.state !== row.state)
              ? [{ ref: row.ref, title: info.title, state: info.state }]
              : [];
          }),
        ),
      )
      .catch(() => undefined),
  );

  const response: PullsResponse = {
    workspace,
    pulls: page.rows.map((row, index) => {
      const info = titles[row.ref];
      return {
        ref: row.ref,
        repo: row.repo,
        number: row.prNumber,
        branch: row.branch,
        title: info?.title ?? storedTitleFor(linkedRepos, row.repo, row.title),
        state: info?.state ?? row.state,
        lastMediaAt: row.lastMediaAt,
        thumbnails: (thumbs[index] ?? []).map((item) => toThumbItem(c.env, cfg!, item)),
      };
    }),
    nextCursor: page.nextCursor ? encodeScopeCursor(page.nextCursor) : null,
  };
  return c.json(response);
}

export async function reposHandler(c: Context<DualAuthVars>) {
  const workspace = c.get("workspaceName");
  const db = dbFor(c.env);
  const limit = parseLimit(c.req.query("limit"), REPOS_DEFAULT_LIMIT, REPOS_MAX_LIMIT);
  // Narrows thumbnails only: every repo with GitHub-tagged media stays listed.
  const type = parseFileTypeQuery(c.req.query("type"));
  const surface = parseSurfaceQuery(c.req.query("surface"));
  // Unlike type/surface, `since` narrows the list too: only repos with media in the window.
  const since = parseSinceQuery(c.req.query("since"));
  // `thumbnails=0` answers names only (the PR view's repo select), skipping
  // the per-repo thumbnail and open-PR queries.
  const namesOnly = c.req.query("thumbnails") === "0";
  const cursor = decodeScopeCursor(c.req.query("cursor"));

  const [page, cfg] = await Promise.all([
    boundedDataRead(c, () => listWorkspaceRepos(db, workspace, { cursor, limit, since }), {
      name: "d1_repos_list",
    }),
    namesOnly ? null : storageConfig(c.env, c.get("workspace")),
  ]);
  const repos = page.repos.map((row) => row.repo);
  const [openCounts, thumbs] = namesOnly
    ? [new Map<string, number>(), []]
    : await boundedDataRead(
        c,
        () =>
          Promise.all([
            countOpenPullsByRepo(db, workspace, repos),
            prScopeFirstPages(
              db,
              workspace,
              repos.map((repo) => ({ repo, type, surface, since, limit: THUMBNAIL_LIMIT })),
              { metaKeys: THUMB_META_KEYS },
            ),
          ]),
        { name: "d1_repos_detail" },
      );

  const response: ReposResponse = {
    workspace,
    repos: page.repos.map((row, index) => ({
      repo: row.repo,
      lastUpdatedAt: row.lastUpdatedAt,
      openPullCount: openCounts.get(row.repo) ?? 0,
      thumbnails: (thumbs[index] ?? []).map((item) => toThumbItem(c.env, cfg!, item)),
    })),
    nextCursor: page.nextCursor ? encodeScopeCursor(page.nextCursor) : null,
  };
  return c.json(response);
}

/**
 * One scope's files (a PR when `number` is set, else the whole repo), newest
 * first, hydrated like a live link for the owner audience. Owner and repo
 * are lowercased before matching. `privateCount` runs on the first page only,
 * reuses the page's HEADs, and is null when the rest of the scope needs more
 * than `PRIVATE_COUNT_PROBE_CAP` storage probes; `liveLink` is the existing
 * feed for exactly this scope; `pull` is this workspace's rollup row for the PR.
 */
export async function scopeFilesHandler(c: Context<DualAuthVars>) {
  const workspace = c.get("workspaceName");
  const record = c.get("workspace");
  const db = dbFor(c.env);
  const repo = parseRepo(`${c.req.param("owner") ?? ""}/${c.req.param("repo") ?? ""}`);
  // Positive integer or absent; anything else is a 400 (`scopeFrom` would
  // silently drop a bad value and widen the scope to the whole repo).
  const number = unwrapFeedMutation(normalizeFeedNumber(c.req.query("number"))).value;
  const type = parseFileTypeQuery(c.req.query("type"));
  const surface = parseSurfaceQuery(c.req.query("surface"));
  const since = parseSinceQuery(c.req.query("since"));
  // Exact `path` tag match (the hosted MCP's `list_repo_files`).
  const rawPath = c.req.query("path");
  const path =
    rawPath === undefined ? undefined : unwrapFeedMutation(normalizeFeedPath(rawPath)).value;
  const cursor = decodeScopeCursor(c.req.query("cursor"));
  const limit = parseLimit(c.req.query("limit"), SCOPE_DEFAULT_LIMIT, SCOPE_MAX_LIMIT);
  // `privateCount=0` skips the count. On a large repo it costs a key scan plus
  // up to PRIVATE_COUNT_PROBE_CAP storage probes (seconds), and only the Copy
  // live link confirm reads it, so page loads opt out and Copy asks later.
  const wantsPrivateCount = !cursor && c.req.query("privateCount") !== "0";
  const scope = { workspace, repo, ...(number > 0 ? { number } : {}) };

  // `hydrate=0` (the hosted MCP's `list_repo_files`): the tagged rows and
  // their URLs only, with no per-object storage read, feed, or private count.
  if (c.req.query("hydrate") === "0") {
    const [rows, cfg] = await Promise.all([
      boundedDataRead(
        c,
        () =>
          prScopeQuery(db, {
            ...scope,
            ...(path ? { path } : {}),
            type,
            surface,
            since,
            cursor,
            limit,
          }),
        { name: "d1_scope_files" },
      ),
      storageConfig(c.env, record),
    ]);
    return c.json({
      repo,
      number: number > 0 ? number : null,
      items: rows.items.map((item) => ({
        key: item.key,
        ...objectPublicUrls(c.env, cfg, item.key),
        updatedAt: item.updatedAt,
        metadata: item.metadata,
      })),
      nextCursor: rows.nextCursor ? encodeScopeCursor(rows.nextCursor) : null,
    });
  }

  const [page, pullRow, feed, linkedRepos] = await boundedDataRead(
    c,
    () =>
      Promise.all([
        prScopeQuery(db, {
          ...scope,
          ...(path ? { path } : {}),
          type,
          surface,
          since,
          cursor,
          limit,
        }),
        number > 0 ? getPrActivityRow(db, workspace, repo, number) : Promise.resolve(null),
        findFeedByScope(db, workspace, repo, "", number),
        linkedRepoSet(db, workspace),
      ]),
    { name: "d1_scope_files" },
  );

  // privateCount is first page only: the share confirm reads it before the
  // first copy. The scan runs alongside hydration. Its cap is the probe cap
  // plus the page plus one: past that, more than PRIVATE_COUNT_PROBE_CAP keys
  // would need a probe, so the count is null whether or not the scan stops.
  const needsScan =
    wantsPrivateCount &&
    !(
      page.nextCursor === null &&
      type === undefined &&
      path === undefined &&
      surface === undefined &&
      since === undefined
    );
  const privateKeys = new Set<string>();
  const [items, scanned] = await Promise.all([
    hydrateFeedItems(c.env, record, page.items, {
      audience: "owner",
      privateKeys,
      requirePublicUrls: false,
    }),
    needsScan
      ? boundedDataRead(
          c,
          () => scanScopeKeys(db, scope, { cap: PRIVATE_COUNT_PROBE_CAP + page.items.length + 1 }),
          { name: "d1_scope_scan" },
        )
      : null,
  ]);
  if (feed) {
    for (const item of items) item.pageUrl = feedItemUrl(c.env, feed.id, item.id);
  }

  let privateCount: number | null = null;
  if (wantsPrivateCount) {
    const keys = (scanned ?? page.items).map((item) => item.key);
    privateCount = await countPrivateScopeItems(c.env, record, keys, {
      checked: new Set(page.items.map((item) => item.key)),
      privateKeys,
    });
  }

  // Same rule as /pulls. When `pull.title` is null the PR page resolves it
  // through the member titles route (public ladder for unlinked repos).

  const response: ScopeFilesResponse = {
    repo,
    number: number > 0 ? number : null,
    items,
    nextCursor: page.nextCursor ? encodeScopeCursor(page.nextCursor) : null,
    privateCount,
    liveLink: feed ? { id: feed.id, url: feedUrl(c.env, feed.id), source: feed.source } : null,
    pull: pullRow
      ? {
          branch: pullRow.branch,
          title: storedTitleFor(linkedRepos, repo, pullRow.title),
          state: pullRow.state,
        }
      : null,
  };
  return c.json(response);
}

export const workspaceScope = new Hono<DualAuthVars>()
  .get("/:workspace/pulls", dualWorkspaceAuth(), heavyRead, scoped("files:read"), pullsHandler)
  .get("/:workspace/repos", dualWorkspaceAuth(), heavyRead, scoped("files:read"), reposHandler)
  .get(
    "/:workspace/scope/:owner/:repo/files",
    dualWorkspaceAuth(),
    heavyRead,
    scoped("files:read"),
    scopeFilesHandler,
  )
  .onError((err, c) => respondError(c, err));
