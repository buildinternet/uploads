/**
 * GitHub attachment ingest reconcile core (Task 4, spec
 * docs/superpowers/specs/2026-08-11-github-attachment-ingestion-design.md):
 * mirrors `github.com/user-attachments/...` and public Cursor rewrite URLs
 * (`cursor.com/artifacts/c/art-<uuid>`) referenced from a PR/issue body or
 * comment into workspace-owned storage, so they survive independent of the
 * source host and carry the same queryable `gh.*` metadata as every other
 * managed GitHub upload. Viewer (`/artifacts/v/`) and login-walled agent
 * pages are skipped with a hint — they are not fetched as media.
 *
 * The ledger (`github-ingest-ledger.ts`) is the idempotency backbone: a
 * `(repo, assetId)` row records that an asset has already been fetched and
 * stored (`objectKey`), independent of which PR/issue/comment it currently
 * lives under. Reconciling a source diffs "assets currently referenced in
 * this text" against "ledger rows currently attributed to this source":
 * newly-referenced assets not yet ledgered are fetched and stored; ledgered
 * assets no longer referenced are marked `detached` (their `gh.detached`
 * metadata flips to "true", never deleted — the object stays addressable);
 * a detached asset that reappears is reattached without a re-fetch.
 *
 * Guard failures (non-media, oversize, over budget, asset 404/403/410) are
 * PERMANENT skips: recorded in the summary, never ledgered, never thrown —
 * a queue consumer must not retry a payload that will never succeed. An asset
 * download that outruns its deadline is skipped too (`asset_timeout`). Other
 * network failures, GitHub 5xx, and installation-token mint failures throw,
 * so the queue's own retry/backoff handles them.
 */

import { AppError, isRetryableType, NotFoundError } from "@uploads/errors";
import {
  attachmentKeyBasename,
  CURSOR_AGENT_PAGE_SKIP_REASON,
  CURSOR_VIEWER_SKIP_REASON,
  extractIngestAttachments,
  extractUnimportableCursorRefs,
  isCursorAssetId,
  type ExtractedAttachment,
} from "./github-attachment-extract";
import { GH_PRIVATE_ROOT, sanitizeKeySegment } from "./github-comment-render";
import { isPrivateRenderTarget } from "./private-host";
import {
  githubAppConfig,
  githubFetch,
  githubHeaders,
  installationForRepo,
  installationToken,
} from "./github-app";
import { resolveGhKeyContextSafe, type GhKeyMode } from "./github-private-prefix-service";
import {
  ledgerRow,
  ledgerRowsForSource,
  ledgerRowsForTarget,
  recordIngestedAsset,
  setLedgerDetached,
  setLedgerSource,
} from "./github-ingest-ledger";
import { updateFileMetadataValue } from "./file-metadata";
import {
  detectContentType,
  detectImageDimensions,
  extensionForContentType as guardsExtensionForContentType,
  maxBytesForContentType,
  resolveUploadPolicy,
  uploadKind,
  uploadLimits,
} from "./guards";
import { putObject } from "./files-core";
import { findRepoLinkStrict } from "./github-repo-links";
import { resolveRepoCommentOptions } from "./repo-comment-config";
import { loadWorkspaceRecord, type WorkspaceRecord } from "./workspace";
import { dbFor } from "./db-session";
import { PR_MEDIA_ARTIFACT_NAME } from "./github-pr-artifact";

export interface IngestSourceRef {
  repo: string;
  kind: "pull" | "issues";
  num: number;
  /**
   * "body", "comment:<id>", or "artifact:<number>" (a pull request
   * artifact) — the ledger's `source` column.
   */
  source: string;
}

/** Ledger source for a pull request artifact, by its number on the PR. */
export const ARTIFACT_SOURCE_PREFIX = "artifact:";

export interface IngestSummary {
  /** Object keys newly written this pass. */
  ingested: string[];
  /** Object keys whose ledger row (and gh.detached metadata) un-detached. */
  reattached: string[];
  /** Object keys whose ledger row (and gh.detached metadata) detached. */
  detached: string[];
  /** Permanent guard failures — never ledgered, never retried. */
  skipped: { url: string; reason: string }[];
}

export interface IngestDeps {
  fetchImpl?: typeof fetch;
  putImpl?: typeof putObject;
  /**
   * Installation token already minted by the caller (`ingestForWebhook` and
   * `reconcileIngestTarget` both mint one to fetch the source text before
   * reconciling) — `fetchAndStore` reuses it instead of minting a fresh
   * token per attachment. Absent only for a direct `reconcileIngestSource`
   * call with no pre-minted token, which still self-mints as before.
   */
  token?: string;
  /**
   * Repo-level key mode (issue #631), resolved ONCE per `ingestForWebhook`/
   * `reconcileIngestTarget` call and threaded through every
   * `reconcileIngestSource`/`fetchAndStore` call it makes — never re-resolved
   * per attachment. Absent (a direct `reconcileIngestSource` call with no
   * mode supplied, as every pre-#631 test does) defaults to plain, same as
   * today's behavior.
   */
  mode?: GhKeyMode;
  /**
   * Re-admit attachments authored by `*[bot]` logins (issue #690 junk
   * filter). Absent/false — the default — skips them permanently
   * (`bot_author`); webhook ingestion threads the resolved
   * `ingestBotAttachments` knob through here.
   */
  ingestBotAuthors?: boolean;
}

