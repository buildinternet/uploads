/**
 * Canonical files vertical (issue #613 phase 1): `/:workspace/files*`,
 * mounted at `/v1/workspaces` in `index.ts` so its public paths are
 * `/v1/workspaces/:workspace/files*`. Dual-auth (`dualWorkspaceAuth`) —
 * either a session cookie or a bearer token reaches the same handlers below.
 *
 * Handler bodies are ported verbatim from their pre-#613 homes so response
 * shape is unchanged for every caller that reaches them (directly, or via
 * the old-path aliases in `routes/me.ts`):
 *  - list/search/facets/file-url/visibility: previously session-only, lived
 *    on `/me/workspaces/:name/...` in `routes/me.ts`.
 *  - delete: previously bearer-only path-keyed `DELETE /:key{.+}` on
 *    `/v1/:workspace/files` (`routes/files.ts`) — the shape this canonical
 *    route adopts, fixing the issue's "DELETE keys off a query param" wart
 *    for the canonical surface (the old `/me` query-param path is preserved
 *    verbatim as an alias, not removed).
 *  - sign/put/get/patch: shared with the legacy bearer router through
 *    `files-shared-handlers.ts`; both paths execute the same handler bodies.
 *
 * The canonical list/search response remains distinct from the legacy
 * bearer's list/search contract. Reconciling those shapes stays out of scope.
 *
 * `visibility` keeps the query-param key convention rather than a path
 * segment: this router already relies on Hono's `:key{.+}` catch-all for
 * `delete`, and `routes/files.ts` documents that a catch-all param followed
 * by a static suffix (e.g. `/:key{.+}/visibility`) does not reliably match
 * once the key contains raw slashes in the deployed (non-vitest) router.
 * Kept out of scope for this phase — see `.context/613-api-consolidation-plan.md`.
 */
import { ForbiddenError, NotFoundError, ValidationError } from "@uploads/errors";
import { contentHashForKey, contentHashesForKeys } from "../content-hash";
import { dbFor } from "../db-session";
import { boundedDataRead } from "../data-read-bounds";
import { parseFileTypeQuery, parseSinceQuery, parseSurfaceQuery } from "../file-type-sql";
import { createFilesRouter, signedDownloadUrl } from "@uploads/storage";
import { Hono, type Context, type Handler, type MiddlewareHandler } from "hono";
import {
  dualWorkspaceAuth,
  hasPreresolvedSession,
  resolveSessionUserId,
  type DualAuthVars,
} from "../dual-workspace-auth";
import { respondError } from "../error-response";
import {
  attachmentResponse,
  badKey,
  downloadFilename,
  listObjects,
  setObjectVisibility,
} from "../files-core";
import {
  approveUpload,
  approverLabel,
  attachmentTargetFor,
  holdAgain,
} from "../upload-hold-service";
import { effectiveHold, listHeldKeys, presentHoldMetadata } from "../upload-hold-read";
import { HOLD_AREA_KEY, parseHoldArea, storedHoldReason } from "../upload-hold";
import { readPublicHold } from "../hosted-hold";
import { reviewUrlsFor } from "../read-gate";
import {
  getFileMetadata,
  getMetadataForKeys,
  getObjectUpdatedAt,
  groupObjectsByPath,
  listFacets,
} from "../file-metadata";
import {
  normalizeSearchName,
  parseMetaQueryFilters,
  searchFilesByNameAndMeta,
} from "../file-search";
import { writeRateLimit } from "../guards";
import { heavyReadRateLimit, listingReadRateLimit, readRateLimit } from "../read-limits";
import { memberWorkspaceOr404 } from "../org-workspaces";
import type { SessionVars } from "../session-auth";
import { objectPublicUrls, publicUrl, resolveObjectLane, storage, storageConfig } from "../storage";
import { sanitizeVisibility, VISIBILITY_VALUES } from "../visibility";
import { loadWorkspaceRecord, requireScope } from "../workspace";
import {
  deleteFileHandler,
  getFileHandler,
  patchFileHandler,
  putFileHandler,
  signFileHandler,
  type SharedFilesHandler,
} from "./files-shared-handlers";