/**
 * Floor on either pixel dimension for ingested images (issue #690): the
 * emoji, badge, and tracking-pixel junk bots embed is far below it, real
 * screenshots are far above. Applies only when the header's dimensions are
 * decodable — an undecodable header fails open, since this is an index tier
 * whose originals stay on GitHub either way.
 */
const MIN_INGEST_IMAGE_DIMENSION = 200;

function emptySummary(): IngestSummary {
  return { ingested: [], reattached: [], detached: [], skipped: [] };
}

function mergeSummary(into: IngestSummary, from: IngestSummary): void {
  into.ingested.push(...from.ingested);
  into.reattached.push(...from.reattached);
  into.detached.push(...from.detached);
  into.skipped.push(...from.skipped);
}

/**
 * Extension for an ingested asset's key. Accepted types get their canonical
 * extension from the shared upload table in guards.ts (`image/jpeg` → `jpg`,
 * `video/quicktime` → `mov`), so there is no shadow list to keep in sync —
 * see the media-gate comment in `fetchAndStore`. The subtype fallback only
 * covers a type outside that table, which the gate already refuses.
 */
function extensionForKey(contentType: string): string {
  return guardsExtensionForContentType(contentType) ?? contentType.split("/")[1] ?? "bin";
}

/**
 * DELIBERATELY a different layout from github-promote.ts's
 * `gh/<owner>/<name>/pull/<num>/<filename>` attachment prefix, so promote
 * never sees ingested assets. The managed comment finds them through the
 * ledger instead (`gatherAttachments`, github-comment.ts).
 */
function ingestKey(ref: IngestSourceRef, assetId: string, ext: string): string {
  return `${ingestKeyPrefix(ref)}${attachmentKeyBasename(assetId)}.${ext}`;
}

/** `gh/<owner>-<name>/<kind>-<num>/`, the folder `ingestKey` writes into. */
function ingestKeyPrefix(target: { repo: string; kind: string; num: number }): string {
  const [owner, name] = target.repo.split("/");
  const repoSeg =
    `${sanitizeKeySegment(owner ?? "")}-${sanitizeKeySegment(name ?? "")}`.toLowerCase();
  return `gh/${repoSeg}/${target.kind}-${target.num}/`;
}

/**
 * Every folder an ingested asset for `target` can sit in: the plain one,
 * plus the private `ingest/` folder under each of `prefixIds`.
 */
export function ingestKeyPrefixes(
  target: { repo: string; kind: string; num: number },
  prefixIds: readonly string[],
): string[] {
  return [
    ingestKeyPrefix(target),
    ...prefixIds.map((id) => `${GH_PRIVATE_ROOT}${id}/ingest/${target.kind}-${target.num}/`),
  ];
}

/**
 * Private-repo ingest key: `gh/private/<id>/ingest/<kind>-<num>/<basename>.<ext>`.
 * Deliberately a distinct `ingest/` segment from `ghPrivateKeyPrefix`'s
 * `<kind>/<num>/` layout (github-comment-render.ts), for the same reason as
 * the plain `ingestKey` above.
 */
function privateIngestKey(
  prefixId: string,
  ref: IngestSourceRef,
  assetId: string,
  ext: string,
): string {
  return `${ingestKeyPrefixes(ref, [prefixId])[1]}${attachmentKeyBasename(assetId)}.${ext}`;
}

/** `ingestKey` when `mode` is plain, `privateIngestKey` when private. */
function ingestKeyForMode(
  mode: GhKeyMode,
  ref: IngestSourceRef,
  assetId: string,
  ext: string,
): string {
  return mode.mode === "private"
    ? privateIngestKey(mode.prefixId, ref, assetId, ext)
    : ingestKey(ref, assetId, ext);
}

function ingestMetadata(
  ref: IngestSourceRef,
  author: string | null,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    "gh.repo": ref.repo.toLowerCase(),
    // Stored vocabulary is singular ("issue"/"pull"), matching the CLI
    // (packages/uploads/src/github.ts) and `deriveGithubContext`
    // (routes/public-files.ts). `ref.kind` itself stays plural ("issues") —
    // that's the GitHub REST API path segment, also used for the object-key
    // layout above (`{pull|issues}-{num}`), which is unrelated to this
    // stored value and unchanged.
    "gh.kind": ref.kind === "issues" ? "issue" : "pull",
    "gh.number": String(ref.num),
    "gh.origin": "github",
    ...(author ? { "gh.author": author } : {}),
    "gh.detached": "false",
    "gh.source": ref.source,
    ...extra,
  };
}

const CURSOR_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CURSOR_MAX_REDIRECTS = 5;

/** Path leaf from a URL, query string discarded — never persist S3 signatures. */
function filenameLeafFromUrl(url: URL): string | undefined {
  const last = url.pathname.replace(/\/+$/, "").split("/").pop();
  if (!last) return undefined;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function publicHttpsUrl(raw: string, base?: string): URL | null {
  try {
    const url = new URL(raw, base);
    if (url.protocol !== "https:") return null;
    if (url.username !== "" || url.password !== "") return null;
    if (isPrivateRenderTarget(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Object-key basename. GitHub stays `attachmentKeyBasename(assetId)`.
 * Cursor prefers markdown/HTML alt, then the `/c/` redirect's S3 path leaf,
 * then `art-<uuid>` plus the sniffed extension the caller appends.
 */
function ingestObjectBasename(attachment: ExtractedAttachment, nameHint?: string): string {
  if (isCursorAssetId(attachment.id) && nameHint?.trim()) {
    const cleaned = attachmentKeyBasename(nameHint.trim()).replace(/\.[a-z0-9]{1,8}$/i, "");
    if (cleaned) return cleaned;
  }
  return attachmentKeyBasename(attachment.id);
}

/**
 * Fetch public Cursor `/artifacts/c/art-*` bytes via the stable cursor.com
 * URL. Follows the short-lived S3 302 manually so we can take a filename
 * slug from the path and never persist the signed query string. No GitHub
 * (or Cursor) credentials are sent.
 */
async function fetchCursorArtifact(
  fetchImpl: typeof fetch,
  stableUrl: string,
): Promise<
  { kind: "ok"; bytes: Uint8Array; nameHint?: string } | { kind: "skip"; reason: string }
> {
  let url = publicHttpsUrl(stableUrl);
  if (!url) return { kind: "skip", reason: "asset_not_found" };
  let nameHint: string | undefined;

  for (let hop = 0; hop <= CURSOR_MAX_REDIRECTS; hop++) {
    const res = await githubFetch(fetchImpl, url.href, {
      redirect: "manual",
      headers: { accept: "*/*", "user-agent": "uploads.sh" },
    });

    if (CURSOR_REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location");
      if (!location || hop === CURSOR_MAX_REDIRECTS) {
        return { kind: "skip", reason: "asset_not_found" };
      }
      const next = publicHttpsUrl(location, url.href);
      if (!next) return { kind: "skip", reason: "asset_not_found" };
      url = next;
      const leaf = filenameLeafFromUrl(url);
      if (leaf && !leaf.toLowerCase().startsWith("art-")) nameHint = leaf;
      continue;
    }

    if (res.status === 404 || res.status === 403 || res.status === 410) {
      return { kind: "skip", reason: "asset_not_found" };
    }
    if (!res.ok) {
      throw new Error(`cursor artifact fetch failed: ${res.status}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!nameHint) {
      const leaf = filenameLeafFromUrl(url);
      if (leaf && !leaf.toLowerCase().startsWith("art-")) nameHint = leaf;
    }
    return { kind: "ok", bytes, ...(nameHint ? { nameHint } : {}) };
  }

  return { kind: "skip", reason: "asset_not_found" };
}

/**
 * Deadline for one attachment download, body included. Longer than the 8 s
 * GitHub API deadline: screen recordings in PR bodies can run to tens of MB.
 */
const ASSET_FETCH_TIMEOUT_MS = 30_000;

type FetchAndStoreResult = { kind: "ok"; key: string } | { kind: "skip"; reason: string };

/**
 * Fetches one asset's bytes (reusing `deps.token` when the caller already
 * minted one, else self-minting), sniffs/guards them, and puts the object.
 * Guard failures return a `skip` result; a failed token mint or a non-guard
 * fetch/put failure throws (transient — see the module doc-comment).
 *
 * Cursor `/artifacts/c/art-*` URLs are fetched without a GitHub token — they
 * are public capability URLs. The installation token is only required for
 * `github.com/user-attachments/...`.
 */
async function fetchAndStore(
  env: Env,
  ws: WorkspaceRecord,
  workspaceName: string,
  ref: IngestSourceRef,
  attachment: ExtractedAttachment,
  author: string | null,
  deps: IngestDeps,
): Promise<FetchAndStoreResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const putImpl = deps.putImpl ?? putObject;

  let bytes: Uint8Array;
  let nameHint = attachment.alt;
  const cursor = isCursorAssetId(attachment.id);

  if (cursor) {
    const fetched = await fetchCursorArtifact(fetchImpl, attachment.url);
    if (fetched.kind === "skip") return fetched;
    bytes = fetched.bytes;
    if (!nameHint) nameHint = fetched.nameHint;
  } else {
    let token = deps.token;
    if (!token) {
      const cfg = githubAppConfig(env);
      if (!cfg) return { kind: "skip", reason: "app_not_configured" };
      const installationId = await installationForRepo(env, cfg, ref.repo, fetchImpl);
      if (installationId === null) return { kind: "skip", reason: "app_not_installed" };
      const minted = await installationToken(env, cfg, installationId, fetchImpl);
      if (!minted) throw new Error("github installation token mint failed");
      token = minted;
    }

    try {
      let res = await githubFetch(
        fetchImpl,
        attachment.url,
        { headers: { authorization: `Bearer ${token}`, "user-agent": "uploads.sh" } },
        ASSET_FETCH_TIMEOUT_MS,
      );
      if (res.status === 404 || res.status === 403) {
        // Private repos: GitHub serves user-attachments only to users with
        // access and 404s an installation token. The rendered body carries a
        // short-lived signed URL for the same asset instead.
        const signed = (await signedAttachmentUrls(fetchImpl, token, ref)).get(
          attachment.id.toLowerCase(),
        );
        if (signed)
          res = await githubFetch(
            fetchImpl,
            signed,
            { headers: { "user-agent": "uploads.sh" } },
            ASSET_FETCH_TIMEOUT_MS,
          );
      }
      if (res.status === 404 || res.status === 403 || res.status === 410) {
        return { kind: "skip", reason: "asset_not_found" };
      }
      if (!res.ok) {
        throw new Error(`github asset fetch failed: ${res.status}`);
      }
      // A declared size over every ceiling is skipped before the body is
      // read, so a large recording never downloads just to be refused.
      const declared = Number(res.headers.get("content-length"));
      const ceiling = uploadLimits(ws);
      if (declared > Math.max(ceiling.maxBytes, ceiling.maxVideoBytes)) {
        await res.body?.cancel();
        return { kind: "skip", reason: "too_large" };
      }
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      // An asset that can't finish inside the deadline won't finish on an
      // immediate queue retry either; retrying would dead-letter the whole
      // event and drop the comment sync with it.
      if (err instanceof Error && err.name === "TimeoutError") {
        return { kind: "skip", reason: "asset_timeout" };
      }
      throw err;
    }
  }

  // Media gate: the Screenshots view mirrors images and video only. A type
  // must be in the workspace's own upload allowlist (`resolveUploadPolicy(ws)
  // .allowed`, guards.ts — no shadow table) AND be an image/video family;
  // PDFs and archives pasted into a PR are left on GitHub. Non-sniffable
  // bytes or a type outside the gate is the same permanent
  // `unsupported_media_type` skip either way. `activeContent: false` (issue
  // #929): the gated types are declared-only, so `detectContentType` returns
  // null for them and the `!sniffed` skip fires before the allowlist is ever
  // consulted — the real gate can't change this outcome, only cost a
  // Flagship evaluation and a KV read per asset. The ceiling below is
  // gate-independent regardless — see `uploadLimits` (guards.ts).
  const policy = resolveUploadPolicy(ws, { activeContent: false });
  const sniffed = detectContentType(bytes);
  if (!sniffed || !policy.allowed.has(sniffed) || uploadKind(sniffed) === "file") {
    return { kind: "skip", reason: "unsupported_media_type" };
  }

  if (bytes.length > maxBytesForContentType(policy, sniffed)) {
    return { kind: "skip", reason: "too_large" };
  }

  const dims = detectImageDimensions(bytes, sniffed);
  if (
    dims &&
    (dims.width < MIN_INGEST_IMAGE_DIMENSION || dims.height < MIN_INGEST_IMAGE_DIMENSION)
  ) {
    return { kind: "skip", reason: "too_small" };
  }

  const mode: GhKeyMode = deps.mode ?? { mode: "plain" };
  const key = ingestKeyForMode(
    mode,
    ref,
    ingestObjectBasename(attachment, nameHint),
    extensionForKey(sniffed),
  );
  try {
    await putImpl(env, ws, key, bytes, workspaceName, {
      metadata: ingestMetadata(ref, author, cursor ? { "gh.provider": "cursor" } : undefined),
      replace: true,
      surface: "github",
    });
  } catch (err) {
    // Taxonomy-based, not an enumerated code list: putObject's guard
    // failures (budget, metadata caps, empty body, unsupported type, …) are
    // all AppError subclasses, and every one of them carries a non-retryable
    // `type` (@uploads/errors' `isRetryableType`) — retrying the identical
    // request later can't succeed, so it's a permanent skip like the other
    // guard checks above. An AppError with a retryable type (rate_limited,
    // unavailable) or any non-AppError failure rethrows, so the queue's own
    // retry/backoff handles it instead. One carve-out: upload_budget_exceeded
    // is typed rate_limited, but its budget window outlasts any queue retry
    // horizon — the spec calls it a permanent skip, not a retry.
    if (
      err instanceof AppError &&
      (!isRetryableType(err.type) || err.code === "upload_budget_exceeded")
    ) {
      return { kind: "skip", reason: err.code ?? err.type };
    }
    throw err;
  }

  await recordIngestedAsset(dbFor(env), {
    repo: ref.repo,
    assetId: attachment.id,
    workspace: workspaceName,
    objectKey: key,
    kind: ref.kind,
    num: ref.num,
    source: ref.source,
    createdAt: new Date().toISOString(),
  });

  return { kind: "ok", key };
}

/**
 * Reconciles ONE source (a body or one comment) against `text`. `text: null`
 * means the source is gone (comment deleted) — every non-detached ledger row
 * currently attributed to `ref.source` is detached, nothing is fetched.
 */
export async function reconcileIngestSource(
  env: Env,
  ws: WorkspaceRecord,
  workspaceName: string,
  ref: IngestSourceRef,
  text: string | null,
  author: string | null,
  deps: IngestDeps = {},
): Promise<IngestSummary> {
  const db = dbFor(env);
  const summary = emptySummary();
  const found = text === null ? [] : extractIngestAttachments(text);
  const foundIds = new Set(found.map((a) => a.id));

  // Hoisted out of the loop below and fetched in parallel — one row lookup
  // per found attachment, independent of the others, rather than serialized
  // await-per-iteration.
  const rows = new Map(
    await Promise.all(found.map(async (a) => [a.id, await ledgerRow(db, ref.repo, a.id)] as const)),
  );

  // Bot-author gate applies only to NEW assets: an already-ledgered asset was
  // admitted under whatever policy held when it was fetched, so reattach/
  // source-move bookkeeping below still runs for it — junk never enters the
  // ledger in the first place, and this loop never re-fetches ledgered rows.
  const skipBotAuthor = author !== null && author.endsWith("[bot]") && !deps.ingestBotAuthors;

  for (const attachment of found) {
    const row = rows.get(attachment.id) ?? null;
    if (row) {
      if (row.detachedAt === null) {
        // Already attached under this exact source — nothing to do. If the
        // image moved between sources (e.g. an edit relocated it from the
        // body into a comment), the ledger's source pointer follows.
        if (row.source !== ref.source) {
          await setLedgerSource(db, ref.repo, attachment.id, ref.source);
        }
        continue;
      }
      // Previously detached, now referenced again — reattach without a
      // re-fetch; the object is still in storage. Metadata write goes
      // first: if it lands but the ledger write then fails and the
      // message retries, the ledger row's `detachedAt !== null` guard
      // above still holds and both writes redo (the metadata UPDATE is
      // idempotent). Ledger-first would let a later metadata failure
      // slip through unseen — the guard would see the already-clean
      // ledger row and skip the row entirely, leaving `gh.detached`
      // permanently stale.
      await updateFileMetadataValue(db, row.workspace, row.objectKey, "gh.detached", "false");
      await setLedgerDetached(db, ref.repo, attachment.id, null);
      summary.reattached.push(row.objectKey);
      continue;
    }

    if (skipBotAuthor) {
      summary.skipped.push({ url: attachment.url, reason: "bot_author" });
      continue;
    }

    const result = await fetchAndStore(env, ws, workspaceName, ref, attachment, author, deps);
    if (result.kind === "skip") {
      summary.skipped.push({ url: attachment.url, reason: result.reason });
      continue;
    }
    summary.ingested.push(result.key);
  }

  const existing = await ledgerRowsForSource(db, ref.repo, ref.kind, ref.num, ref.source);
  for (const row of existing) {
    if (row.detachedAt !== null) continue;
    if (foundIds.has(row.assetId)) continue;
    // Metadata-first for the same retry-safety reason as the reattach
    // branch above: the `detachedAt !== null` guard on entry to this loop
    // only sees stale (pre-write) ledger state on retry if the ledger
    // write is the one that happens last.
    await updateFileMetadataValue(db, row.workspace, row.objectKey, "gh.detached", "true");
    await setLedgerDetached(db, ref.repo, row.assetId, new Date().toISOString());
    summary.detached.push(row.objectKey);
  }

  if (text !== null) {
    const importedArtIds = new Set(
      found.filter((a) => isCursorAssetId(a.id)).map((a) => a.id.slice("cursor/".length)),
    );
    const hasCursorImport = importedArtIds.size > 0;
    for (const skipped of extractUnimportableCursorRefs(text)) {
      if (skipped.kind === "viewer") {
        if (skipped.artId && importedArtIds.has(skipped.artId)) continue;
        summary.skipped.push({ url: skipped.url, reason: CURSOR_VIEWER_SKIP_REASON });
        continue;
      }
      if (hasCursorImport) continue;
      summary.skipped.push({ url: skipped.url, reason: CURSOR_AGENT_PAGE_SKIP_REASON });
    }
  }

  return summary;
}

const SIGNED_ATTACHMENT_RE =
  /https:\/\/private-user-images\.githubusercontent\.com\/[^"'\s<>]*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[^"'\s<>]*/gi;

/**
 * Signed `private-user-images.githubusercontent.com` URLs (`?jwt=`, valid a
 * few minutes) from the source's rendered HTML, keyed by ledger asset id
 * (`assets/<uuid>`). Empty when the source is gone or has none.
 */
async function signedAttachmentUrls(
  fetchImpl: typeof fetch,
  token: string,
  ref: IngestSourceRef,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  // The artifacts API returns no rendered HTML, so a private repo's
  // artifact images have no signed URL to fall back on.
  if (ref.source.startsWith(ARTIFACT_SOURCE_PREFIX)) return out;
  const res = await githubFetch(fetchImpl, sourceUrl(ref), {
    headers: { ...githubHeaders(token), accept: "application/vnd.github.html+json" },
  });
  if (!res.ok) return out;
  const { body_html: html } = (await res.json()) as { body_html?: string | null };
  for (const m of (html ?? "").matchAll(SIGNED_ATTACHMENT_RE)) {
    const id = `assets/${m[1]!.toLowerCase()}`;
    if (!out.has(id)) out.set(id, m[0].replaceAll("&amp;", "&"));
  }
  return out;
}

function sourceUrl(ref: IngestSourceRef): string {
  return ref.source === "body"
    ? `https://api.github.com/repos/${ref.repo}/issues/${ref.num}`
    : `https://api.github.com/repos/${ref.repo}/issues/comments/${ref.source.slice("comment:".length)}`;
}

/** GET the current body/comment text + author from GitHub, or `text: null` on 404. */
async function fetchSourceText(
  fetchImpl: typeof fetch,
  token: string,
  ref: IngestSourceRef,
): Promise<{ text: string | null; author: string | null }> {
  const res = await githubFetch(fetchImpl, sourceUrl(ref), { headers: githubHeaders(token) });
  if (res.status === 404) return { text: null, author: null };
  if (!res.ok) throw new Error(`github source fetch failed: ${res.status}`);
  const body = (await res.json()) as { body?: string | null; user?: { login?: string } };
  return { text: body.body ?? null, author: body.user?.login ?? null };
}

interface PrArtifactRow {
  number: number;
  name?: string;
  type?: string;
  body?: string | null;
  creator?: { login?: string };
}

/**
 * A PR's Markdown artifacts, newest retained version of each whatever its
 * commit, or null when GitHub won't list them (preview off, 404, outage).
 * One page of 100: far beyond what a PR carries. Our own mirror
 * (`uploads.sh media`) is left out; it only repeats uploads.sh URLs.
 */
async function listPrArtifacts(
  fetchImpl: typeof fetch,
  token: string,
  repo: string,
  num: number,
): Promise<PrArtifactRow[] | null> {
  try {
    const res = await githubFetch(
      fetchImpl,
      `https://api.github.com/repos/${repo}/pulls/${num}/artifacts?commit_oid=all&per_page=100`,
      { headers: githubHeaders(token) },
    );
    if (!res.ok) return null;
    const rows = (await res.json().catch(() => null)) as PrArtifactRow[] | null;
    if (!Array.isArray(rows)) return null;
    return rows.filter(
      (row) =>
        typeof row.number === "number" &&
        (row.type ?? "generic") === "generic" &&
        row.name !== PR_MEDIA_ARTIFACT_NAME,
    );
  } catch {
    return null;
  }
}

/**
 * Reconcile every Markdown artifact on a PR, then detach images from
 * artifacts that are gone. Artifacts count whoever posted them: writing one
 * takes Pull requests write, so the bot-author junk filter (#690) that
 * guards comments doesn't apply. Returns the merged summary, or null when
 * the artifacts couldn't be listed (nothing is detached then).
 */
async function reconcilePrArtifacts(
  env: Env,
  ws: WorkspaceRecord,
  workspaceName: string,
  target: { repo: string; num: number },
  token: string,
  deps: IngestDeps,
): Promise<IngestSummary | null> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const rows = await listPrArtifacts(fetchImpl, token, target.repo, target.num);
  if (!rows) return null;
  const summary = emptySummary();
  const seen = new Set<string>();
  for (const row of rows) {
    const ref: IngestSourceRef = {
      repo: target.repo,
      kind: "pull",
      num: target.num,
      source: `${ARTIFACT_SOURCE_PREFIX}${row.number}`,
    };
    seen.add(ref.source);
    mergeSummary(
      summary,
      await reconcileIngestSource(
        env,
        ws,
        workspaceName,
        ref,
        row.body ?? "",
        row.creator?.login ?? null,
        { ...deps, token, ingestBotAuthors: true },
      ),
    );
  }
  // A deleted artifact is simply absent from the list.
  const db = dbFor(env);
  const ledger = await ledgerRowsForTarget(db, target.repo, "pull", target.num);
  for (const row of ledger) {
    if (row.detachedAt !== null) continue;
    if (!row.source.startsWith(ARTIFACT_SOURCE_PREFIX) || seen.has(row.source)) continue;
    await updateFileMetadataValue(db, row.workspace, row.objectKey, "gh.detached", "true");
    await setLedgerDetached(db, target.repo, row.assetId, new Date().toISOString());
    summary.detached.push(row.objectKey);
  }
  return summary;
}

/**
 * Webhook entry point for a PR's artifacts. GitHub sends no artifact
 * event, so PR activity and finished check suites wake this instead.
 * Same no-op rules as `ingestForWebhook` (unlinked repo, import off).
 * Resolves true when an image was imported, reattached or detached, so the
 * caller knows the comment and check need a re-sync.
 */
export async function ingestPrArtifactsForWebhook(
  env: Env,
  target: { repo: string; num: number },
  deps: IngestDeps = {},
): Promise<boolean> {
  const link = await findRepoLinkStrict(dbFor(env), target.repo);
  if (!link) return false;
  const ws = await loadWorkspaceRecord(env, link.workspaceName);
  if (!ws) return false;
  const { options } = await resolveRepoCommentOptions(env, ws, target.repo);
  if (!options.ingestGithubAttachments) return false;

  const fetchImpl = deps.fetchImpl ?? fetch;
  const cfg = githubAppConfig(env);
  if (!cfg) return false;
  const installationId = await installationForRepo(env, cfg, target.repo, fetchImpl);
  if (installationId === null) return false;
  const token = await installationToken(env, cfg, installationId, fetchImpl);
  if (!token) throw new Error("github installation token mint failed");
  const mode = await resolveGhKeyContextSafe(
    env,
    link.workspaceName,
    { repo: target.repo, branch: "" },
    "github-ingest",
  );

  const summary = await reconcilePrArtifacts(env, ws, link.workspaceName, target, token, {
    ...deps,
    mode,
  });
  if (!summary) return false;
  if (summary.skipped.length > 0) {
    console.warn(
      JSON.stringify({
        message: "github ingest skipped attachments",
        repo: target.repo,
        kind: "pull",
        num: target.num,
        source: "artifacts",
        skipped: summary.skipped,
      }),
    );
  }
  return (
    summary.ingested.length > 0 || summary.reattached.length > 0 || summary.detached.length > 0
  );
}

/**
 * Webhook entry point: resolves the repo→workspace link, the per-repo/per-
 * workspace knob (`resolveRepoCommentOptions`'s `ingestGithubAttachments`),
 * fetches the current text for `ref`, and reconciles it. No-ops (resolves,
 * no GitHub calls) when the repo isn't linked, the workspace can't be
 * loaded, or the knob is off. Throws on transient failure (D1 outage via
 * `findRepoLinkStrict`, installation-token mint failure, non-404 GitHub
 * error) so the caller's queue retries the delivery.
 */
export async function ingestForWebhook(
  env: Env,
  ref: IngestSourceRef,
  deps: IngestDeps = {},
): Promise<void> {
  const link = await findRepoLinkStrict(dbFor(env), ref.repo);
  if (!link) return;
  const ws = await loadWorkspaceRecord(env, link.workspaceName);
  if (!ws) return;

  const { options } = await resolveRepoCommentOptions(env, ws, ref.repo);
  if (!options.ingestGithubAttachments) return;

  const fetchImpl = deps.fetchImpl ?? fetch;
  const cfg = githubAppConfig(env);
  if (!cfg) return;
  const installationId = await installationForRepo(env, cfg, ref.repo, fetchImpl);
  if (installationId === null) return;
  const token = await installationToken(env, cfg, installationId, fetchImpl);
  if (!token) throw new Error("github installation token mint failed");

  // Repo-level mode (issue #631), resolved ONCE for this call — `branch: ""`
  // forces the repo-level sentinel regardless of `ref.kind`, matching the
  // ingest key layout's own repo/kind-num shape (no branch segment).
  const mode = await resolveGhKeyContextSafe(
    env,
    link.workspaceName,
    { repo: ref.repo, branch: "" },
    "github-ingest",
  );

  const { text, author } = await fetchSourceText(fetchImpl, token, ref);
  const summary = await reconcileIngestSource(env, ws, link.workspaceName, ref, text, author, {
    ...deps,
    token,
    mode,
    ingestBotAuthors: options.ingestBotAttachments,
  });
  // Skips are permanent and otherwise invisible on the webhook path: nothing
  // is ledgered and no one sees the summary, so log why.
  if (summary.skipped.length > 0) {
    console.warn(
      JSON.stringify({
        message: "github ingest skipped attachments",
        repo: ref.repo,
        kind: ref.kind,
        num: ref.num,
        source: ref.source,
        skipped: summary.skipped,
      }),
    );
  }
}

/**
 * Manual/backfill entry point: reconciles the target's body plus every issue
 * comment (paginated, 100/page, up to 3 pages — a repo with a genuinely
 * longer thread logs a structured truncation notice rather than silently
 * capping). Returns the merged summary across body + all comments.
 *
 * Unlike `ingestForWebhook` (which degrades to a silent no-op when the repo
 * isn't linked or the knob is off — routine, expected states for most repos)
 * a missing/uninstalled GitHub App here is surfaced as a thrown
 * `NotFoundError` (`code: "github_app_not_installed"`): this entry point is
 * driven by an explicit user/admin action whose result is shown back to
 * them, so an empty summary would be indistinguishable from "nothing to
 * ingest" when the real story is "ingestion can't run at all". Token-mint
 * failure still throws a plain (transient) `Error`, unchanged.
 */
export async function reconcileIngestTarget(
  env: Env,
  ws: WorkspaceRecord,
  workspaceName: string,
  target: { repo: string; kind: "pull" | "issues"; num: number },
  deps: IngestDeps = {},
): Promise<IngestSummary> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const merged = emptySummary();

  const cfg = githubAppConfig(env);
  if (!cfg) {
    throw new NotFoundError("github app not configured", { code: "github_app_not_installed" });
  }
  const installationId = await installationForRepo(env, cfg, target.repo, fetchImpl);
  if (installationId === null) {
    throw new NotFoundError("github app not installed on repo", {
      code: "github_app_not_installed",
      details: { repo: target.repo },
    });
  }
  const token = await installationToken(env, cfg, installationId, fetchImpl);
  if (!token) throw new Error("github installation token mint failed");

  // Repo-level mode (issue #631), resolved ONCE for this call — see
  // `ingestForWebhook`'s identical `branch: ""` rationale.
  const mode = await resolveGhKeyContextSafe(
    env,
    workspaceName,
    { repo: target.repo, branch: "" },
    "github-ingest",
  );

  const bodyRes = await githubFetch(
    fetchImpl,
    `https://api.github.com/repos/${target.repo}/issues/${target.num}`,
    { headers: githubHeaders(token) },
  );
  if (!bodyRes.ok) throw new Error(`github source fetch failed: ${bodyRes.status}`);
  const bodyJson = (await bodyRes.json()) as { body?: string | null; user?: { login?: string } };
  const bodyRef: IngestSourceRef = {
    repo: target.repo,
    kind: target.kind,
    num: target.num,
    source: "body",
  };
  // Sources actually reconciled this pass — drives orphan detection below.
  // A comment absent from GitHub's response (deleted) never gets a source
  // ref built for it, so it's never added here; a non-detached ledger row
  // whose source isn't in this set was deleted out from under the ledger.
  const seenSources = new Set<string>(["body"]);
  mergeSummary(
    merged,
    await reconcileIngestSource(
      env,
      ws,
      workspaceName,
      bodyRef,
      bodyJson.body ?? null,
      bodyJson.user?.login ?? null,
      { ...deps, token, mode },
    ),
  );

  const PER_PAGE = 100;
  const MAX_PAGES = 3;
  let sawFullFinalPage = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await githubFetch(
      fetchImpl,
      `https://api.github.com/repos/${target.repo}/issues/${target.num}/comments?per_page=${PER_PAGE}&page=${page}`,
      { headers: githubHeaders(token) },
    );
    if (!res.ok) throw new Error(`github comments fetch failed: ${res.status}`);
    const comments = (await res.json()) as Array<{
      id: number;
      body?: string | null;
      user?: { login?: string };
    }>;

    for (const comment of comments) {
      const commentRef: IngestSourceRef = {
        repo: target.repo,
        kind: target.kind,
        num: target.num,
        source: `comment:${comment.id}`,
      };
      seenSources.add(commentRef.source);
      mergeSummary(
        merged,
        await reconcileIngestSource(
          env,
          ws,
          workspaceName,
          commentRef,
          comment.body ?? null,
          comment.user?.login ?? null,
          { ...deps, token, mode },
        ),
      );
    }

    if (comments.length < PER_PAGE) break;
    if (page === MAX_PAGES) sawFullFinalPage = true;
  }

  // Pull request artifacts carry their own sources and their own deletion
  // check. Mark every artifact source seen so the orphan pass below leaves
  // them to it, including when the list failed.
  if (target.kind === "pull") {
    const artifacts = await reconcilePrArtifacts(env, ws, workspaceName, target, token, {
      ...deps,
      mode,
    });
    if (artifacts) mergeSummary(merged, artifacts);
    for (const row of await ledgerRowsForTarget(dbFor(env), target.repo, "pull", target.num)) {
      if (row.source.startsWith(ARTIFACT_SOURCE_PREFIX)) seenSources.add(row.source);
    }
  }

  if (sawFullFinalPage) {
    console.log(
      JSON.stringify({
        message: "github ingest comment scan truncated",
        repo: target.repo,
        num: target.num,
      }),
    );
  } else {
    // Orphan detection: a comment deleted on GitHub is simply absent from
    // the paginated list above — it never gets a `reconcileIngestSource`
    // pass, so its ledger rows never enter that function's own
    // no-longer-referenced detach loop. Catch those here by detaching every
    // non-detached row for this target whose source we didn't just scan.
    // Skipped entirely when the scan was truncated (above): unseen later
    // pages mean an absent source isn't proof of deletion.
    const rows = await ledgerRowsForTarget(dbFor(env), target.repo, target.kind, target.num);
    for (const row of rows) {
      if (row.detachedAt !== null) continue;
      if (seenSources.has(row.source)) continue;
      // Metadata-first, same retry-safety ordering as the per-source detach
      // path in reconcileIngestSource.
      await updateFileMetadataValue(
        dbFor(env),
        row.workspace,
        row.objectKey,
        "gh.detached",
        "true",
      );
      await setLedgerDetached(dbFor(env), target.repo, row.assetId, new Date().toISOString());
      merged.detached.push(row.objectKey);
    }
  }

  return merged;
}