// `requireScope`/`writeRateLimit` are typed against `WorkspaceVars`; this
// router's `DualAuthVars` is that type plus session fields, so a Context for
// one is always a valid Context for the other. Same cast pattern as
// `workspaceManageAuth` in `routes/workspaces.ts`.
/** `repo` + `pr`/`issue` on `GET files/held`: one PR or issue, or none. */
function heldTargetFromQuery(
  repo: string | undefined,
  pr: string | undefined,
  issue: string | undefined,
): { repo: string; kind: "pull" | "issues"; num: number } | undefined {
  if (pr === undefined && issue === undefined) return undefined;
  if (pr !== undefined && issue !== undefined) {
    throw new ValidationError("pass pr or issue, not both");
  }
  const num = Number(pr ?? issue);
  if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo) || !Number.isSafeInteger(num) || num < 1) {
    throw new ValidationError("pr and issue need repo (owner/name) and a positive number");
  }
  return { repo: repo.toLowerCase(), kind: pr !== undefined ? "pull" : "issues", num };
}

function scoped(scope: Parameters<typeof requireScope>[0]): MiddlewareHandler<DualAuthVars> {
  return requireScope(scope) as unknown as MiddlewareHandler<DualAuthVars>;
}
const rateLimited = writeRateLimit as unknown as MiddlewareHandler<DualAuthVars>;
// Read-side limiters (issue #829 §3), cast for the same reason as `scoped`
// above. `listingRead` picks its tier from `?metadata`; `heavyRead` is fixed.
const listingRead = listingReadRateLimit as unknown as MiddlewareHandler<DualAuthVars>;
const heavyRead = heavyReadRateLimit as unknown as MiddlewareHandler<DualAuthVars>;
const pointRead = readRateLimit as unknown as MiddlewareHandler<DualAuthVars>;
function shared(handler: SharedFilesHandler): Handler<DualAuthVars> {
  return handler as unknown as Handler<DualAuthVars>;
}

/**
 * Session-only member gate for `file-browser` (issue #613 final phase): a
 * bearer `Authorization` header 403s `file_browser_requires_session` — the
 * files-sdk folder-browser gateway has no bearer analog today and this PR
 * mints none, same posture as `workspace-members.ts`'s `sessionMemberGate`
 * and `workspace-settings.ts`'s tiered gates. Bearer discrimination mirrors
 * those: a preset (`hasPreresolvedSession`, e.g. a forwarded `/me` request)
 * always wins, unconditionally, before ever looking at the `Authorization`
 * header — a forwarded request keeps its original headers verbatim, so a
 * caller who authenticated to `/me` with a Better Auth bearer session (no
 * cookie) must not be rejected a second time here.
 */
function sessionFileBrowserGate(): MiddlewareHandler<DualAuthVars> {
  return async (c, next) => {
    if (!hasPreresolvedSession(c.req.raw) && c.req.header("Authorization")?.startsWith("Bearer ")) {
      throw new ForbiddenError("requires a session", { code: "file_browser_requires_session" });
    }
    const userId = await resolveSessionUserId(c as unknown as Context<SessionVars>);
    const name = c.req.param("workspace") ?? "";
    if (!name) throw new NotFoundError("workspace not found", { code: "workspace_not_found" });
    await memberWorkspaceOr404(c.env, userId, name);
    await next();
  };
}

export const workspaceFiles = new Hono<DualAuthVars>()

  // Folder-aware listing, D1 `gh.*` metadata hydrated by default. Query params:
  // `prefix`/`cursor` pass straight through, `limit` defaults to 100
  // (clamped inside `listObjects`), `delimiter` enables S3-style "folder"
  // navigation via `listObjects`'s `prefixes`. `metadata=0`/`false` skips the
  // D1 metadata hydration pass for callers that discard it anyway (issue
  // #829 §5) — same param name as the legacy `?metadata=1` opt-in on
  // `files.ts`'s plain listing, inverted here since this route hydrates by
  // default. Response shape is unchanged either way: `metadata` is simply
  // `undefined` per item when hydration is skipped, same as it already is
  // for any key with no D1 metadata row.
  .get("/:workspace/files", dualWorkspaceAuth(), listingRead, scoped("files:read"), async (c) => {
    const record = c.get("workspace");
    const name = c.get("workspaceName");
    const { prefix, delimiter, cursor } = c.req.query();
    const limit = Number(c.req.query("limit") ?? 100) || 100;
    const {
      items,
      cursor: nextCursor,
      prefixes,
    } = await listObjects(c.env, record, { prefix, delimiter, limit, cursor });

    const metadataParam = c.req.query("metadata");
    const skipMetadata = metadataParam === "0" || metadataParam === "false";

    const files = skipMetadata
      ? items
      : await (async () => {
          const metaByKey = await boundedDataRead(
            c,
            async () => {
              const rows = await getMetadataForKeys(
                dbFor(c.env),
                name,
                items.map((item) => item.key),
              );
              return presentHoldMetadata(c.env, name, rows);
            },
            { name: "d1_files_meta" },
          );
          return items.map((item) => ({ ...item, metadata: metaByKey.get(item.key) }));
        })();

    return c.json({ files, prefixes, cursor: nextCursor });
  })

  // Metadata + filename search — AND-of-equality `meta.*` filters and/or a
  // `name` substring term. Results carry no `visibility` (not in the D1
  // index — accepted caveat, same as the pre-#613 session route).
  .get(
    "/:workspace/files/search",
    dualWorkspaceAuth(),
    heavyRead,
    scoped("files:read"),
    async (c) => {
      const record = c.get("workspace");
      const name = c.get("workspaceName");
      const query = c.req.query();
      const rawName = c.req.query("name");
      const nameTerm = rawName === undefined ? undefined : normalizeSearchName(rawName);
      const filters = parseMetaQueryFilters(query, (param) => c.req.queries(param));
      const hasMeta = Object.keys(filters).length > 0;

      if (!hasMeta && nameTerm === undefined) {
        throw new ValidationError("at least one meta.* filter or name is required", {
          code: "file_metadata_invalid_key",
        });
      }

      // `limit` narrows the page below the server cap (never raises it) — added
      // for the bearer-find migration (#613), whose callers pass `--limit`.
      const SEARCH_LIMIT = 100;
      const rawLimit = Number(c.req.query("limit") ?? SEARCH_LIMIT) || SEARCH_LIMIT;
      const pageSize = Math.min(Math.max(1, Math.floor(rawLimit)), SEARCH_LIMIT);
      const cfg = await storageConfig(c.env, record);
      // `collapse=promoted` drops promoted branch originals so the screenshots
      // drill-in (?path=…) doesn't list a shot twice — once from its `branch/<b>/`
      // key and once from the promoted `pull/<n>/` copy. Opt-in: a bare search
      // (and the `find_files` tool) still returns every matching object.
      const collapsePromotedShadows = c.req.query("collapse") === "promoted";
      const { matches, truncated, cursor } = await boundedDataRead(
        c,
        () =>
          searchFilesByNameAndMeta(c.env, record, name, {
            filters: hasMeta ? filters : undefined,
            nameTerm,
            prefix: query.prefix,
            pageSize,
            collapsePromotedShadows,
            ...(query.cursor ? { cursor: query.cursor } : {}),
          }),
        { name: "d1_files_search" },
      );
      // Upload time per match so the screenshots drill-in pop-over can show it
      // (the grouped by-path route surfaces the same via `updatedAt`).
      const updatedByKey = await boundedDataRead(
        c,
        () =>
          getObjectUpdatedAt(
            dbFor(c.env),
            name,
            matches.map((m) => m.key),
          ),
        { name: "d1_files_updated_at" },
      );

      return c.json({
        items: matches.map((match) => {
          const urls = objectPublicUrls(c.env, cfg, match.key);
          const updatedAt = updatedByKey.get(match.key);
          return {
            key: match.key,
            url: urls.url,
            embedUrl: urls.embedUrl,
            metadata: match.metadata,
            ...(updatedAt !== undefined ? { updatedAt } : {}),
          };
        }),
        truncated,
        // Additive continuation (issue #829 §4): opaque, non-null exactly when
        // `truncated` is true. Hand it back as `?cursor=` for the next page.
        cursor,
      });
    },
  )

  // Facet discovery for the files filter bar: which metadata keys this
  // workspace actually contains, and (with `?key=`) that key's values.
  .get(
    "/:workspace/files/facets",
    dualWorkspaceAuth(),
    heavyRead,
    scoped("files:read"),
    async (c) => {
      return c.json(
        await boundedDataRead(
          c,
          () => listFacets(dbFor(c.env), c.get("workspaceName"), c.req.query("key")),
          {
            name: "d1_files_facets",
          },
        ),
      );
    },
  )

  // Recent uploads grouped by their `path` metadata value — the screenshots
  // page's single overview query (spec: docs/superpowers/specs/
  // 2026-08-10-screenshots-by-path-design.md). Drill-in reuses the sibling
  // `files/search?meta.path=…` route; this one answers "which paths, how
  // recent, first few keys" plus a `catalog` of every unique (project, path)
  // — each with a shorter thumb strip of its own — so the page can filter AND
  // render every group's thumbs without a second query. `state` and
  // `gh.kind`/`gh.number` are the metadata keys enriched — the page badges
  // before/after and names the PR in the hover preview, and nothing else
  // leaks into the payload. Enrichment stays scoped to the thumbed groups'
  // keys plus `latest`, so the catalog's growth never widens the two D1
  // enrichment queries; catalog-only strips carry key/url/embedUrl alone.
  .get(
    "/:workspace/files/by-path",
    dualWorkspaceAuth(),
    heavyRead,
    scoped("files:read"),
    async (c) => {
      const record = c.get("workspace");
      const name = c.get("workspaceName");
      // Opt-in "Merged only" filter (Screenshots page toggle) — leaves the
      // default (unfiltered) overview and general `meta.gh.merged=` search
      // semantics untouched.
      const mergedOnly = c.req.query("merged") === "1";
      const type = parseFileTypeQuery(c.req.query("type"));
      const surface = parseSurfaceQuery(c.req.query("surface"));
      const since = parseSinceQuery(c.req.query("since"));
      const { groups, catalog, projects, latest, truncated, catalogTruncated } =
        await boundedDataRead(
          c,
          () => groupObjectsByPath(dbFor(c.env), name, { mergedOnly, type, surface, since }),
          { name: "d1_screenshots_by_path" },
        );
      const shotKeys = [
        ...groups.flatMap((group) => group.recent),
        ...latest.map((item) => item.key),
      ];
      // `gh.ref` lets the pop-over resolve live PR/issue status via /github/titles;
      // `updatedAt` gives it the shot's upload time (the `latest` feed already
      // carries `uploadedAt`, this brings the same to the grouped `recent` strips).
      // Independent reads, so they run together rather than back to back.
      const [metaByKey, updatedByKey, cfg] = await Promise.all([
        boundedDataRead(
          c,
          () =>
            getMetadataForKeys(dbFor(c.env), name, shotKeys, {
              metaKeys: ["state", "gh.kind", "gh.number", "gh.ref"],
            }),
          { name: "d1_files_meta" },
        ),
        boundedDataRead(c, () => getObjectUpdatedAt(dbFor(c.env), name, shotKeys), {
          name: "d1_files_updated_at",
        }),
        storageConfig(c.env, record),
      ]);
      const shotItem = (key: string) => {
        const urls = objectPublicUrls(c.env, cfg, key);
        const meta = metaByKey.get(key);
        const state = meta?.state;
        const ghKind = meta?.["gh.kind"];
        const ghNumber = meta?.["gh.number"];
        const ghRef = meta?.["gh.ref"];
        const updatedAt = updatedByKey.get(key);
        return {
          key,
          url: urls.url,
          embedUrl: urls.embedUrl,
          ...(state !== undefined ? { state } : {}),
          ...(ghKind !== undefined ? { ghKind } : {}),
          ...(ghNumber !== undefined ? { ghNumber } : {}),
          ...(ghRef !== undefined ? { ghRef } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
        };
      };

      return c.json({
        groups: groups.map((group) => ({
          project: group.project,
          path: group.path,
          ...(group.by ? { by: group.by } : {}),
          count: group.count,
          lastUpdated: group.lastUpdated,
          recent: group.recent.map(shotItem),
        })),
        // Every catalog entry carries its own (shorter) strip, so the page can
        // render thumbs for groups past the thumbed cap without fetching one
        // search per group. Those keys are NOT metadata-enriched (see above):
        // `objectPublicUrls` is pure computation, so this costs no extra D1.
        catalog: catalog.map((entry) => ({
          project: entry.project,
          path: entry.path,
          ...(entry.by ? { by: entry.by } : {}),
          count: entry.count,
          lastUpdated: entry.lastUpdated,
          recent: entry.recent.map(shotItem),
        })),
        projects,
        // Flat newest-first feed (the "Recent" view) — same item shape as
        // `recent`, plus which (project, path) each shot belongs to.
        latest: latest.map((item) => ({
          ...shotItem(item.key),
          project: item.project,
          path: item.path,
          ...(item.by ? { by: item.by } : {}),
          uploadedAt: item.uploadedAt,
        })),
        truncated,
        catalogTruncated,
      });
    },
  )

  // Resolve a selected file to a usable URL (issue #613 wart fix: this used
  // to live outside `files/`, at `/me/workspaces/:name/file-url`). Public URL
  // when the workspace has one; otherwise a short-lived signed download URL
  // when the provider can sign; otherwise a typed error rather than a 200
  // with `url: null`.
  //
  // Two-lane storage: resolves across lanes so a fallback-only key (uploaded
  // before a storage switch) still gets a usable URL — the public URL, or the
  // signed URL, is minted against the lane that actually holds the object,
  // not the workspace's current active lane.
  .get(
    "/:workspace/files/file-url",
    dualWorkspaceAuth(),
    pointRead,
    scoped("files:read"),
    async (c) => {
      const record = c.get("workspace");
      const key = c.req.query("key") ?? "";
      if (badKey(key)) throw new NotFoundError();
      const lane = await resolveObjectLane(c.env, record, key);
      if (!lane) throw new NotFoundError();

      const url = publicUrl(lane.config, key);
      if (url) return c.json({ url });

      const signed = await signedDownloadUrl(lane.store, key);
      if (signed) return c.json({ url: signed });

      throw new ValidationError(
        "no public or signed URL available for this workspace's storage configuration",
        { code: "file_url_unavailable" },
      );
    },
  )

  // Toggle a file's visibility. A hosted lane writes `ai.visibility`.
  // A bring-your-own bucket still rewrites object metadata. The key stays
  // a query param; see the module docblock above.
  .patch(
    "/:workspace/files/visibility",
    dualWorkspaceAuth(),
    rateLimited,
    scoped("files:write"),
    async (c) => {
      const record = c.get("workspace");
      const key = c.req.query("key") ?? "";
      if (badKey(key)) throw new NotFoundError();

      const body = await c.req.json().catch(() => null);
      const requested = (body as { visibility?: unknown } | null)?.visibility;
      if (
        typeof requested !== "string" ||
        !(VISIBILITY_VALUES as readonly string[]).includes(requested)
      ) {
        throw new ValidationError('visibility must be "public" or "private"', {
          code: "invalid_visibility",
        });
      }

      const store = await storage(c.env, record);
      await setObjectVisibility(
        c.env,
        record,
        c.get("workspaceName"),
        store,
        key,
        requested as "public" | "private",
      );

      return c.json({ key, visibility: sanitizeVisibility(requested) ?? "public" });
    },
  )

  // Files held for approval (`upload-hold.ts`), optionally under one key
  // prefix, or on one PR or issue (`repo` with `pr` or `issue`). A
  // private-prefix key names its repo only in `gh.repo`, so the PR filter
  // reads it rather than matching the key.
  .get("/:workspace/files/held", dualWorkspaceAuth(), scoped("files:read"), async (c) => {
    const name = c.get("workspaceName");
    const prefix = c.req.query("prefix") ?? "";
    const target = heldTargetFromQuery(
      c.req.query("repo"),
      c.req.query("pr"),
      c.req.query("issue"),
    );
    const held = (await listHeldKeys(c.env, name)).filter((key) => key.startsWith(prefix));
    const [meta, hashes] = await Promise.all([
      getMetadataForKeys(dbFor(c.env), name, held, {
        metaKeys: [HOLD_AREA_KEY, "ai.secret", "ai.pii", "gh.repo"],
      }),
      contentHashesForKeys(dbFor(c.env), name, held),
    ]);
    const keys = target
      ? held.filter((key) => {
          const on = attachmentTargetFor(key, meta.get(key) ?? {});
          return on?.repo === target.repo && on.kind === target.kind && on.num === target.num;
        })
      : held;
    // Members only: this route is behind workspace auth.
    const reviewUrls = await reviewUrlsFor(c.env, c.get("workspace"), keys);
    return c.json({
      items: keys.map((key) => {
        const row = meta.get(key) ?? {};
        return {
          key,
          reason: storedHoldReason(row),
          // Kept for older clients. Bytes no longer leave the public bucket.
          moved: false,
          area: parseHoldArea(row[HOLD_AREA_KEY]) ?? null,
          sha: hashes.get(key) ?? null,
          reviewUrl: reviewUrls.get(key) ?? null,
        };
      }),
    });
  })

  // A held file's bytes, for a member checking it before approval. A hosted
  // hold streams the public object. A BYO hold 404s: its own domain serves it.
  .get("/:workspace/files/held/download", dualWorkspaceAuth(), scoped("files:read"), async (c) => {
    const name = c.get("workspaceName");
    const key = c.req.query("key") ?? "";
    if (badKey(key)) throw new NotFoundError();
    const publicFile = await readPublicHold(c.env, c.get("workspace"), name, key);
    if (!publicFile) throw new NotFoundError("no held copy of this file", { code: "not_held" });
    return attachmentResponse(
      publicFile,
      downloadFilename(key, publicFile.metadata?.["source-name"]),
    );
  })

  // Release a file held for approval (`upload-hold.ts`). Idempotent: a key
  // that is not held answers 200 with `approved: false`.
  .post(
    "/:workspace/files/approve",
    dualWorkspaceAuth(),
    rateLimited,
    scoped("files:write"),
    async (c) => {
      const record = c.get("workspace");
      const workspaceName = c.req.param("workspace");
      const key = c.req.query("key") ?? "";
      if (badKey(key)) throw new NotFoundError();
      const by = await approverLabel(c.env, c.get("uploaderIdentity"));
      const result = await approveUpload(
        c.env,
        record,
        workspaceName,
        key,
        by,
        c.req.query("expected_sha"),
      );
      return c.json({ key, ...result });
    },
  )

  // Hold an approved file again (`holdAgain`), for a member who approved
  // it by mistake. A file that is not approved answers 200 with
  // `held: false`.
  .post(
    "/:workspace/files/hold",
    dualWorkspaceAuth(),
    rateLimited,
    scoped("files:write"),
    async (c) => {
      const key = c.req.query("key") ?? "";
      if (badKey(key)) throw new NotFoundError();
      const by = await approverLabel(c.env, c.get("uploaderIdentity"));
      const result = await holdAgain(
        c.env,
        c.get("workspace"),
        c.req.param("workspace"),
        key,
        by,
        c.req.query("expected_sha"),
      );
      return c.json({ key, ...result });
    },
  )

  // A file's hold state for members: held, approved (with who and when),
  // or never held. Feeds the file page's Reviewed note; the public API
  // strips every `ai.*` row, so this is the only place it shows.
  .get("/:workspace/files/review", dualWorkspaceAuth(), scoped("files:read"), async (c) => {
    const key = c.req.query("key") ?? "";
    if (badKey(key)) throw new NotFoundError();
    const workspaceName = c.get("workspaceName");
    const meta = await getFileMetadata(dbFor(c.env), workspaceName, key);
    const view = await effectiveHold(c.env, workspaceName, key, meta);
    const sha = await contentHashForKey(dbFor(c.env), workspaceName, key);
    return c.json({
      key,
      hold: view.hold,
      reason: view.hold ? storedHoldReason(meta) : null,
      by: view.by,
      at: view.at,
      sha: sha ?? null,
    });
  })

  // files-sdk's folder-aware browser gateway (issue #613 final phase, moved
  // verbatim from `routes/me.ts`). Session-member-gated only — see
  // `sessionFileBrowserGate`'s docblock. Its path is `/:workspace/file-browser`
  // (a sibling of `/:workspace/files*`, not nested under it), so it can never
  // collide with this router's `/:workspace/files/:key{.+}` catch-alls
  // below regardless of registration order — kept above them anyway to match
  // this file's established "static routes before catch-alls" convention.
  .all("/:workspace/file-browser", sessionFileBrowserGate(), async (c) => {
    const name = c.req.param("workspace") ?? "";
    const record = await loadWorkspaceRecord(c.env, name);
    if (!record) {
      throw new NotFoundError("workspace not found", { code: "workspace_not_found" });
    }
    const router = createFilesRouter({
      files: (await storage(c.env, record)).readonly(),
      operations: ["list"],
      maxListLimit: 100,
      // files-sdk resolves a signing secret even when signing operations are
      // disabled. This value is intentionally non-secret and cannot
      // authorize anything on this list-only, authenticated gateway.
      secret: `readonly-list:${name}`,
    });
    return router.handle(c.req.raw);
  })

  // These four key operations share their handler bodies with the legacy
  // bearer router. Keep every catch-all route after the static paths above:
  // Hono's `:key{.+}` matching otherwise risks swallowing a static suffix.
  .post(
    "/:workspace/files/sign",
    dualWorkspaceAuth(),
    rateLimited,
    scoped("files:write"),
    shared(signFileHandler),
  )
  .put(
    "/:workspace/files/:key{.+}",
    dualWorkspaceAuth(),
    rateLimited,
    scoped("files:write"),
    shared(putFileHandler),
  )
  .get(
    "/:workspace/files/:key{.+}",
    dualWorkspaceAuth(),
    pointRead,
    scoped("files:read"),
    shared(getFileHandler),
  )
  .patch(
    "/:workspace/files/:key{.+}",
    dualWorkspaceAuth(),
    rateLimited,
    scoped("files:write"),
    shared(patchFileHandler),
  )

  // Delete a file — path-keyed (the shape the bearer-token surface already
  // used at `DELETE /v1/:workspace/files/:key{.+}`; see the module docblock
  // for why the pre-existing `/me` query-param DELETE is aliased rather than
  // migrated in place).
  .delete("/:workspace/files/:key{.+}", dualWorkspaceAuth(), rateLimited, shared(deleteFileHandler))
  // This router is `.fetch()`-ed directly (not only mounted via `.route()`)
  // by the old-path aliases in `routes/me.ts`'s `forwardToWorkspaceFiles`, so
  // it needs its own error boundary — Hono's default unhandled-throw
  // response is a bare 500, which would erase every typed status code
  // (404/400/429/etc.) the handlers above throw.
  .onError((err, c) => respondError(c, err));
