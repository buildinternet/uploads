import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindApi } from "./bind-api";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { STAGED_MEDIA_RESOURCE } from "../src/staged-media-ui";
import { ROBOTS_TXT } from "../src/robots";
import { sha256Hex, type WorkspaceRecord } from "@uploads/api/workspace";
import { FakeR2Bucket } from "@uploads/storage/test/fake-r2";
import { resetOAuthJwksCacheForTests } from "../src/oauth";
import { GalleryFakeD1 } from "./gallery-fake-d1";
import { version as uploadsVersion } from "../../../packages/uploads/package.json";
import webServerCard from "../../../apps/web/public/.well-known/mcp/server-card.json";

const TOKEN = "up_test-ws_legacy-token-value";
const ALPHA_TOKEN = "up_alpha_gallery-test";
const BETA_TOKEN = "up_beta_gallery-test";

const OAUTH_ISSUER = "https://uploads.sh/api/auth";
const OAUTH_AUDIENCE = "https://agents.uploads.sh/mcp";
const OAUTH_KID = "test-key";

const workspace: WorkspaceRecord = {
  provider: "r2",
  bucket: "test-bucket",
  binding: "UPLOADS",
  publicBaseUrl: "https://storage.example.com",
};

beforeAll(() => {
  if (!(crypto.subtle as SubtleCrypto & { timingSafeEqual?: unknown }).timingSafeEqual) {
    Object.defineProperty(crypto.subtle, "timingSafeEqual", {
      value: (left: ArrayBufferView, right: ArrayBufferView) => {
        const a = new Uint8Array(left.buffer, left.byteOffset, left.byteLength);
        const b = new Uint8Array(right.buffer, right.byteOffset, right.byteLength);
        if (a.length !== b.length) return false;
        let difference = 0;
        for (let index = 0; index < a.length; index++) difference |= a[index] ^ b[index];
        return difference === 0;
      },
    });
  }
});

/**
 * OAuth JWT test fixtures (issue #224): one RS256 key pair for the whole
 * suite, its public half served as the fake AS JWKS. `resetOAuthJwksCacheForTests`
 * runs between tests so the module-level 5-min cache in src/oauth.ts never
 * leaks a stale (or wrong-suite) key set across tests. src/index.ts now threads
 * `jwksFetcher: jwksFetcherFor(env)`, which routes JWKS retrieval over the AUTH
 * service binding (#998 follow-up), so the fake `env.AUTH` serves the key set at
 * `/api/auth/jwks` (see `authStub`); the global `fetch` stub still serves the
 * same JWKS for any path that falls back to the HTTP fetcher (no AUTH binding).
 */
let oauthKeyPair: CryptoKeyPair;
let oauthJwks: { keys: JWK[] };

beforeAll(async () => {
  oauthKeyPair = await generateKeyPair("RS256");
  const publicJwk = await exportJWK(oauthKeyPair.publicKey);
  oauthJwks = { keys: [{ ...publicJwk, kid: OAUTH_KID, alg: "RS256", use: "sig" }] };
});

beforeEach(() => {
  resetOAuthJwksCacheForTests();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${OAUTH_ISSUER}/jwks`) {
        return new Response(JSON.stringify(oauthJwks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Keep the JWKS stub and add extra HTTPS routes for contentUrl puts. */
function stubFetchRoutes(routes: Record<string, Response | (() => Response)>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${OAUTH_ISSUER}/jwks`) {
        return new Response(JSON.stringify(oauthJwks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const hit = routes[url];
      if (hit) return typeof hit === "function" ? hit() : hit.clone();
      throw new Error(`unexpected fetch in test: ${url}`);
    }),
  );
}

/**
 * A fake `AUTH` service-binding `fetch` (issue #998 follow-up): src/oauth.ts's
 * `jwksFetcherFor` routes OAuth-token JWKS retrieval over the AUTH binding when
 * present, so the stub must serve the suite's JWKS at `/api/auth/jwks`. Every
 * other path (the uploader-attribution `/internal/...` lookup) delegates to
 * `rest`.
 */
function authStub(rest: () => Promise<Response>): { fetch: typeof fetch } {
  return {
    fetch: (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname === "/api/auth/jwks") {
        return new Response(JSON.stringify(oauthJwks), {
          headers: { "content-type": "application/json" },
        });
      }
      return rest();
    }) as typeof fetch,
  };
}

async function signOAuthToken(
  claims: Record<string, unknown>,
  opts: { issuer?: string; audience?: string; expiresIn?: string } = {},
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: OAUTH_KID })
    .setIssuedAt()
    .setIssuer(opts.issuer ?? OAUTH_ISSUER)
    .setAudience(opts.audience ?? OAUTH_AUDIENCE)
    .setExpirationTime(opts.expiresIn ?? "5m")
    .sign(oauthKeyPair.privateKey);
}

/**
 * Binds `env.API` to the real uploads-api worker over the same fake bindings,
 * so tools that write through the API (`src/api-client.ts`) run its routes
 * exactly as the service binding does in production.
 */
/**
 * Fake bindings following apps/api/test/routes-auth.test.ts: KV returns the
 * workspace record (only for the test-ws key), D1 returns a token row only
 * when configured AND the query is bound to test-ws (otherwise the legacy KV
 * token-hash path authenticates), R2 is an in-memory bucket. WRITE_LIMITER is
 * only bound when `rateLimitOk` is set, so most tests exercise the fail-open
 * path (mirrors apps/api/test/routes-files.test.ts).
 */
async function makeEnv(
  options: {
    d1?: { tokenHash: string; scopes: string };
    rateLimitOk?: boolean;
    record?: Partial<WorkspaceRecord>;
    webOrigin?: string;
    openaiAppsChallenge?: string;
  } = {},
): Promise<{
  env: Env;
  bucket: FakeR2Bucket;
  metadata: Map<string, Map<string, string>>;
  clientActivity: unknown[][];
}> {
  const record: WorkspaceRecord = {
    ...workspace,
    tokenHash: await sha256Hex(TOKEN),
    ...options.record,
  };
  const bucket = new FakeR2Bucket();
  // Keyed by `${workspace} ${objectKey}` -> ordered meta_key -> meta_value,
  // real enough to exercise putObject's file_metadata read/write/delete path
  // (see apps/api/test/routes-files.test.ts's makeFakeDB for the fuller version).
  const metadata = new Map<string, Map<string, string>>();
  const clientActivity: unknown[][] = [];
  const scopeKey = (ws: string, objectKey: string) => `${ws} ${objectKey}`;
  const env = {
    REGISTRY: {
      get: async (key: string) => (key === "ws:test-ws" ? record : null),
      put: async () => undefined,
    },
    DB: {
      // run() no-ops for workspace_usage metering; file_metadata reads/writes
      // are backed by the `metadata` map above.
      prepare: (sql: string) => {
        const normalized = sql.replace(/\s+/g, " ").trim();
        let values: unknown[] = [];
        return {
          bind(...next: unknown[]) {
            values = next;
            return this;
          },
          async first() {
            // `findActiveTokenByHash` binds (hash, now); the workspace
            // filtered lookups bind (workspace, hash, now).
            const [ws, hash] = (values.length === 2 ? ["test-ws", values[0]] : values) as string[];
            const token = options.d1;
            if (ws === "test-ws" && token && token.tokenHash === hash) {
              return {
                id: "token-id",
                workspace: "test-ws",
                token_hash: token.tokenHash,
                label: null,
                scopes: token.scopes,
                created_at: "2026-07-10T00:00:00.000Z",
                expires_at: null,
                revoked_at: null,
              };
            }
            return null;
          },
          async run() {
            if (normalized.startsWith("INSERT INTO client_activity")) {
              clientActivity.push(values);
            } else if (normalized.startsWith("INSERT INTO file_metadata")) {
              const [ws, objectKey, key, value] = values as [string, string, string, string];
              const map = metadata.get(scopeKey(ws, objectKey)) ?? new Map<string, string>();
              map.set(key, value);
              metadata.set(scopeKey(ws, objectKey), map);
            } else if (
              normalized.includes("meta_key NOT IN (") &&
              normalized.startsWith("DELETE")
            ) {
              // replaceFileMetadata keeps the bound safety-flag keys.
              const [ws, objectKey, ...keep] = values as string[];
              const map = metadata.get(scopeKey(ws, objectKey));
              if (map) {
                const sticky = new Set(keep);
                for (const key of map.keys()) {
                  if (!sticky.has(key)) map.delete(key);
                }
              }
            } else if (normalized.includes("meta_key = ?") && normalized.startsWith("DELETE")) {
              const [ws, objectKey, key] = values as [string, string, string];
              metadata.get(scopeKey(ws, objectKey))?.delete(key);
            } else if (normalized.includes("meta_key IN (") && normalized.startsWith("DELETE")) {
              // deleteServerFileMetadataKeys: drop only the named keys.
              const [ws, objectKey, ...keys] = values as string[];
              const map = metadata.get(scopeKey(ws, objectKey));
              for (const key of keys) map?.delete(key);
            } else if (normalized.startsWith("DELETE FROM file_metadata")) {
              const [ws, objectKey] = values as [string, string];
              metadata.delete(scopeKey(ws, objectKey));
            } else if (normalized.startsWith("INSERT INTO blob_hold")) {
              // Approve compare-and-sets the blob row. This fake has no
              // blob_hold table; a missing row is an insert, which wins.
              return { success: true, meta: { changes: 1 }, results: [] };
            }
            return { success: true, meta: { changes: 0 }, results: [] };
          },
          async all<T>() {
            if (normalized.startsWith("SELECT meta_key, meta_value FROM file_metadata")) {
              const [ws, objectKey] = values as [string, string];
              const map = metadata.get(scopeKey(ws, objectKey)) ?? new Map<string, string>();
              return {
                success: true,
                results: [...map.entries()].map(([meta_key, meta_value]) => ({
                  meta_key,
                  meta_value,
                })) as T[],
                meta: {},
              };
            }
            // findObjectsByMetadata: single equality or multi-filter (one
            // indexed leg plus EXISTS checks) — args are (workspace, key, value)×N, optional escaped
            // prefix, limit. Mirrors apps/api/test/helpers/fake-file-metadata-table.
            if (
              normalized.startsWith("SELECT object_key FROM file_metadata WHERE workspace") ||
              normalized.startsWith(
                "SELECT object_key FROM (SELECT object_key FROM file_metadata",
              ) ||
              normalized.startsWith("SELECT object_key FROM file_metadata d INDEXED BY")
            ) {
              const vals = values as unknown[];
              const filterCount = (
                normalized.match(/(?:\w+\.)?meta_key = \? AND (?:\w+\.)?meta_value = \?/g) ?? []
              ).length;
              const hasPrefix = normalized.includes("object_key LIKE ? || '%'");
              const filters: Array<{ workspace: string; key: string; value: string }> = [];
              for (let i = 0; i < filterCount; i++) {
                const base = i * 3;
                filters.push({
                  workspace: vals[base] as string,
                  key: vals[base + 1] as string,
                  value: vals[base + 2] as string,
                });
              }
              let idx = filterCount * 3;
              const prefix = hasPrefix
                ? String(vals[idx++]).replace(/\\([\\%_])/g, "$1")
                : undefined;
              const limit = vals[idx] as number;
              const ws = filters[0]?.workspace;

              const matches: string[] = [];
              if (ws && filters.every((f) => f.workspace === ws)) {
                const scopePrefix = `${ws} `;
                for (const [scoped, map] of metadata.entries()) {
                  if (!scoped.startsWith(scopePrefix)) continue;
                  const objectKey = scoped.slice(scopePrefix.length);
                  if (prefix !== undefined && !objectKey.startsWith(prefix)) continue;
                  if (filters.every((f) => map.get(f.key) === f.value)) matches.push(objectKey);
                }
              }
              matches.sort();
              return {
                success: true,
                results: matches.slice(0, limit).map((object_key) => ({ object_key })) as T[],
                meta: {},
              };
            }
            // findObjectsByMetadata's hydrate query: full metadata for a set of keys.
            if (
              normalized.startsWith("SELECT object_key, meta_key, meta_value FROM file_metadata")
            ) {
              const [ws, ...keys] = values as string[];
              const results: Array<{
                object_key: string;
                meta_key: string;
                meta_value: string;
              }> = [];
              for (const objectKey of keys) {
                const map = metadata.get(scopeKey(ws, objectKey));
                if (!map) continue;
                for (const [meta_key, meta_value] of map.entries()) {
                  results.push({ object_key: objectKey, meta_key, meta_value });
                }
              }
              return { success: true, results: results as T[], meta: {} };
            }
            // facetKeys (issue #528)
            if (
              normalized.startsWith(
                "SELECT meta_key, COUNT(*) AS count, COUNT(DISTINCT meta_value) AS distinct_values",
              )
            ) {
              const [ws, limit] = values as [string, number];
              const scopePrefix = `${ws} `;
              const byKey = new Map<string, { count: number; values: Set<string> }>();
              for (const [scoped, map] of metadata.entries()) {
                if (!scoped.startsWith(scopePrefix)) continue;
                for (const [meta_key, meta_value] of map.entries()) {
                  if (meta_key.startsWith("video.")) continue;
                  const entry = byKey.get(meta_key) ?? { count: 0, values: new Set<string>() };
                  entry.count += 1;
                  entry.values.add(meta_value);
                  byKey.set(meta_key, entry);
                }
              }
              const results = [...byKey.entries()]
                .map(([meta_key, entry]) => ({
                  meta_key,
                  count: entry.count,
                  distinct_values: entry.values.size,
                }))
                .sort((a, b) => b.count - a.count || a.meta_key.localeCompare(b.meta_key))
                .slice(0, limit);
              return { success: true, results: results as T[], meta: {} };
            }
            // facetValues (issue #528)
            if (normalized.startsWith("SELECT meta_value, COUNT(*) AS count FROM file_metadata")) {
              const [ws, key, limit] = values as [string, string, number];
              const scopePrefix = `${ws} `;
              const counts = new Map<string, number>();
              for (const [scoped, map] of metadata.entries()) {
                if (!scoped.startsWith(scopePrefix)) continue;
                const value = map.get(key);
                if (value === undefined) continue;
                counts.set(value, (counts.get(value) ?? 0) + 1);
              }
              const results = [...counts.entries()]
                .map(([meta_value, count]) => ({ meta_value, count }))
                .sort((a, b) => b.count - a.count || a.meta_value.localeCompare(b.meta_value))
                .slice(0, limit);
              return { success: true, results: results as T[], meta: {} };
            }
            if (normalized.includes("FROM blob_hold") && normalized.includes("content_sha256 IN")) {
              return { success: true, results: [] as T[], meta: {} };
            }
            if (normalized.includes("blob_hold") && normalized.includes("file_content_hash")) {
              const scopePrefix = "test-ws ";
              const results: { workspace: string; object_key: string }[] = [];
              for (const [scoped, map] of metadata) {
                if (!scoped.startsWith(scopePrefix) || map.get("ai.hold") === undefined) continue;
                results.push({
                  workspace: "test-ws",
                  object_key: scoped.slice(scopePrefix.length),
                });
              }
              const limit = Number(values[values.length - 1]);
              return { success: true, results: results.slice(0, limit) as T[], meta: {} };
            }
            if (normalized.includes("blob_hold")) {
              throw new Error("no such table: blob_hold");
            }
            return { success: true, results: [] as T[], meta: {} };
          },
        };
      },
      async batch(stmts: { run: () => Promise<unknown> }[]) {
        return Promise.all(stmts.map((s) => s.run()));
      },
    },
    UPLOADS: bucket,
    ...(options.webOrigin === undefined ? {} : { WEB_ORIGIN: options.webOrigin }),
    ...(options.rateLimitOk === undefined
      ? {}
      : {
          WRITE_LIMITER: {
            limit: async () => ({ success: options.rateLimitOk }),
          },
        }),
    // Uploader attribution (issue #345) defaults: empty login cache, no
    // linked GitHub account — mirrors apps/api/test/routes-files.test.ts's
    // makeEnv. Individual tests override `env.AUTH`/`env.GITHUB_CACHE`.
    GITHUB_CACHE: { get: async () => null, put: async () => undefined },
    AUTH: authStub(
      async () =>
        new Response(JSON.stringify({ githubAccountId: null }), {
          headers: { "content-type": "application/json" },
        }),
    ),
    ...(options.openaiAppsChallenge === undefined
      ? {}
      : { OPENAI_APPS_CHALLENGE: options.openaiAppsChallenge }),
  } as unknown as Env;
  bindApi(env);
  return { env, bucket, metadata, clientActivity };
}

async function makeGalleryEnv(): Promise<{ env: Env; bucket: FakeR2Bucket }> {
  const bucket = new FakeR2Bucket();
  await bucket.put("alpha/screenshots/one.png", PNG_BYTES);
  const records: Record<string, WorkspaceRecord> = {
    alpha: {
      provider: "r2",
      bucket: "shared",
      binding: "UPLOADS_DEFAULT",
      prefix: "alpha/",
      publicBaseUrl: "https://storage.example.com",
      tokenHash: await sha256Hex(ALPHA_TOKEN),
    },
    beta: {
      provider: "r2",
      bucket: "shared",
      binding: "UPLOADS_DEFAULT",
      prefix: "beta/",
      publicBaseUrl: "https://storage.example.com",
      tokenHash: await sha256Hex(BETA_TOKEN),
    },
  };
  const env = {
    DB: new GalleryFakeD1(),
    WEB_ORIGIN: "https://uploads.test",
    REGISTRY: { get: async (key: string) => records[key.slice(3)] ?? null },
    UPLOADS_DEFAULT: bucket,
    WRITE_LIMITER: { limit: async () => ({ success: true }) },
  } as unknown as Env;
  bindApi(env);
  return { env, bucket };
}

type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  items?: JsonSchema;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
};

type ListedTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  _meta?: { securitySchemes?: { type: string; scopes?: string[] }[] };
};

/** A JSON Schema type as a short label for the docs table (`string[]`, `"a" | "b"`). */
function schemaTypeLabel(schema: JsonSchema): string {
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  const types = Array.isArray(schema.type) ? schema.type : [schema.type ?? "object"];
  return types
    .map((type) => (type === "array" && schema.items ? `${schemaTypeLabel(schema.items)}[]` : type))
    .join(" | ");
}

/** Projects a tools/list entry onto what the /docs/mcp reference renders. */
function docsCatalogEntry(tool: ListedTool) {
  const required = new Set(tool.inputSchema.required ?? []);
  return {
    name: tool.name,
    title: tool.title ?? tool.name,
    description: tool.description ?? "",
    access: tool.annotations?.readOnlyHint
      ? "read"
      : tool.annotations?.destructiveHint
        ? "destructive"
        : "write",
    scopes: (tool._meta?.securitySchemes ?? []).flatMap((scheme) => scheme.scopes ?? []),
    params: Object.entries(tool.inputSchema.properties ?? {}).map(([name, schema]) => ({
      name,
      type: schemaTypeLabel(schema),
      required: required.has(name),
      description: schema.description ?? "",
    })),
    returns: Object.keys(tool.outputSchema?.properties ?? {}),
  };
}

async function rpc(
  env: Env,
  body: unknown,
  token = TOKEN,
  path = "/test-ws/mcp",
): Promise<Response> {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return app.request(
    path,
    {
      method: "POST",
      body: text,
      // The v2 SDK's Streamable HTTP transport enforces the spec's mandatory
      // POST Accept header (application/json + text/event-stream) even on
      // the legacy leg — real MCP clients already send this; the hand-rolled
      // core never checked it, so test fixtures need it added explicitly now.
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        // Real MCP clients send it; clientInfo is only read from a body that declares its size.
        "Content-Length": String(new TextEncoder().encode(text).byteLength),
      },
    },
    env,
  );
}

async function callTool(
  env: Env,
  name: string,
  args: Record<string, unknown>,
  token = TOKEN,
  path = "/test-ws/mcp",
) {
  const response = await rpc(
    env,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
    token,
    path,
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: {
      isError: boolean;
      structuredContent?: Record<string, unknown>;
      content: unknown[];
      _meta?: { "mcp/www_authenticate"?: string[] };
    };
  };
  return body.result;
}

// A sniffable payload: the 8-byte PNG signature plus 3 filler bytes — 11 bytes.
// putObject sniffs the stored content type from these bytes (guards.ts).
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PNG_B64 = btoa(String.fromCharCode(...PNG_BYTES));

// Same PNG signature (so it still sniffs as image/png) but distinct filler
// bytes, so a test can tell "still holds the first payload" apart from "got
// silently overwritten with the second payload".
const PNG_BYTES_2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
const PNG_B64_2 = btoa(String.fromCharCode(...PNG_BYTES_2));

describe("hosted gallery tenant isolation", () => {
  it("keeps gallery get and reference lookup tenant-scoped while returning alpha canonical URLs", async () => {
    const { env } = await makeGalleryEnv();
    const alphaPath = "/alpha/mcp";
    const betaPath = "/beta/mcp";

    const created = await callTool(
      env,
      "gallery_create",
      { title: "Alpha launch" },
      ALPHA_TOKEN,
      alphaPath,
    );
    expect(created.isError).toBe(false);
    const gallery = created.structuredContent as {
      id: string;
      url: string;
      version: number;
    };
    expect(gallery.url).toBe("https://uploads.test/g/" + gallery.id);

    const added = await callTool(
      env,
      "gallery_add",
      { galleryId: gallery.id, objectKey: "screenshots/one.png" },
      ALPHA_TOKEN,
      alphaPath,
    );
    expect(added.structuredContent).toMatchObject({
      objectKey: "screenshots/one.png",
      url: "https://storage.example.com/alpha/screenshots/one.png",
    });

    const linked = await callTool(
      env,
      "gallery_link",
      {
        galleryId: gallery.id,
        provider: "github",
        coordinate: "buildinternet/uploads#57",
      },
      ALPHA_TOKEN,
      alphaPath,
    );
    expect(linked.structuredContent).toMatchObject({
      canonicalUrl: "https://github.com/buildinternet/uploads/issues/57",
    });

    const alphaFound = await callTool(
      env,
      "gallery_find_by_reference",
      { provider: "github", coordinate: "buildinternet/uploads#57" },
      ALPHA_TOKEN,
      alphaPath,
    );
    expect(alphaFound.structuredContent).toMatchObject({
      galleries: [{ id: gallery.id, url: gallery.url, version: 3 }],
      nextCursor: null,
    });

    const betaGet = await callTool(
      env,
      "gallery_get",
      { galleryId: gallery.id },
      BETA_TOKEN,
      betaPath,
    );
    expect(betaGet).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "Gallery not found." }],
    });
    const betaFound = await callTool(
      env,
      "gallery_find_by_reference",
      { provider: "github", coordinate: "buildinternet/uploads#57" },
      BETA_TOKEN,
      betaPath,
    );
    expect(betaFound.structuredContent).toEqual({
      galleries: [],
      nextCursor: null,
    });
  });
});

describe("mcp worker", () => {
  it("disallows all crawlers on the MCP host", async () => {
    const { env } = await makeEnv();
    const response = await app.request(
      "https://agents.uploads.sh/robots.txt",
      { method: "GET" },
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/^text\/plain/);
    expect(response.headers.get("Cache-Control")).toContain("max-age=86400");
    const body = await response.text();
    expect(body).toBe(ROBOTS_TXT);
    expect(body).toContain("User-agent: *");
    expect(body).toContain("Disallow: /");
  });

  it("serves an unauthenticated MCP server card for discovery", async () => {
    const { env } = await makeEnv();
    const response = await app.request("/.well-known/mcp/server-card.json", { method: "GET" }, env);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      serverInfo: {
        name: string;
        version: string;
        title?: string;
        description?: string;
        icons?: { src: string; mimeType?: string; sizes?: string[] }[];
      };
      transport: { type: string; endpoint: string };
      authentication: { required: boolean };
    };
    expect(body.serverInfo.name).toBe("uploads-mcp");
    expect(body.serverInfo.version).toBe(uploadsVersion);
    expect(body.serverInfo.icons).toEqual([
      {
        src: "https://uploads.sh/apple-touch-icon.png",
        mimeType: "image/png",
        sizes: ["180x180"],
      },
    ]);
    expect(body.serverInfo.description).toBe(webServerCard.serverInfo.description);
    expect(body.serverInfo.title).toBe(webServerCard.serverInfo.title);
    expect(body.transport.type).toBe("streamable-http");
    expect(body.transport.endpoint).toBe("https://agents.uploads.sh/mcp");
    expect(body.authentication.required).toBe(true);
  });

  it("serves OAuth Protected Resource Metadata (RFC 9728) for the MCP endpoint", async () => {
    const { env } = await makeEnv();
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const response = await app.request(
        `https://agents.uploads.sh${path}`,
        { method: "GET" },
        env,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      const body = (await response.json()) as {
        resource: string;
        scopes_supported: string[];
        bearer_methods_supported: string[];
        resource_documentation: string;
        authorization_servers?: unknown;
      };
      expect(body.resource).toBe("https://agents.uploads.sh/mcp");
      expect(body.scopes_supported).toEqual(["files:read", "files:write", "files:delete"]);
      expect(body.bearer_methods_supported).toEqual(["header"]);
      expect(body.resource_documentation).toBe("https://uploads.sh/auth.md");
      // Only apps/mcp advertises an AS (issue #224) — it's the only resource
      // server that verifies uploads-auth OAuth JWTs. Defaults to the prod
      // issuer when AUTH_ORIGIN isn't set on the test env.
      expect(body.authorization_servers).toEqual(["https://uploads.sh/api/auth"]);
    }
  });

  it("404s authorization-server and OIDC metadata probes instead of challenging", async () => {
    const { env } = await makeEnv();
    for (const path of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server/mcp",
      "/.well-known/openid-configuration",
      "/.well-known/openid-configuration/mcp",
      "/mcp/.well-known/oauth-authorization-server",
      "/mcp/.well-known/openid-configuration",
    ]) {
      const response = await app.request(
        `https://agents.uploads.sh${path}`,
        { method: "GET" },
        env,
      );
      expect(response.status, path).toBe(404);
      expect(response.headers.get("WWW-Authenticate"), path).toBeNull();
    }
  });

  it("still challenges an unauthenticated POST /mcp with 401", async () => {
    const { env } = await makeEnv();
    const response = await app.request(
      "https://agents.uploads.sh/mcp",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      },
      env,
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(
      'resource_metadata="https://agents.uploads.sh/.well-known/oauth-protected-resource"',
    );
  });

  it("404s the OpenAI apps challenge when no token is configured", async () => {
    const { env } = await makeEnv();
    const response = await app.request(
      "https://agents.uploads.sh/.well-known/openai-apps-challenge",
      { method: "GET" },
      env,
    );
    expect(response.status).toBe(404);
  });

  it("serves the OpenAI apps challenge as raw text, not JSON", async () => {
    const { env } = await makeEnv({ openaiAppsChallenge: " openai-challenge-token \n" });
    const response = await app.request(
      "https://agents.uploads.sh/.well-known/openai-apps-challenge",
      { method: "GET" },
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/^text\/plain/);
    expect(await response.text()).toBe("openai-challenge-token");
  });

  it("rejects a wrong token with a uniform 401 before any MCP handling", async () => {
    const { env } = await makeEnv();
    const response = await rpc(env, { jsonrpc: "2.0", id: 1, method: "initialize" }, "wrong");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: {
        code: "unauthorized",
        type: "unauthorized",
        message: "Authentication required.",
      },
    });
  });

  it("answers the initialize handshake", async () => {
    const { env } = await makeEnv();
    // The v2 SDK validates `initialize` params against the spec's schema,
    // which requires `capabilities`/`clientInfo` (the hand-rolled core never
    // checked this) — a real client always sends both, so the fixture needs
    // them too now.
    const response = await rpc(env, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    const body = (await response.json()) as {
      result: {
        protocolVersion: string;
        serverInfo: {
          name: string;
          title?: string;
          websiteUrl?: string;
          icons?: { src: string }[];
        };
      };
    };
    expect(body.result.protocolVersion).toBe("2025-06-18");
    expect(body.result.serverInfo.name).toBe("uploads-mcp");
    expect(body.result.serverInfo.title).toBe("uploads.sh");
    expect(body.result.serverInfo.websiteUrl).toBe("https://uploads.sh");
    expect(body.result.serverInfo.icons?.[0]?.src).toBe("https://uploads.sh/apple-touch-icon.png");
  });

  it("records the MCP host's clientInfo against the credential", async () => {
    const { env, clientActivity } = await makeEnv();
    await rpc(env, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "claude-code", version: "2.1.0" },
      },
    });
    expect(clientActivity).toHaveLength(1);
    const [ws, principal, surface, , , name, version] = clientActivity[0]!;
    expect({ ws, surface, name, version }).toEqual({
      ws: "test-ws",
      surface: "mcp-remote",
      name: "claude-code",
      version: "2.1.0",
    });
    expect(principal).toMatch(/^legacy:[0-9a-f]{8}$/);
  });

  it("skips clientInfo on a body that declares no length", async () => {
    const { env, clientActivity } = await makeEnv();
    const response = await app.request(
      "/test-ws/mcp",
      {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "claude-code", version: "2.1.0" },
          },
        }),
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
      },
      env,
    );
    expect(response.status).toBe(200);
    expect(clientActivity).toHaveLength(0);
  });

  /**
   * The /docs/mcp tool reference renders from this catalog, so the page can't
   * drift from what tools/list actually serves. A schema or description change
   * fails here; run `pnpm --filter @uploads/mcp test -u` and commit the JSON.
   */
  it("describes the hosted auth boundary and the effects of review-sensitive tools", async () => {
    const { env } = await makeEnv();
    const response = await rpc(env, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const body = (await response.json()) as { result: { tools: ListedTool[] } };
    const tools = new Map(body.result.tools.map((tool) => [tool.name, tool]));
    for (const tool of tools.values()) {
      expect(tool._meta?.securitySchemes, tool.name).toContainEqual(
        expect.objectContaining({ type: "oauth2" }),
      );
    }
    for (const name of ["put", "sign_upload_url", "approve", "feedback"]) {
      expect(tools.get(name)?.annotations, name).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      });
    }
    for (const name of ["gallery_link", "unstage"]) {
      expect(tools.get(name)?.annotations, name).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      });
    }
  });

  it("keeps the docs tool catalog in sync with tools/list", async () => {
    const { env } = await makeEnv();
    const response = await rpc(env, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const body = (await response.json()) as { result: { tools: ListedTool[] } };
    const catalog = body.result.tools.map(docsCatalogEntry);
    await expect(`${JSON.stringify(catalog, null, 2)}\n`).toMatchFileSnapshot(
      "../../web/src/data/mcp-tools.json",
    );
  });

  it("uploads base64 content and returns url + markdown", async () => {
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/shot.png",
    });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      workspace: "test-ws",
      key: "shots/shot.png",
      url: "https://storage.example.com/shots/shot.png",
      size: 11,
      contentType: "image/png",
      markdown: "![shot.png](https://storage.example.com/shots/shot.png)",
    });
    expect(bucket.store.has("shots/shot.png")).toBe(true);
    expect(bucket.store.get("shots/shot.png")?.data).toEqual(PNG_BYTES);
    expect(bucket.store.get("shots/shot.png")?.contentType).toBe("image/png");
  });

  it("uploads from a public HTTPS contentUrl and returns url + markdown", async () => {
    stubFetchRoutes({
      "https://cdn.example/shot.png": new Response(PNG_BYTES, { status: 200 }),
    });
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      contentUrl: "https://cdn.example/shot.png",
      filename: "shot.png",
      key: "shots/from-url.png",
    });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      workspace: "test-ws",
      key: "shots/from-url.png",
      url: "https://storage.example.com/shots/from-url.png",
      size: 11,
      contentType: "image/png",
      markdown: "![shot.png](https://storage.example.com/shots/from-url.png)",
    });
    expect(bucket.store.get("shots/from-url.png")?.data).toEqual(PNG_BYTES);
  });

  it("derives filename from contentUrl when filename is omitted", async () => {
    stubFetchRoutes({
      "https://cdn.example/shot.png": new Response(PNG_BYTES, { status: 200 }),
    });
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      contentUrl: "https://cdn.example/shot.png",
      key: "shots/derived.png",
    });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      key: "shots/derived.png",
      markdown: "![shot.png](https://storage.example.com/shots/derived.png)",
    });
    expect(bucket.store.get("shots/derived.png")?.data).toEqual(PNG_BYTES);
  });

  it("requires filename when contentUrl has no path leaf", async () => {
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      contentUrl: "https://cdn.example/",
    });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/no filename/);
    expect(bucket.store.size).toBe(0);
  });

  it("rejects contentUrl together with contentBase64", async () => {
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      contentUrl: "https://cdn.example/shot.png",
      contentBase64: PNG_B64,
      filename: "shot.png",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: "exactly one of contentBase64 or contentUrl is required (USAGE)",
      },
    ]);
    expect(bucket.store.size).toBe(0);
  });

  it("rejects a private contentUrl without fetching it", async () => {
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      contentUrl: "https://127.0.0.1/shot.png",
      filename: "shot.png",
    });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/private or internal/);
    expect(bucket.store.size).toBe(0);
    expect(vi.mocked(fetch).mock.calls.map(([input]) => String(input))).not.toContain(
      "https://127.0.0.1/shot.png",
    );
  });

  it("rejects a contentUrl that the origin returns 404 for", async () => {
    stubFetchRoutes({
      "https://cdn.example/missing.png": new Response("nope", { status: 404 }),
    });
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      contentUrl: "https://cdn.example/missing.png",
      filename: "shot.png",
    });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/HTTP 404/);
    expect(bucket.store.size).toBe(0);
  });

  it("multi-file put accepts a mix of contentBase64 and contentUrl", async () => {
    stubFetchRoutes({
      "https://cdn.example/two.png": new Response(PNG_BYTES_2, { status: 200 }),
    });
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      files: [
        { filename: "one.png", contentBase64: PNG_B64 },
        { filename: "two.png", contentUrl: "https://cdn.example/two.png" },
      ],
    });
    expect(result.isError).toBe(false);
    const body = result.structuredContent as {
      uploads: Array<{ file: string }>;
      failures: unknown[];
    };
    expect(body.failures).toEqual([]);
    expect(body.uploads.map((u) => u.file)).toEqual(["one.png", "two.png"]);
    expect(bucket.store.size).toBe(2);
  });

  it("multi-file put derives filename from contentUrl when omitted", async () => {
    stubFetchRoutes({
      "https://cdn.example/two.png": new Response(PNG_BYTES_2, { status: 200 }),
    });
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      files: [
        { filename: "one.png", contentBase64: PNG_B64 },
        { contentUrl: "https://cdn.example/two.png" },
      ],
    });
    expect(result.isError).toBe(false);
    const body = result.structuredContent as {
      uploads: Array<{ file: string }>;
      failures: unknown[];
    };
    expect(body.failures).toEqual([]);
    expect(body.uploads.map((u) => u.file)).toEqual(["one.png", "two.png"]);
    expect(bucket.store.size).toBe(2);
  });

  it("refuses to overwrite an existing strict (non-gh/) key without replace (issue #174)", async () => {
    const { env, bucket } = await makeEnv();
    const first = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/shot.png",
    });
    expect(first.isError).toBe(false);

    // Deliberately a different payload from the first put — if the refusal
    // were a no-op that let the write through anyway, asserting on identical
    // bytes wouldn't catch it. This way a silent overwrite is detectable.
    const second = await callTool(env, "put", {
      contentBase64: PNG_B64_2,
      filename: "shot.png",
      key: "shots/shot.png",
    });
    expect(second.isError).toBe(true);
    expect(second.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("shots/shot.png"),
      },
    ]);
    // The bucket still holds the FIRST payload's bytes, not the second's.
    expect(bucket.store.get("shots/shot.png")?.data).toEqual(PNG_BYTES);
    expect(bucket.store.get("shots/shot.png")?.data).not.toEqual(PNG_BYTES_2);
  });

  it("allows overwriting a strict key when replace: true is passed", async () => {
    const { env } = await makeEnv();
    const first = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/shot.png",
    });
    expect(first.isError).toBe(false);
    expect(first.structuredContent).toMatchObject({ replaced: false });

    const second = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/shot.png",
      replace: true,
    });
    expect(second.isError).toBe(false);
    expect(second.structuredContent).toMatchObject({ replaced: true });
  });

  it("always overwrites a gh/-prefixed key without replace (attach/pr/issue hot-swap)", async () => {
    const { env } = await makeEnv();
    const first = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "gh/acme/widgets/pull/1/shot.png",
    });
    expect(first.isError).toBe(false);
    expect(first.structuredContent).toMatchObject({ replaced: false });

    const second = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "gh/acme/widgets/pull/1/shot.png",
    });
    expect(second.isError).toBe(false);
    expect(second.structuredContent).toMatchObject({ replaced: true });
  });

  it("writes custom metadata alongside the upload", async () => {
    const { env, metadata } = await makeEnv();
    const result = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/tagged.png",
      metadata: { app: "myapp", page: "settings" },
    });
    expect(result.isError).toBe(false);
    expect(Object.fromEntries(metadata.get("test-ws shots/tagged.png") ?? [])).toEqual({
      app: "myapp",
      page: "settings",
    });
  });

  it("stamps the canonical state/app params alongside the upload", async () => {
    const { env, metadata } = await makeEnv();
    const result = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/canonical.png",
      metadata: { path: "/settings" },
      state: "after",
      app: "web",
    });
    expect(result.isError).toBe(false);
    expect(Object.fromEntries(metadata.get("test-ws shots/canonical.png") ?? [])).toEqual({
      path: "/settings",
      state: "after",
      app: "web",
    });
  });

  it("rejects a state outside the canonical enum with a JSON Schema validation error", async () => {
    const { env } = await makeEnv();
    const result = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/bad-state.png",
      state: "post",
    });
    expect(result.isError).toBe(true);
    // Pre-SDK, this reached the handler and args.ts's stateProp() produced a
    // "did you mean" typo suggestion. The v2 SDK now validates tool arguments
    // against the JSON Schema (which encodes the same enum) before the
    // handler ever runs, so an out-of-enum value is now rejected at that
    // layer instead — the design doc calls this redundancy deliberate. The
    // friendlier suggestion only fires today for args the JSON Schema itself
    // doesn't constrain.
    expect(JSON.stringify(result)).toContain("does not match any of");
  });

  it("leaves existing metadata untouched when the metadata argument is omitted", async () => {
    const { env, metadata } = await makeEnv();
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/tagged.png",
      metadata: { app: "myapp" },
    });
    const result = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/tagged.png",
      // Strict-key overwrite gate (issue #174): opt in — this test is about
      // metadata preservation on overwrite, not the refusal itself.
      replace: true,
    });
    expect(result.isError).toBe(false);
    expect(Object.fromEntries(metadata.get("test-ws shots/tagged.png") ?? [])).toEqual({
      app: "myapp",
    });
  });

  it("rejects invalid metadata as a tool error before uploading", async () => {
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/bad.png",
      metadata: { "Bad-Key": "x" },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "invalid metadata key: Bad-Key (USAGE)" },
    ]);
    expect(bucket.store.size).toBe(0);
  });

  it("uploads multiple files in one call with per-item results", async () => {
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      files: [
        { filename: "one.png", contentBase64: PNG_B64 },
        { filename: "two.png", contentBase64: PNG_B64, alt: "second shot" },
      ],
      prefix: "shots",
      repo: "acme/app",
      ref: "42",
    });
    expect(result.isError).toBe(false);
    const body = result.structuredContent as {
      workspace: string;
      uploads: Array<{
        file: string;
        key: string;
        url: string;
        markdown: string;
      }>;
      failures: unknown[];
    };
    expect(body.workspace).toBe("test-ws");
    expect(body.failures).toEqual([]);
    expect(body.uploads).toHaveLength(2);
    expect(body.uploads[0].file).toBe("one.png");
    expect(body.uploads[0].key).toMatch(/^shots\/acme-app\/42\/one-/);
    expect(body.uploads[0].markdown).toContain("![one.png](");
    expect(body.uploads[1].markdown).toContain("![second shot](");
    expect(bucket.store.size).toBe(2);
  });

  it("uploads an SVG batch when the active-content gate allows it (issue #929)", async () => {
    // uploads-api evaluates the gate on each file's PUT.
    const { env: base, bucket } = await makeEnv();
    const hostReads: string[] = [];
    const registry = base.REGISTRY;
    const env = {
      ...base,
      REGISTRY: {
        ...registry,
        // Every hosted host, plus this fixture's own — the shared-lane gate
        // requires a fresh `ok` record for all of them (issue #929
        // adversarial review H-1), not just the workspace's public host.
        get: async (key: string, type?: unknown) => {
          if (!key.startsWith("host-active-content:")) {
            return (registry.get as (k: string, t?: unknown) => Promise<unknown>)(key, type);
          }
          hostReads.push(key);
          return { ok: true, verifiedAt: new Date().toISOString() };
        },
      },
    } as unknown as Env;
    bindApi(env);
    const svg = btoa('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');
    const result = await callTool(env, "put", {
      files: [
        { filename: "one.svg", contentBase64: svg },
        { filename: "two.svg", contentBase64: svg },
        { filename: "three.svg", contentBase64: svg },
      ],
      prefix: "diagrams",
    });
    expect(result.isError).toBe(false);
    const body = result.structuredContent as {
      uploads: Array<{ file: string; contentType: string }>;
      failures: unknown[];
    };
    expect(body.failures).toEqual([]);
    expect(body.uploads.map((u) => u.contentType)).toEqual([
      "image/svg+xml",
      "image/svg+xml",
      "image/svg+xml",
    ]);
    expect(bucket.store.size).toBe(3);
    expect(hostReads.length).toBeGreaterThan(0);
  });

  it("multi-file put returns partial failures without aborting the batch", async () => {
    const { env, bucket } = await makeEnv();
    // Unrecognized extension + non-sniffable bytes: no declared type resolves
    // (unlike .txt, which the default allowlist now accepts — see guards.ts).
    const junkB64 = btoa("not a known type");
    const result = await callTool(env, "put", {
      files: [
        { filename: "good.png", contentBase64: PNG_B64 },
        { filename: "bad.bin", contentBase64: junkB64 },
      ],
    });
    expect(result.isError).toBe(false);
    const body = result.structuredContent as {
      uploads: Array<{ file: string }>;
      failures: Array<{ file: string; error: { message: string } }>;
    };
    expect(body.uploads).toHaveLength(1);
    expect(body.uploads[0].file).toBe("good.png");
    expect(body.failures).toHaveLength(1);
    expect(body.failures[0].file).toBe("bad.bin");
    expect(body.failures[0].error.message).toBeTruthy();
    expect(bucket.store.size).toBe(1);
  });

  it("multi-file total failure is isError with structured failures", async () => {
    const { env, bucket } = await makeEnv();
    const junkB64 = btoa("not a known type");
    const result = await callTool(env, "put", {
      files: [
        { filename: "a.bin", contentBase64: junkB64 },
        { filename: "b.bin", contentBase64: junkB64 },
      ],
    });
    expect(result.isError).toBe(true);
    const body = result.structuredContent as {
      uploads: unknown[];
      failures: Array<{ file: string }>;
    };
    expect(body.uploads).toEqual([]);
    expect(body.failures.map((f) => f.file)).toEqual(["a.bin", "b.bin"]);
    expect(bucket.store.size).toBe(0);
  });

  it("multi-file put rejects duplicate generated keys before any write", async () => {
    const { env, bucket } = await makeEnv();
    // Same filename + same content → same sanitized-name/content-hash key.
    const result = await callTool(env, "put", {
      files: [
        { filename: "shot.png", contentBase64: PNG_B64 },
        { filename: "shot.png", contentBase64: PNG_B64 },
      ],
    });
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toMatch(
      /^files\[1\] \(shot\.png\) resolves to the same key as files\[0\] \(shot\.png\): /,
    );
    expect(bucket.store.size).toBe(0);
  });

  it("multi-file put pre-decode gate uses the video cap ceiling; per-item limits still apply", async () => {
    // Image cap below the 11-byte PNG, video cap above it: the batch must
    // decode (ceiling gate), then fail the PNG per item — not whole-batch.
    const { env, bucket } = await makeEnv({
      record: { maxUploadBytes: 8, maxVideoUploadBytes: 4096 },
    });
    const result = await callTool(env, "put", {
      files: [{ filename: "big.png", contentBase64: PNG_B64 }],
    });
    expect(result.isError).toBe(true);
    const body = result.structuredContent as {
      uploads: unknown[];
      failures: Array<{ file: string; error: { status?: number } }>;
    };
    expect(body.uploads).toEqual([]);
    expect(body.failures).toHaveLength(1);
    expect(body.failures[0].file).toBe("big.png");
    expect(body.failures[0].error.status).toBe(413);
    expect(bucket.store.size).toBe(0);
  });

  it("multi-file put rejects invalid combinations and shapes before writing", async () => {
    const { env, bucket } = await makeEnv();
    const combinedUrl = await callTool(env, "put", {
      files: [{ filename: "one.png", contentBase64: PNG_B64 }],
      contentUrl: "https://cdn.example/shot.png",
    });
    expect(combinedUrl.isError).toBe(true);
    expect(combinedUrl.content).toEqual([
      {
        type: "text",
        text: "contentBase64/contentUrl/filename cannot be combined with files (USAGE)",
      },
    ]);

    const bothSources = await callTool(env, "put", {
      files: [
        {
          filename: "one.png",
          contentBase64: PNG_B64,
          contentUrl: "https://cdn.example/shot.png",
        },
      ],
    });
    expect(bothSources.isError).toBe(true);
    expect(bothSources.content).toEqual([
      {
        type: "text",
        text: "files[0] needs exactly one of contentBase64 or contentUrl (USAGE)",
      },
    ]);

    const combined = await callTool(env, "put", {
      files: [{ filename: "one.png", contentBase64: PNG_B64 }],
      contentBase64: PNG_B64,
      filename: "extra.png",
    });
    expect(combined.isError).toBe(true);
    expect(combined.content).toEqual([
      {
        type: "text",
        text: "contentBase64/contentUrl/filename cannot be combined with files (USAGE)",
      },
    ]);

    const withKey = await callTool(env, "put", {
      files: [{ filename: "one.png", contentBase64: PNG_B64 }],
      key: "shots/one.png",
    });
    expect(withKey.isError).toBe(true);
    expect(withKey.content).toEqual([
      { type: "text", text: "key cannot be combined with files (USAGE)" },
    ]);

    const overCap = await callTool(env, "put", {
      files: Array.from({ length: 21 }, (_, i) => ({
        filename: `f${i}.png`,
        contentBase64: PNG_B64,
      })),
    });
    expect(overCap.isError).toBe(true);
    expect(overCap.content).toEqual([
      {
        type: "text",
        text: "files supports at most 20 items per call (USAGE)",
      },
    ]);

    // One bad base64 item fails the whole batch before any write.
    const badBase64 = await callTool(env, "put", {
      files: [
        { filename: "one.png", contentBase64: PNG_B64 },
        { filename: "two.png", contentBase64: "%%%" },
      ],
    });
    expect(badBase64.isError).toBe(true);
    expect(badBase64.content).toEqual([
      {
        type: "text",
        text: "files[1] (two.png): contentBase64 must be valid base64 (USAGE)",
      },
    ]);
    expect(bucket.store.size).toBe(0);
  });

  it("get_metadata returns stored pairs, empty map, or not-found", async () => {
    const { env } = await makeEnv();
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/tagged.png",
      metadata: { app: "myapp", page: "/checkout" },
    });
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/plain.png",
    });

    const tagged = await callTool(env, "get_metadata", {
      key: "shots/tagged.png",
    });
    expect(tagged.isError).toBe(false);
    expect(tagged.structuredContent).toEqual({
      metadata: { app: "myapp", page: "/checkout" },
    });

    const plain = await callTool(env, "get_metadata", {
      key: "shots/plain.png",
    });
    expect(plain.isError).toBe(false);
    expect(plain.structuredContent).toEqual({ metadata: {} });

    const missing = await callTool(env, "get_metadata", {
      key: "shots/missing.png",
    });
    expect(missing.isError).toBe(true);
  });

  it("list_held, get_metadata, and approve cover a held file", async () => {
    const { env, bucket, metadata } = await makeEnv();
    const key = "gh/acme/web/pull/12/env.png";
    // Bytes stay in the bucket (no held bucket in this fake) and carry the
    // hash the release records. The other key is rows only, off this PR.
    await bucket.put(key, new Uint8Array([1]), {
      customMetadata: { "content-sha256": "ab".repeat(32) },
    });
    metadata.set(
      `test-ws ${key}`,
      new Map([
        ["ai.hold", "pending"],
        ["ai.secret", "api_key"],
        ["ai.hold.area", "0.1,0.2,0.3,0.4"],
      ]),
    );
    metadata.set(`test-ws other/held.png`, new Map([["ai.hold", "pending"]]));

    const listed = await callTool(env, "list_held", { pr: 12, repo: "acme/web" });
    expect(listed.isError).toBe(false);
    expect(listed.structuredContent).toMatchObject({
      items: [{ key, reason: "secret: api_key" }],
    });

    const meta = await callTool(env, "get_metadata", { key });
    expect(meta.isError).toBe(false);
    expect(meta.structuredContent).toMatchObject({ metadata: { "ai.hold": "pending" } });

    const approved = await callTool(env, "approve", { keys: [key] });
    expect(approved.isError).toBe(false);
    expect(approved.structuredContent).toEqual({ files: [{ key, action: "approved" }] });
    expect(metadata.get(`test-ws ${key}`)?.get("ai.hold")).toBe("pending");

    const neither = await callTool(env, "approve", {});
    expect(neither.isError).toBe(true);
  });

  it("approve reports each file when a later one is rate limited", async () => {
    const { env, bucket, metadata } = await makeEnv();
    const keys = ["gh/acme/web/pull/12/a.png", "gh/acme/web/pull/12/b.png"];
    for (const key of keys) {
      await bucket.put(key, new Uint8Array([1]), {
        customMetadata: { "content-sha256": "ab".repeat(32) },
      });
      metadata.set(`test-ws ${key}`, new Map([["ai.hold", "pending"]]));
    }
    const realApi = (env as unknown as { API: Fetcher }).API;
    let approvals = 0;
    (env as unknown as { API: Fetcher }).API = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname.endsWith("/files/approve") && ++approvals === 2) {
          return Response.json(
            {
              error: { code: "rate_limited", type: "rate_limited", message: "Too many requests." },
            },
            { status: 429 },
          );
        }
        return realApi.fetch(request);
      },
    } as unknown as Fetcher;

    const result = await callTool(env, "approve", { keys });
    expect(result.isError, JSON.stringify(result.content)).toBe(false);
    expect(result.structuredContent).toMatchObject({
      files: [
        { key: keys[0], action: "approved" },
        { key: keys[1], action: "failed", error: { code: "rate_limited" } },
      ],
    });
  });

  it.each([
    "ui://uploads/staged-media-v1.html",
    "ui://uploads/media-v2.html",
    "ui://uploads/media-v3.html",
    STAGED_MEDIA_RESOURCE,
    `ui://uploads/media/c1/${"0".repeat(64)}.html`,
  ])("gates the App opener and resource through authenticated read scope: %s", async (uri) => {
    for (const canRead of [false, true]) {
      const token = `up_test-ws_tray-${canRead}`;
      const { env } = await makeEnv({
        d1: {
          tokenHash: await sha256Hex(token),
          scopes: JSON.stringify([canRead ? "files:read" : "files:write"]),
        },
      });
      const listed = (await (
        await rpc(env, { jsonrpc: "2.0", id: 1, method: "tools/list" }, token)
      ).json()) as { result: { tools: Array<{ name: string }> } };
      expect(listed.result.tools.some((tool) => tool.name === "open_staged_media")).toBe(canRead);
      const resource = (await (
        await rpc(env, { jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri } }, token)
      ).json()) as { result?: { contents: Array<{ uri: string }> }; error?: unknown };
      const anonymous = await rpc(
        env,
        { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri } },
        "",
      );
      expect(anonymous.status).toBe(401);
      if (canRead) expect(resource.result?.contents[0].uri).toBe(uri);
      else {
        expect(resource.error).toBeDefined();
        expect(resource.result).toBeUndefined();
      }
    }
  });

  it("get_metadata enforces files:read scope", async () => {
    const token = "up_test-ws_write-only-token";
    const { env } = await makeEnv({
      d1: {
        tokenHash: await sha256Hex(token),
        scopes: JSON.stringify(["files:write"]),
      },
    });
    const result = await callTool(
      env,
      "get_metadata",
      { key: "shots/x.png" },
      token,
      "https://agents.uploads.sh/test-ws/mcp",
    );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: "This token needs the files:read scope. Ask a workspace admin, or mint a token with files:read at https://uploads.sh/account/developers.",
      },
    ]);
    expect(result._meta?.["mcp/www_authenticate"]).toEqual([
      'Bearer resource_metadata="https://agents.uploads.sh/.well-known/oauth-protected-resource", error="insufficient_scope", error_description="This tool requires the files:read scope"',
    ]);
  });

  it("set_metadata merges set + delete and returns the resulting map", async () => {
    const { env, metadata } = await makeEnv();
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/tagged.png",
      metadata: { app: "myapp", page: "/checkout" },
    });

    const result = await callTool(env, "set_metadata", {
      key: "shots/tagged.png",
      set: { page: "/cart" },
      delete: ["app"],
    });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({ metadata: { page: "/cart" } });
    expect(Object.fromEntries(metadata.get("test-ws shots/tagged.png") ?? [])).toEqual({
      page: "/cart",
    });
  });

  it("set_metadata requires at least one of set/delete", async () => {
    const { env } = await makeEnv();
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/tagged.png",
    });
    const result = await callTool(env, "set_metadata", {
      key: "shots/tagged.png",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "set_metadata requires set and/or delete (USAGE)" },
    ]);
  });

  it("set_metadata 404s for an object that doesn't exist", async () => {
    const { env } = await makeEnv();
    const result = await callTool(env, "set_metadata", {
      key: "shots/missing.png",
      set: { app: "x" },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "Object not found." }]);
  });

  it("set_metadata rejects setting or deleting a safety flag and leaves the stored flag", async () => {
    const { env, metadata } = await makeEnv();
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/tagged.png",
    });
    const stored = metadata.get("test-ws shots/tagged.png") ?? new Map<string, string>();
    stored.set("ai.secret", "api_key");
    stored.set("ai.secret.confidence", "high");
    metadata.set("test-ws shots/tagged.png", stored);

    const setResult = await callTool(env, "set_metadata", {
      key: "shots/tagged.png",
      set: { "ai.secret": "none" },
    });
    expect(setResult.isError).toBe(true);
    expect(setResult.content).toEqual([{ type: "text", text: "reserved metadata key: ai.secret" }]);

    const deleteResult = await callTool(env, "set_metadata", {
      key: "shots/tagged.png",
      delete: ["ai.secret"],
    });
    expect(deleteResult.isError).toBe(true);
    expect(deleteResult.content).toEqual([
      { type: "text", text: "reserved metadata key: ai.secret" },
    ]);
    expect(Object.fromEntries(metadata.get("test-ws shots/tagged.png") ?? [])).toMatchObject({
      "ai.secret": "api_key",
      "ai.secret.confidence": "high",
    });
  });

  it("set_metadata rejects a reserved key as a tool error", async () => {
    const { env } = await makeEnv();
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/tagged.png",
    });
    const result = await callTool(env, "set_metadata", {
      key: "shots/tagged.png",
      set: { "content-sha256": "0".repeat(64) },
    });
    expect(result.isError).toBe(true);
  });

  it("set_metadata enforces files:write scope", async () => {
    const token = "up_test-ws_read-only-token";
    const { env } = await makeEnv({
      d1: {
        tokenHash: await sha256Hex(token),
        scopes: JSON.stringify(["files:read"]),
      },
    });
    const result = await callTool(
      env,
      "set_metadata",
      { key: "shots/x.png", set: { app: "x" } },
      token,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: "This token needs the files:write scope. Ask a workspace admin, or mint a token with files:write at https://uploads.sh/account/developers.",
      },
    ]);
  });

  it("find_files finds objects matching ALL ANDed filters, with public URLs", async () => {
    const { env } = await makeEnv();
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/one.png",
      metadata: { app: "myapp", page: "/checkout" },
    });
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/two.png",
      metadata: { app: "myapp", page: "/cart" },
    });

    const result = await callTool(env, "find_files", {
      filters: { app: "myapp", page: "/checkout" },
    });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      items: [
        {
          key: "shots/one.png",
          url: "https://storage.example.com/shots/one.png",
          metadata: { app: "myapp", page: "/checkout" },
        },
      ],
      cursor: null,
    });
  });

  it("find_files requires filters and/or name", async () => {
    const { env } = await makeEnv();
    const result = await callTool(env, "find_files", { filters: {} });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/filters and\/or name/);
  });

  it("find_files matches filenames by substring with name", async () => {
    const { env } = await makeEnv();
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "Hero-Shot.png",
      key: "shots/Hero-Shot.png",
    });
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "footer.png",
      key: "shots/footer.png",
    });

    const result = await callTool(env, "find_files", { name: "hero" });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      items: [{ key: "shots/Hero-Shot.png" }],
      truncated: false,
    });
  });

  it("list_metadata_keys returns workspace keys and per-key values", async () => {
    const { env } = await makeEnv();
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "a.png",
      key: "shots/a.png",
      metadata: { app: "web" },
    });
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "b.png",
      key: "shots/b.png",
      metadata: { app: "web" },
    });
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "c.png",
      key: "shots/c.png",
      metadata: { app: "api" },
    });

    const keys = await callTool(env, "list_metadata_keys", {});
    expect(keys.isError).toBe(false);
    expect(keys.structuredContent).toEqual({
      keys: [{ key: "app", count: 3, distinctValues: 2 }],
      truncated: false,
    });

    const values = await callTool(env, "list_metadata_keys", { key: "app" });
    expect(values.isError).toBe(false);
    expect(values.structuredContent).toEqual({
      key: "app",
      values: [
        { value: "web", count: 2 },
        { value: "api", count: 1 },
      ],
      truncated: false,
    });
  });

  it("computes the default screenshot key without git derivation", async () => {
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      repo: "acme/site",
      ref: "pr-7",
    });
    expect(result.isError).toBe(false);
    const key = result.structuredContent?.key as string;
    expect(key).toMatch(/^screenshots\/acme-site\/pr-7\/shot-[0-9a-f]{6}\.png$/);
    expect(bucket.store.has(key)).toBe(true);
  });

  it("lists uploaded objects with public urls, then deletes them", async () => {
    const { env, bucket } = await makeEnv({ webOrigin: "https://uploads.test" });
    await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/shot.png",
    });

    const listed = await callTool(env, "list", { prefix: "shots/" });
    expect(listed.isError).toBe(false);
    const items = listed.structuredContent?.items as {
      key: string;
      url: string;
      pageUrl?: string;
    }[];
    expect(items).toHaveLength(1);
    expect(items[0].key).toBe("shots/shot.png");
    expect(items[0].url).toBe("https://storage.example.com/shots/shot.png");
    // #303: the MCP `list` tool resolves its workspace record via
    // loadWorkspaceRecord (apps/mcp/src/index.ts), which stamps `name` from
    // the validated lookup key ("test-ws") — so pageUrl comes for free here,
    // no opt to remember.
    expect(items[0].pageUrl).toBe("https://uploads.test/f/test-ws/shots/shot.png");

    const deleted = await callTool(env, "delete", { key: "shots/shot.png" });
    expect(deleted.isError).toBe(false);
    expect(deleted.structuredContent).toEqual({
      key: "shots/shot.png",
      deleted: true,
    });
    expect(bucket.store.size).toBe(0);
  });

  it("enforces token scopes inside tool handlers", async () => {
    const token = "up_test-ws_read-only-token";
    const { env, bucket } = await makeEnv({
      d1: {
        tokenHash: await sha256Hex(token),
        scopes: JSON.stringify(["files:read"]),
      },
    });
    const result = await callTool(
      env,
      "put",
      { contentBase64: PNG_B64, filename: "shot.png" },
      token,
    );
    expect(result.isError).toBe(true);
    // The shared usage() helper throws UploadsError, whose code the server
    // core appends to the tool error text.
    expect(result.content).toEqual([
      {
        type: "text",
        text: "This token needs the files:write scope. Ask a workspace admin, or mint a token with files:write at https://uploads.sh/account/developers.",
      },
    ]);
    expect(bucket.store.size).toBe(0);

    const listed = await callTool(env, "list", {}, token);
    expect(listed.isError).toBe(false);
  });

  it("rejects an invalid explicit key as a tool error", async () => {
    const { env } = await makeEnv();
    const result = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "../escape.png",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "invalid key" }]);
  });

  it("rejects unsupported bytes as a tool error (sniffed, not filename-trusted)", async () => {
    const { env, bucket } = await makeEnv();
    const result = await callTool(env, "put", {
      contentBase64: btoa("just some plain text"),
      filename: "shot.png",
      key: "shots/shot.png",
    });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("unsupported media type");
    expect(bucket.store.size).toBe(0);
  });

  it("rejects put with a rate-limit tool error when the write budget is spent", async () => {
    const { env, bucket } = await makeEnv({ rateLimitOk: false });
    const result = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/shot.png",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "rate limit exceeded" }]);
    expect(bucket.store.size).toBe(0);
  });

  it("uploads when the WRITE_LIMITER binding allows the write", async () => {
    const { env, bucket } = await makeEnv({ rateLimitOk: true });
    const result = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/shot.png",
    });
    expect(result.isError).toBe(false);
    expect(bucket.store.has("shots/shot.png")).toBe(true);
  });

  it("rejects the same token against a different workspace path with 401", async () => {
    const { env } = await makeEnv();
    for (const path of ["/default/mcp", "/other-ws/mcp"]) {
      const response = await rpc(env, { jsonrpc: "2.0", id: 1, method: "initialize" }, TOKEN, path);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: {
          code: "unauthorized",
          type: "unauthorized",
          message: "Authentication required.",
        },
      });
    }
  });

  it("answers whoami without a particular file scope", async () => {
    const { env } = await makeEnv();
    const result = await callTool(env, "whoami", {});
    expect(result.structuredContent).toMatchObject({
      ok: true,
      workspace: "test-ws",
      scopes: expect.arrayContaining(["files:read", "files:write"]),
    });
  });

  it("relays feedback to uploads-api over the service binding", async () => {
    const { env } = await makeEnv();
    const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    // Sign-in still reaches the real uploads-api; only the report is stubbed.
    const realApi = (env as unknown as { API: Fetcher }).API;
    (env as unknown as { API: Fetcher }).API = {
      fetch: async (url: string, init: RequestInit) => {
        if (!String(url).endsWith("/v1/reports")) return realApi.fetch(url, init);
        calls.push({
          url: String(url),
          headers: new Headers(init.headers),
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
        return Response.json({ ok: true, id: "rpt_1", hasAttachment: false }, { status: 202 });
      },
    } as unknown as Fetcher;
    const result = await callTool(env, "feedback", {
      message: "repo_link_status says other, need the repo reassigned",
      type: "other",
      tool: "repo_link_status",
      proposedFix: "Let repo admins reclaim it",
      contact: "dev@example.com",
      followUpOk: true,
    });
    expect(result.structuredContent).toEqual({ ok: true, id: "rpt_1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.internal/v1/reports");
    expect(calls[0]!.headers.get("x-uploads-workspace")).toBe("test-ws");
    expect(calls[0]!.body).toMatchObject({
      type: "other",
      surface: "mcp",
      clientKind: "agent",
      command: "repo_link_status",
      contact: "dev@example.com",
      followUpOk: true,
    });
    expect(calls[0]!.body.message).toContain("Proposed fix:\nLet repo admins reclaim it");
  });

  it("returns 202 with an empty body for notifications", async () => {
    const { env } = await makeEnv();
    const response = await rpc(env, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
  });

  it("rejects GET and DELETE on the endpoint (stateless: no SSE, no sessions)", async () => {
    const { env } = await makeEnv();
    for (const method of ["GET", "DELETE"]) {
      const response = await app.request(
        "/test-ws/mcp",
        { method, headers: { Authorization: `Bearer ${TOKEN}` } },
        env,
      );
      expect(response.status).toBe(405);
      expect(await response.json()).toEqual({
        error: {
          code: "method_not_allowed",
          type: "method_not_allowed",
          message: "Method not allowed.",
        },
      });
    }
  });

  it("rejects a JSON array body with -32600 (batching removed from MCP)", async () => {
    const { env } = await makeEnv();
    const response = await rpc(env, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32600);
  });
});

/**
 * Modern-era (2026-07-28) traffic: a request carries the `_meta` envelope
 * (`io.modelcontextprotocol/protocolVersion` + `…/clientCapabilities`) plus
 * the `Mcp-Method` (and, for tools/call, `Mcp-Name`) headers, and is routed
 * to `createMcpHandler`'s modern leg instead of the hand-wired legacy
 * transport (see handleMcp's `isLegacyRequest` branch in src/index.ts). The
 * SDK owns this envelope's validation and the `resultType`/cache-hint/error
 * shapes; these tests only cover that our routing reaches it correctly.
 */
describe("skills for clients without the Skills extension", () => {
  it("lists each SKILL.md in resources/list", async () => {
    const { env } = await makeEnv();
    const response = await rpc(env, { jsonrpc: "2.0", id: 1, method: "resources/list" });
    const body = (await response.json()) as { result: { resources: { uri: string }[] } };
    expect(body.result.resources.map((resource) => resource.uri)).toEqual(
      expect.arrayContaining([
        "skill://github-screenshots/SKILL.md",
        "skill://uploads-cli/SKILL.md",
      ]),
    );
  });
});

describe("modern-era (2026-07-28) requests", () => {
  const MODERN_META = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };

  async function modernRpc(
    env: Env,
    body: unknown,
    extraHeaders: Record<string, string>,
    token = TOKEN,
    path = "/test-ws/mcp",
  ): Promise<Response> {
    return app.request(
      path,
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          ...extraHeaders,
        },
      },
      env,
    );
  }

  it("answers tools/list with the _meta envelope, the Mcp-Method header, and the tools/list cache hint", async () => {
    const { env } = await makeEnv();
    const response = await modernRpc(
      env,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: MODERN_META } },
      { "Mcp-Method": "tools/list" },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: {
        tools: {
          name: string;
          annotations?: {
            title?: string;
            readOnlyHint?: boolean;
            destructiveHint?: boolean;
            openWorldHint?: boolean;
          };
        }[];
        resultType: string;
        ttlMs: number;
        cacheScope: string;
      };
    };
    expect(body.result.tools.map((tool) => tool.name)).toContain("put");
    const listed = body.result.tools as Array<{
      name: string;
      title?: string;
      annotations?: {
        title?: string;
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        openWorldHint?: boolean;
      };
      outputSchema?: { type?: string };
    }>;
    for (const tool of listed) {
      expect(tool.title, `${tool.name} title`).toEqual(expect.any(String));
      expect(tool.annotations).toEqual({
        title: tool.title,
        readOnlyHint: expect.any(Boolean),
        destructiveHint: expect.any(Boolean),
        openWorldHint: expect.any(Boolean),
      });
      expect(tool.outputSchema?.type, `${tool.name} outputSchema`).toBe("object");
    }
    expect(listed.find((tool) => tool.name === "delete")?.annotations).toEqual({
      title: "Delete file",
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(listed.find((tool) => tool.name === "set_metadata")?.annotations).toEqual({
      title: "Set metadata",
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(
      (listed.find((tool) => tool.name === "comment") as { outputSchema?: { properties?: object } })
        .outputSchema?.properties,
    ).toEqual(
      expect.objectContaining({
        posted: expect.anything(),
        reason: expect.anything(),
      }),
    );
    expect(
      (listed.find((tool) => tool.name === "delete") as { _meta?: { securitySchemes?: unknown } })
        ._meta?.securitySchemes,
    ).toEqual([{ type: "oauth2", scopes: ["files:delete"] }]);
    expect(body.result.resultType).toBe("complete");
    expect(body.result.ttlMs).toBe(3_600_000);
    expect(body.result.cacheScope).toBe("private");
  });

  it("answers tools/call with the _meta envelope plus the Mcp-Method and Mcp-Name headers", async () => {
    const { env } = await makeEnv();
    const response = await modernRpc(
      env,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "whoami", arguments: {}, _meta: MODERN_META },
      },
      { "Mcp-Method": "tools/call", "Mcp-Name": "whoami" },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: { isError: boolean; structuredContent: Record<string, unknown>; resultType: string };
    };
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, workspace: "test-ws" });
    expect(body.result.resultType).toBe("complete");
  });

  it("serves the repo skills over the Skills extension (SEP-2640)", async () => {
    const { env } = await makeEnv();
    const call = async (method: string, params: Record<string, unknown> = {}) => {
      const response = await modernRpc(
        env,
        { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: MODERN_META } },
        { "Mcp-Method": method, ...(params.uri ? { "Mcp-Name": String(params.uri) } : {}) },
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { result: Record<string, unknown> }).result;
    };

    const discover = (await call("server/discover")) as {
      capabilities: { resources?: object; extensions?: Record<string, unknown> };
    };
    expect(discover.capabilities.resources).toBeDefined();
    expect(discover.capabilities.extensions?.["io.modelcontextprotocol/skills"]).toBeDefined();

    const list = (await call("skills/list")) as {
      skills: { uri: string; frontmatter: { name: string } }[];
      cacheScope: string;
    };
    expect(list.skills.map((skill) => skill.uri)).toEqual([
      "skill://github-screenshots/SKILL.md",
      "skill://uploads-cli/SKILL.md",
    ]);
    expect(list.cacheScope).toBe("public");

    const read = (await call("resources/read", { uri: "skill://uploads-cli/SKILL.md" })) as {
      contents: { mimeType: string; text: string }[];
    };
    expect(read.contents[0].mimeType).toBe("text/markdown");
    expect(read.contents[0].text).toMatch(/^---\nname: uploads-cli\n/);
  });

  it("rejects a modern request missing the required Mcp-Method header with 400", async () => {
    const { env } = await makeEnv();
    const response = await modernRpc(
      env,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: MODERN_META } },
      {},
    );
    expect(response.status).toBe(400);
  });

  it("accepts a put larger than the SDK 4 MiB default on the legacy and modern paths", async () => {
    const { env, bucket } = await makeEnv();
    // ~6 MiB of base64, past the SDK's 4 MiB default. A missing
    // maxRequestBodySize on isLegacyRequest, the legacy transport, or
    // createMcpHandler rejects one of these two calls.
    const bytes = new Uint8Array(4_500_000);
    bytes.set(PNG_BYTES);
    const contentBase64 = Buffer.from(bytes).toString("base64");
    const legacyBody = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "put",
        arguments: { contentBase64, filename: "big.png", key: "shots/big-legacy.png" },
      },
    };
    expect(JSON.stringify(legacyBody).length).toBeGreaterThan(4 * 1024 * 1024);

    const legacy = await rpc(env, legacyBody);
    expect(legacy.status).toBe(200);
    expect(((await legacy.json()) as { result: { isError: boolean } }).result.isError).toBe(false);
    expect(bucket.store.has("shots/big-legacy.png")).toBe(true);

    const modernBody = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "put",
        arguments: { contentBase64, filename: "big.png", key: "shots/big-modern.png" },
        _meta: MODERN_META,
      },
    };
    expect(JSON.stringify(modernBody).length).toBeGreaterThan(4 * 1024 * 1024);
    const modern = await modernRpc(env, modernBody, {
      "Mcp-Method": "tools/call",
      "Mcp-Name": "put",
    });
    expect(modern.status).toBe(200);
    expect(((await modern.json()) as { result: { isError: boolean } }).result.isError).toBe(false);
    expect(bucket.store.has("shots/big-modern.png")).toBe(true);
  });

  it("still 401s an unauthenticated modern request — auth runs before any MCP processing", async () => {
    const { env } = await makeEnv();
    const response = await app.request(
      "https://agents.uploads.sh/mcp",
      {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: { _meta: MODERN_META },
        }),
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "Mcp-Method": "tools/list",
        },
      },
      env,
    );
    expect(response.status).toBe(401);
  });
});

describe("token-inferred /mcp endpoint", () => {
  it("serves tool calls at /mcp with the workspace inferred from the token", async () => {
    const { env, bucket } = await makeEnv();
    const result = await (async () => {
      const response = await rpc(
        env,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "put",
            arguments: {
              contentBase64: PNG_B64,
              filename: "shot.png",
              key: "shots/shot.png",
            },
          },
        },
        TOKEN,
        "/mcp",
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        result: {
          isError: boolean;
          structuredContent?: Record<string, unknown>;
        };
      };
    })();
    expect(result.result.isError).toBe(false);
    expect(result.result.structuredContent).toMatchObject({
      workspace: "test-ws",
      key: "shots/shot.png",
    });
    expect(bucket.store.has("shots/shot.png")).toBe(true);
  });

  it("rejects /mcp with a token for an unknown workspace", async () => {
    const { env } = await makeEnv();
    const response = await rpc(
      env,
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      "up_other-ws_nope",
      "/mcp",
    );
    expect(response.status).toBe(401);
  });

  it("sends the invalid_token challenge when /mcp rejects a plain API token", async () => {
    const { env } = await makeEnv();
    const response = await rpc(
      env,
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      "up_other-ws_nope",
      "/mcp",
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toMatch(
      /^Bearer error="invalid_token", resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource"$/,
    );
    expect(await response.json()).toMatchObject({ error: { type: "unauthorized" } });
  });

  it("rejects /mcp with a malformed token (no workspace to infer)", async () => {
    const { env } = await makeEnv();
    for (const token of ["", "not-a-token", "up_", "up_test-ws"]) {
      const response = await rpc(
        env,
        { jsonrpc: "2.0", id: 1, method: "initialize" },
        token,
        "/mcp",
      );
      expect(response.status).toBe(401);
    }
  });

  it("rejects GET and DELETE on /mcp", async () => {
    const { env } = await makeEnv();
    for (const method of ["GET", "DELETE"]) {
      const response = await app.request(
        "/mcp",
        { method, headers: { Authorization: `Bearer ${TOKEN}` } },
        env,
      );
      expect(response.status).toBe(405);
    }
  });
});

describe("OAuth JWT bearer (issue #224)", () => {
  it("accepts a valid JWT at the token-inferred /mcp endpoint, scoped to its granted scopes", async () => {
    const { env, bucket } = await makeEnv();
    const jwt = await signOAuthToken({
      sub: "user-1",
      workspace: "test-ws",
      workspaces: ["test-ws"],
      scope: "files:read files:write",
    });
    const result = await callTool(
      env,
      "put",
      { contentBase64: PNG_B64, filename: "shot.png", key: "shots/shot.png" },
      jwt,
      "/mcp",
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ workspace: "test-ws", key: "shots/shot.png" });
    expect(bucket.store.has("shots/shot.png")).toBe(true);
  });

  it("relays the caller's JWT to uploads-api, which verifies it and applies its scopes", async () => {
    const { env, metadata } = await makeEnv();
    const writer = await signOAuthToken({
      sub: "user-1",
      workspace: "test-ws",
      workspaces: ["test-ws"],
      scope: "files:read files:write",
    });
    await callTool(
      env,
      "put",
      { contentBase64: PNG_B64, filename: "shot.png", key: "shots/relay.png" },
      writer,
      "/mcp",
    );
    const result = await callTool(
      env,
      "set_metadata",
      { key: "shots/relay.png", set: { page: "/cart" } },
      writer,
      "/mcp",
    );
    expect(result.isError).toBe(false);
    expect(metadata.get("test-ws shots/relay.png")?.get("page")).toBe("/cart");

    // A read-only token is refused by the API, and the refusal keeps the
    // re-consent challenge an MCP client needs.
    const reader = await signOAuthToken({
      sub: "user-1",
      workspace: "test-ws",
      workspaces: ["test-ws"],
      scope: "files:read",
    });
    const refused = await callTool(
      env,
      "set_metadata",
      { key: "shots/relay.png", set: { page: "/checkout" } },
      reader,
      "/mcp",
    );
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain("files:write");
    expect(metadata.get("test-ws shots/relay.png")?.get("page")).toBe("/cart");
  });

  it("accepts a lowercase `bearer` authentication scheme (RFC 9110: schemes are case-insensitive)", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken({
      sub: "user-1",
      workspace: "test-ws",
      workspaces: ["test-ws"],
      scope: "files:read",
    });
    const response = await app.request(
      "https://agents.uploads.sh/mcp",
      {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
        headers: {
          Authorization: `bearer ${jwt}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
      },
      env,
    );
    expect(response.status).toBe(200);
  });

  it("accepts a valid JWT at the path-based /:workspace/mcp endpoint when the path workspace is in `workspaces`", async () => {
    const { env, bucket } = await makeEnv();
    const jwt = await signOAuthToken({
      sub: "user-1",
      workspace: "test-ws",
      workspaces: ["test-ws", "other-ws"],
      scope: "files:read files:write",
    });
    const result = await callTool(
      env,
      "put",
      { contentBase64: PNG_B64, filename: "shot.png", key: "shots/shot.png" },
      jwt,
      "/test-ws/mcp",
    );
    expect(result.isError).toBe(false);
    expect(bucket.store.has("shots/shot.png")).toBe(true);
  });

  it("rejects a JWT at /:workspace/mcp when the path workspace isn't in `workspaces`", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken({
      sub: "user-1",
      workspace: "other-ws",
      workspaces: ["other-ws"],
      scope: "files:read files:write",
    });
    const response = await rpc(
      env,
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      jwt,
      "/test-ws/mcp",
    );
    expect(response.status).toBe(401);
  });

  it("enforces the JWT's granted scopes inside tool handlers", async () => {
    const { env, bucket } = await makeEnv();
    const jwt = await signOAuthToken({
      sub: "user-1",
      workspace: "test-ws",
      workspaces: ["test-ws"],
      scope: "files:read",
    });
    const result = await callTool(
      env,
      "put",
      { contentBase64: PNG_B64, filename: "shot.png" },
      jwt,
      "/mcp",
    );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: "This token needs the files:write scope. Ask a workspace admin, or mint a token with files:write at https://uploads.sh/account/developers.",
      },
    ]);
    expect(bucket.store.size).toBe(0);
  });

  it("also accepts a `scopes` array claim (defensive against the AS emitting either shape)", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken({
      sub: "user-1",
      workspace: "test-ws",
      workspaces: ["test-ws"],
      scopes: ["files:read"],
    });
    const result = await callTool(env, "list", {}, jwt, "/mcp");
    expect(result.isError).toBe(false);
  });

  describe("choosing a workspace per call", () => {
    async function twoWorkspaceEnv() {
      const made = await makeEnv();
      const original = made.env.REGISTRY.get.bind(made.env.REGISTRY);
      (made.env.REGISTRY as { get: unknown }).get = async (key: string) =>
        key === "ws:other-ws" ? { ...workspace, prefix: "other-ws/" } : original(key);
      return made;
    }
    const twoWorkspaceJwt = () =>
      signOAuthToken({
        sub: "user-1",
        workspace: "test-ws",
        workspaces: ["test-ws", "other-ws"],
        scope: "files:read files:write",
      });

    it("whoami lists every workspace on /mcp and acts in the one named", async () => {
      const { env } = await twoWorkspaceEnv();
      const jwt = await twoWorkspaceJwt();
      const plain = await callTool(env, "whoami", {}, jwt, "/mcp");
      expect(plain.structuredContent).toMatchObject({
        workspace: "test-ws",
        workspaces: ["test-ws", "other-ws"],
      });
      const routed = await callTool(env, "whoami", { workspace: "other-ws" }, jwt, "/mcp");
      expect(routed.isError).toBe(false);
      expect(routed.structuredContent).toMatchObject({ workspace: "other-ws" });
    });

    it("refuses a workspace the token doesn't list", async () => {
      const { env } = await twoWorkspaceEnv();
      const jwt = await twoWorkspaceJwt();
      const result = await callTool(env, "whoami", { workspace: "nope-ws" }, jwt, "/mcp");
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("test-ws, other-ws");
    });

    it("keeps the /:workspace/mcp route and up_ tokens pinned", async () => {
      const { env } = await twoWorkspaceEnv();
      const jwt = await twoWorkspaceJwt();
      const path = await callTool(env, "whoami", { workspace: "other-ws" }, jwt, "/test-ws/mcp");
      expect(path.isError).toBe(true);
      const token = await callTool(env, "whoami", { workspace: "other-ws" }, TOKEN, "/mcp");
      expect(token.isError).toBe(true);
      const plain = await callTool(env, "whoami", {}, TOKEN, "/mcp");
      expect(plain.structuredContent).toMatchObject({ workspaces: ["test-ws"] });
    });

    it("leaves tool schemas alone for a single-workspace token", async () => {
      const { env } = await makeEnv();
      const jwt = await signOAuthToken({
        sub: "user-1",
        workspace: "test-ws",
        workspaces: ["test-ws"],
        scope: "files:read",
      });
      const result = await callTool(env, "whoami", {}, jwt, "/mcp");
      expect(result.structuredContent).toMatchObject({ workspaces: ["test-ws"] });
      const response = await rpc(env, { jsonrpc: "2.0", id: 1, method: "tools/list" }, jwt, "/mcp");
      const body = (await response.json()) as {
        result: { tools: { inputSchema: { properties?: Record<string, unknown> } }[] };
      };
      expect(body.result.tools.some((t) => t.inputSchema.properties?.workspace)).toBe(false);
    });
  });

  it("responds 403 with an actionable message when the token's user has no workspace", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken({
      sub: "user-1",
      workspace: null,
      workspaces: [],
      scope: "files:read files:write",
    });
    const response = await rpc(env, { jsonrpc: "2.0", id: 1, method: "initialize" }, jwt, "/mcp");
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("workspace_required");
    expect(body.error.message).toContain("uploads.sh");
  });

  it("401s with a discovery challenge (no error attribute) when no credential is presented", async () => {
    const { env } = await makeEnv();
    const response = await app.request(
      "https://agents.uploads.sh/mcp",
      { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) },
      env,
    );
    expect(response.status).toBe(401);
    // RFC 6750 §3.1: a request with NO credential must not get `invalid_token`.
    expect(response.headers.get("WWW-Authenticate")).toBe(
      'Bearer resource_metadata="https://agents.uploads.sh/.well-known/oauth-protected-resource"',
    );
  });

  it("401s with an RFC 9728 discovery challenge for a bad-issuer JWT", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken(
      { sub: "user-1", workspace: "test-ws", workspaces: ["test-ws"], scope: "files:read" },
      { issuer: "https://evil.example.com/api/auth" },
    );
    const response = await rpc(
      env,
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      jwt,
      "https://agents.uploads.sh/mcp",
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toMatch(
      /^Bearer error="invalid_token", resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource"$/,
    );
  });

  // #731 phase E: the pre-flip auth.uploads.sh issuer is no longer accepted —
  // legacy tokens have aged out, so a stale one now 401s and the client
  // re-discovers the current issuer.
  it("401s for a JWT minted under the retired legacy issuer (auth.uploads.sh)", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken(
      { sub: "user-1", workspace: "test-ws", workspaces: ["test-ws"], scope: "files:read" },
      { issuer: "https://auth.uploads.sh/api/auth" },
    );
    const response = await rpc(
      env,
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      jwt,
      "https://agents.uploads.sh/mcp",
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("still accepts a JWT minted under the current issuer (uploads.sh)", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken(
      { sub: "user-1", workspace: "test-ws", workspaces: ["test-ws"], scope: "files:read" },
      { issuer: OAUTH_ISSUER },
    );
    const response = await rpc(
      env,
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      jwt,
      "https://agents.uploads.sh/mcp",
    );
    expect(response.status).toBe(200);
  });

  it("401s with a discovery challenge for a bad-audience JWT", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken(
      { sub: "user-1", workspace: "test-ws", workspaces: ["test-ws"], scope: "files:read" },
      { audience: "https://not-uploads.example.com/mcp" },
    );
    const response = await rpc(env, { jsonrpc: "2.0", id: 1, method: "initialize" }, jwt, "/mcp");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("401s with a discovery challenge for an expired JWT", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken(
      { sub: "user-1", workspace: "test-ws", workspaces: ["test-ws"], scope: "files:read" },
      { expiresIn: "-1s" },
    );
    const response = await rpc(env, { jsonrpc: "2.0", id: 1, method: "initialize" }, jwt, "/mcp");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("401s for a JWT naming a workspace the registry no longer has", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken({
      sub: "user-1",
      workspace: "deleted-ws",
      workspaces: ["deleted-ws"],
      scope: "files:read",
    });
    const response = await rpc(env, { jsonrpc: "2.0", id: 1, method: "initialize" }, jwt, "/mcp");
    expect(response.status).toBe(401);
  });

  it("accepts the mcp.uploads.sh alternate audience too", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken(
      { sub: "user-1", workspace: "test-ws", workspaces: ["test-ws"], scope: "files:read" },
      { audience: "https://mcp.uploads.sh/mcp" },
    );
    const result = await callTool(env, "list", {}, jwt, "/mcp");
    expect(result.isError).toBe(false);
  });

  it("accepts the origin-shaped audience generic clients copy from RFC 9728", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken(
      { sub: "user-1", workspace: "test-ws", workspaces: ["test-ws"], scope: "files:read" },
      { audience: "https://agents.uploads.sh" },
    );
    const result = await callTool(env, "list", {}, jwt, "/mcp");
    expect(result.isError).toBe(false);
  });

  it("still authenticates the legacy up_ token path unaffected by the JWT lane", async () => {
    const { env, bucket } = await makeEnv();
    const result = await callTool(
      env,
      "put",
      { contentBase64: PNG_B64, filename: "shot.png", key: "shots/legacy.png" },
      TOKEN,
      "/mcp",
    );
    expect(result.isError).toBe(false);
    expect(bucket.store.has("shots/legacy.png")).toBe(true);
  });
});

/**
 * Uploader attribution parity for hosted MCP uploads (issue #345, parity with
 * #340/#344's REST-path hook): the `put` tool threads the OAuth JWT's `sub`
 * (the same Better Auth user id apps/api's `mintingUserId` context var
 * carries — see src/index.ts's `oauthAuth`) into `uploaderTags()` and merges
 * the result into gh.*-tagged metadata, server tags last. The resolver
 * itself (KV cache, AUTH round-trip, degrade semantics) has its own unit
 * suite in apps/api/test/uploader-identity.test.ts — these tests only cover
 * the MCP wiring: does the tool call it, with the right user id, at the
 * right moment.
 */
describe("uploader attribution (issue #345)", () => {
  function withGithubAccount(env: Env, accountId: string) {
    (env as unknown as { AUTH: { fetch: typeof fetch } }).AUTH = authStub(
      async () =>
        new Response(JSON.stringify({ githubAccountId: accountId }), {
          headers: { "content-type": "application/json" },
        }),
    );
  }

  /** Stubs the GitHub `GET /user/:id` call uploaderTags() makes on a cache miss. */
  function githubUserStub(login: string): () => void {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${OAUTH_ISSUER}/jwks`) {
        return new Response(JSON.stringify(oauthJwks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.startsWith("https://api.github.com/user/")) {
        return new Response(JSON.stringify({ login }), {
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    }) as typeof fetch;
    return () => {
      globalThis.fetch = realFetch;
    };
  }

  async function putGhTagged(
    env: Env,
    jwt: string,
    metadata: Record<string, string>,
    key = "shots/attributed.png",
  ) {
    return callTool(
      env,
      "put",
      { contentBase64: PNG_B64, filename: "shot.png", key, metadata },
      jwt,
      "/mcp",
    );
  }

  it("stamps gh.uploader-id (and gh.uploader when the login resolves) on a gh.*-tagged upload from a JWT user", async () => {
    const { env } = await makeEnv();
    withGithubAccount(env, "583231");
    const restore = githubUserStub("octocat");
    try {
      const jwt = await signOAuthToken({
        sub: "user-1",
        workspace: "test-ws",
        workspaces: ["test-ws"],
        scope: "files:write files:read",
      });
      const result = await putGhTagged(env, jwt, {
        "gh.repo": "acme/web",
        "gh.kind": "branch",
        // A spoofed uploader loses to the server-derived identity.
        "gh.uploader": "someone-else",
      });
      expect(result.isError).toBe(false);
      const meta = (
        await callTool(env, "get_metadata", { key: "shots/attributed.png" }, jwt, "/mcp")
      ).structuredContent as { metadata: Record<string, string> };
      expect(meta.metadata["gh.uploader"]).toBe("octocat");
      expect(meta.metadata["gh.uploader-id"]).toBe("user-1");
      expect(meta.metadata["gh.repo"]).toBe("acme/web");
    } finally {
      restore();
    }
  });

  it("leaves non-gh metadata untouched", async () => {
    const { env } = await makeEnv();
    const jwt = await signOAuthToken({
      sub: "user-1",
      workspace: "test-ws",
      workspaces: ["test-ws"],
      scope: "files:write files:read",
    });
    const result = await putGhTagged(env, jwt, { page: "onboarding" }, "shots/plain.png");
    expect(result.isError).toBe(false);
    const meta = (await callTool(env, "get_metadata", { key: "shots/plain.png" }, jwt, "/mcp"))
      .structuredContent as { metadata: Record<string, string> };
    expect(meta.metadata).toEqual({ page: "onboarding" });
    expect(meta.metadata["gh.uploader-id"]).toBeUndefined();
  });

  it("degrades to no tags when the JWT carries no `sub` claim", async () => {
    const { env } = await makeEnv();
    // No sub at all — extractWorkspaceClaims/verifyOAuthJwt still succeed
    // (only iss/aud/exp are enforced), but the tool has no user id to attribute to.
    const jwt = await signOAuthToken({
      workspace: "test-ws",
      workspaces: ["test-ws"],
      scope: "files:write files:read",
    });
    const result = await putGhTagged(env, jwt, { "gh.repo": "acme/web" }, "shots/nosub.png");
    expect(result.isError).toBe(false);
    const meta = (await callTool(env, "get_metadata", { key: "shots/nosub.png" }, jwt, "/mcp"))
      .structuredContent as { metadata: Record<string, string> };
    expect(meta.metadata["gh.uploader-id"]).toBeUndefined();
    expect(meta.metadata["gh.uploader"]).toBeUndefined();
    expect(meta.metadata["gh.repo"]).toBe("acme/web");
  });

  it("drops attribution rather than exceeding the metadata key cap", async () => {
    const { env } = await makeEnv();
    withGithubAccount(env, "583231");
    const restore = githubUserStub("octocat");
    try {
      const jwt = await signOAuthToken({
        sub: "user-1",
        workspace: "test-ws",
        workspaces: ["test-ws"],
        scope: "files:write files:read",
      });
      // 24 client keys (including one gh.* key to trigger attribution) is
      // already at META_MAX_KEYS; the +2 uploader tags would exceed it, so
      // the merge must be dropped, keeping the client's pairs untouched.
      const metadata: Record<string, string> = { "gh.repo": "acme/web" };
      for (let i = 0; i < 23; i++) metadata[`k${i}`] = "v";
      expect(Object.keys(metadata)).toHaveLength(24);
      const result = await putGhTagged(env, jwt, metadata, "shots/capped.png");
      expect(result.isError).toBe(false);
      const meta = (await callTool(env, "get_metadata", { key: "shots/capped.png" }, jwt, "/mcp"))
        .structuredContent as { metadata: Record<string, string> };
      expect(Object.keys(meta.metadata)).toHaveLength(24);
      expect(meta.metadata["gh.uploader-id"]).toBeUndefined();
      expect(meta.metadata["gh.uploader"]).toBeUndefined();
      expect(meta.metadata["gh.repo"]).toBe("acme/web");
    } finally {
      restore();
    }
  });
});

describe("sign_upload_url and PUT /u/:ticket (issue #1242)", () => {
  const SECRET = "test-workspace-secrets-key";

  async function signedEnv(options: Parameters<typeof makeEnv>[0] = {}) {
    const made = await makeEnv(options);
    (made.env as unknown as Record<string, unknown>).WORKSPACE_SECRETS_KEY = SECRET;
    return made;
  }

  type Signed = {
    workspace: string;
    expiresAt: string;
    uploads: { file: string; uploadUrl: string; curl: string; maxBytes: number }[];
    next?: string;
    hint: string;
  };

  async function sign(env: Env, args: Record<string, unknown>): Promise<Signed> {
    const result = await callTool(env, "sign_upload_url", args);
    expect(result.isError).toBe(false);
    return result.structuredContent as unknown as Signed;
  }

  function putTo(env: Env, uploadUrl: string, body: Uint8Array, headers?: Record<string, string>) {
    const { pathname } = new URL(uploadUrl);
    return app.request(
      pathname,
      {
        method: "PUT",
        body,
        headers: headers ?? { "Content-Length": String(body.byteLength) },
      },
      env,
    );
  }

  it("signs a URL per file and uploads the PUT body through the put path", async () => {
    const { env, bucket } = await signedEnv();
    const signed = await sign(env, {
      files: [{ filename: "before.png" }, { filename: "after.png", alt: "After" }],
      repo: "acme/web",
    });
    expect(signed.uploads.map((u) => u.file)).toEqual(["before.png", "after.png"]);
    expect(signed.next).toBeUndefined();
    const [, after] = signed.uploads;
    expect(after!.uploadUrl).toMatch(/^http:\/\/localhost\/u\/[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(after!.curl).toBe(`curl -sS --fail-with-body -T 'after.png' '${after!.uploadUrl}'`);

    const response = await putTo(env, after!.uploadUrl, PNG_BYTES);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, string>;
    expect(body).toMatchObject({ workspace: "test-ws", size: 11, contentType: "image/png" });
    expect(body.key).toMatch(/^screenshots\/acme-web\//);
    expect(body.markdown).toBe(`![After](${body.url})`);
    expect(bucket.store.get(body.key!)?.data).toEqual(PNG_BYTES);
  });

  it("attaches to a PR without syncing the comment and says to call comment", async () => {
    const { env, bucket } = await signedEnv();
    const signed = await sign(env, { files: [{ filename: "shot.png" }], pr: 12, repo: "acme/web" });
    expect(signed.next).toContain("call `comment`");

    // The fetch stub throws on any GitHub call, so a comment sync would fail here.
    const response = await putTo(env, signed.uploads[0]!.uploadUrl, PNG_BYTES);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.key).toBe("gh/acme/web/pull/12/shot.png");
    expect(body).not.toHaveProperty("comment");
    expect(body).not.toHaveProperty("commentError");
    expect(bucket.store.has("gh/acme/web/pull/12/shot.png")).toBe(true);
  });

  it("checks put's arguments before signing anything", async () => {
    const { env } = await signedEnv();
    const missingRepo = await callTool(env, "sign_upload_url", {
      files: [{ filename: "shot.png" }],
      pr: 12,
    });
    expect(missingRepo.isError).toBe(true);
    expect((missingRepo.content[0] as { text: string }).text).toContain("repo is required");

    const dupes = await callTool(env, "sign_upload_url", {
      files: [{ filename: "shot.png" }, { filename: "shot.png" }],
    });
    expect(dupes.isError).toBe(true);

    const prAndBranch = await callTool(env, "sign_upload_url", {
      files: [{ filename: "shot.png" }],
      pr: 12,
      branch: "feat",
      repo: "acme/web",
    });
    expect(prAndBranch.isError).toBe(true);
  });

  it("refuses a prefix the workspace's key policy disallows before signing", async () => {
    const { env } = await signedEnv({ record: { allowedKeyPrefixes: ["screenshots/"] } });
    const refused = await callTool(env, "sign_upload_url", {
      files: [{ filename: "shot.png" }],
      prefix: "tests",
    });
    expect(refused.isError).toBe(true);
    expect((refused.content[0] as { text: string }).text).toContain("key prefix not allowed");

    const signed = await sign(env, { files: [{ filename: "shot.png" }] });
    expect(signed.uploads).toHaveLength(1);
  });

  it("is unavailable without WORKSPACE_SECRETS_KEY", async () => {
    const { env } = await makeEnv();
    const result = await callTool(env, "sign_upload_url", { files: [{ filename: "shot.png" }] });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("use put");
  });

  it("rejects a tampered ticket, other methods, and bodies it can't size", async () => {
    const { env, bucket } = await signedEnv();
    const signed = await sign(env, { files: [{ filename: "shot.png" }] });
    const url = signed.uploads[0]!.uploadUrl;

    // Change the signature's first character: its last one carries base64url
    // padding bits, so swapping A for B there can leave the signature valid.
    const tampered = await putTo(
      env,
      url.replace(
        /\.([^.])([^.]*)$/,
        (_, c: string, rest: string) => `.${c === "A" ? "B" : "A"}${rest}`,
      ),
      PNG_BYTES,
    );
    expect(tampered.status).toBe(401);

    const get = await app.request(new URL(url).pathname, { method: "GET" }, env);
    expect(get.status).toBe(405);

    const tooBig = await putTo(env, url, PNG_BYTES, {
      "Content-Length": String(signed.uploads[0]!.maxBytes + 1),
    });
    expect(tooBig.status).toBe(413);
    expect(bucket.store.size).toBe(0);
  });

  describe("bodies over the buffer limit", () => {
    const LARGE = 25 * 1024 * 1024 + 1;
    const video = { maxVideoUploadBytes: 100_000_000 };
    // An mp4 `ftyp` box up front, zeros after.
    function mp4(size: number): Uint8Array {
      const bytes = new Uint8Array(size);
      bytes.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
      return bytes;
    }
    // A request body that arrives in pieces, like one off the network.
    function chunked(bytes: Uint8Array, chunkSize = 1024 * 1024): ReadableStream<Uint8Array> {
      let offset = 0;
      return new ReadableStream({
        pull(controller) {
          if (offset >= bytes.byteLength) return controller.close();
          controller.enqueue(bytes.slice(offset, (offset += chunkSize)));
        },
      });
    }
    function streamTo(env: Env, uploadUrl: string, bytes: Uint8Array) {
      return app.request(
        new URL(uploadUrl).pathname,
        {
          method: "PUT",
          body: chunked(bytes),
          headers: { "Content-Length": String(bytes.byteLength) },
          duplex: "half",
        } as RequestInit,
        env,
      );
    }

    it("signs URLs up to the workspace's video limit", async () => {
      const { env } = await signedEnv({ record: video });
      const signed = await sign(env, { files: [{ filename: "demo.mp4" }] });
      expect(signed.uploads[0]!.maxBytes).toBe(100_000_000);
    });

    it("streams a large video to storage", async () => {
      const { env, bucket } = await signedEnv({ record: video });
      const signed = await sign(env, { files: [{ filename: "demo.mp4" }], repo: "acme/web" });
      const bytes = mp4(LARGE);
      const response = await streamTo(env, signed.uploads[0]!.uploadUrl, bytes);
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ size: LARGE, contentType: "video/mp4" });
      expect(body.key).toMatch(/^screenshots\/acme-web\/[\d-]+\/demo-[0-9a-f]+\.mp4$/);
      const stored = bucket.store.get(body.key as string)!;
      expect(stored.data.byteLength).toBe(LARGE);
      expect(stored.data.subarray(0, 12)).toEqual(bytes.subarray(0, 12));
      // The hash is only known after the write, so it isn't in the R2 bag.
      expect(body.provenance).not.toHaveProperty("content-sha256");
    });

    it("refuses a large file it can only verify in full", async () => {
      const { env, bucket } = await signedEnv({ record: { maxUploadBytes: 100_000_000 } });
      const signed = await sign(env, { files: [{ filename: "log.txt" }] });
      const response = await streamTo(
        env,
        signed.uploads[0]!.uploadUrl,
        new Uint8Array(LARGE).fill(0x61),
      );
      expect(response.status).toBe(415);
      expect(bucket.store.size).toBe(0);
    });

    it("applies the type's own limit to the declared length", async () => {
      // Images stay at the general limit even when video may be larger.
      const { env, bucket } = await signedEnv({ record: video });
      const signed = await sign(env, { files: [{ filename: "huge.png" }] });
      const png = new Uint8Array(LARGE);
      png.set(PNG_BYTES);
      const response = await streamTo(env, signed.uploads[0]!.uploadUrl, png);
      expect(response.status).toBe(413);
      expect(bucket.store.size).toBe(0);
    });
  });

  it("charges the write rate limit on each PUT", async () => {
    const { env, bucket } = await signedEnv({ rateLimitOk: false });
    // Signing doesn't spend budget, so this succeeds even when it's gone.
    const signed = await sign(env, { files: [{ filename: "shot.png" }] });
    const response = await putTo(env, signed.uploads[0]!.uploadUrl, PNG_BYTES);
    expect(response.status).toBe(429);
    expect(bucket.store.size).toBe(0);
  });
});

describe("relaying hosted uploads to uploads-api", () => {
  /** Wraps the env's API binding to record what each relayed request carried. */
  async function recordingEnv() {
    const made = await makeEnv();
    const env = made.env as unknown as Record<string, unknown>;
    env.WORKSPACE_SECRETS_KEY = "test-workspace-secrets-key";
    const api = env.API as {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    };
    const relayed: { method: string; url: URL; headers: Headers }[] = [];
    env.API = {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        relayed.push({
          method: request.method,
          url: new URL(request.url),
          headers: request.headers,
        });
        return api.fetch(request);
      },
    };
    return { ...made, relayed };
  }

  it("puts as the caller, marked as the MCP surface", async () => {
    const { env, relayed, metadata } = await recordingEnv();
    const result = await callTool(env, "put", {
      contentBase64: PNG_B64,
      filename: "shot.png",
      key: "shots/shot.png",
      metadata: { caption: "After: checkout page" },
    });
    expect(result.isError, JSON.stringify(result.content)).toBe(false);
    const put = relayed.find((r) => r.method === "PUT")!;
    expect(put.url.host).toBe("api.internal");
    expect(put.url.pathname).toBe("/v1/workspaces/test-ws/files/shots/shot.png");
    expect(put.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(put.headers.get("X-Uploads-Surface")).toBe("mcp");
    expect(metadata.get("test-ws shots/shot.png")?.get("caption")).toBe("After: checkout page");
  });

  it("relays a signed upload with its ticket, not a bearer", async () => {
    const { env, relayed, bucket } = await recordingEnv();
    const signed = await callTool(env, "sign_upload_url", { files: [{ filename: "shot.png" }] });
    const [upload] = (signed.structuredContent as { uploads: { uploadUrl: string }[] }).uploads;
    const response = await app.request(
      new URL(upload!.uploadUrl).pathname,
      { method: "PUT", body: PNG_BYTES, headers: { "Content-Length": String(PNG_BYTES.length) } },
      env,
    );
    expect(response.status).toBe(200);
    const put = relayed.filter((r) => r.method === "PUT").at(-1)!;
    expect(put.headers.get("Authorization")).toMatch(/^Ticket /);
    expect(bucket.store.size).toBe(1);
  });
});

describe("MCP Events (SEP-3415, webhook delivery)", () => {
  const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  const CALLBACK = "https://hooks.example.com/mcp/cb_1";

  /** makeEnv plus a KV that can list, and the secrets key subscriptions are sealed with. */
  async function eventsEnv() {
    const made = await makeEnv();
    const ws = await made.env.REGISTRY.get("ws:test-ws");
    const store = new Map<string, string>();
    (made.env as unknown as Record<string, unknown>).REGISTRY = {
      get: async (key: string) => (key === "ws:test-ws" ? ws : (store.get(key) ?? null)),
      put: async (key: string, value: string) => {
        if (key.startsWith("mcpev:")) store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
      list: async ({ prefix }: { prefix: string }) => ({
        keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      }),
    };
    (made.env as unknown as Record<string, unknown>).WORKSPACE_SECRETS_KEY =
      "test-secrets-key-0123456789";
    return { ...made, store };
  }

  const userJwt = () =>
    signOAuthToken({
      sub: "user-1",
      workspace: "test-ws",
      workspaces: ["test-ws"],
      scope: "files:read files:write",
    });

  async function modern(env: Env, token: string, method: string, params: Record<string, unknown>) {
    const response = await app.request(
      "/mcp",
      {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {
                extensions: { "io.modelcontextprotocol/events": {} },
              },
            },
          },
        }),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": method,
          ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
        },
      },
      env,
    );
    return (await response.json()) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string; data?: unknown };
    };
  }

  it("advertises events to a signed-in user on initialize and lists the hold events", async () => {
    const { env } = await eventsEnv();
    const jwt = await userJwt();
    const init = await rpc(
      env,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      },
      jwt,
      "/mcp",
    );
    const body = (await init.json()) as {
      result: { capabilities: { events?: object; extensions?: Record<string, object> } };
    };
    expect(body.result.capabilities.events).toEqual({});
    expect(body.result.capabilities.extensions?.["io.modelcontextprotocol/events"]).toEqual({});

    const list = await rpc(env, { jsonrpc: "2.0", id: 2, method: "events/list" }, jwt, "/mcp");
    const listed = (await list.json()) as {
      result: { events: { name: string; delivery: string[] }[] };
    };
    expect(listed.result.events.map((e) => [e.name, e.delivery])).toEqual([
      ["uploads.file.held", ["webhook"]],
      ["uploads.file.approved", ["webhook"]],
    ]);
  });

  it("does not offer events to a workspace token, which has no user", async () => {
    const { env } = await eventsEnv();
    const list = await rpc(env, { jsonrpc: "2.0", id: 2, method: "events/list" });
    const body = (await list.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32601);
  });

  it("subscribes over the 2026-07-28 protocol after the callback echoes the challenge, then unsubscribes", async () => {
    const { env, store } = await eventsEnv();
    const jwt = await userJwt();
    const discover = await modern(env, jwt, "server/discover", {});
    const capabilities = discover.result?.capabilities as
      | { extensions?: Record<string, unknown> }
      | undefined;
    expect(capabilities?.extensions?.["io.modelcontextprotocol/events"]).toEqual({});

    stubFetchRoutes({});
    const jwks = globalThis.fetch;
    let verification: { headers: Headers; body: string } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === CALLBACK) {
          verification = { headers: new Headers(init?.headers), body: String(init?.body) };
          const { challenge } = JSON.parse(String(init?.body)) as { challenge: string };
          return Response.json({ challenge });
        }
        return jwks(input, init);
      }),
    );

    const params = {
      name: "uploads.file.held",
      arguments: { repo: "acme/web" },
      delivery: { mode: "webhook", url: CALLBACK, secret: SECRET },
      cursor: null,
    };
    const subscribed = await modern(env, jwt, "events/subscribe", params);
    expect(subscribed.error).toBeUndefined();
    expect(subscribed.result).toMatchObject({ cursor: null, truncated: false });
    expect(subscribed.result?.id).toMatch(/^sub_/);
    expect(verification!.headers.get("x-mcp-subscription-id")).toBe(subscribed.result?.id);
    expect(store.size).toBe(1);

    const bad = await modern(env, jwt, "events/subscribe", {
      ...params,
      delivery: { ...params.delivery, url: "http://hooks.example.com/x" },
    });
    expect(bad.error?.code).toBe(-32602);

    const removed = await modern(env, jwt, "events/unsubscribe", {
      name: "uploads.file.held",
      arguments: { repo: "acme/web" },
      delivery: { url: CALLBACK },
    });
    expect(removed.error).toBeUndefined();
    expect(store.size).toBe(0);
  });
});

describe("put with the MCP File Uploads extension", () => {
  const FILES = "io.modelcontextprotocol/files";

  async function filesEnv() {
    const made = await makeEnv();
    const ws = await made.env.REGISTRY.get("ws:test-ws");
    const store = new Map<string, string>();
    (made.env as unknown as Record<string, unknown>).REGISTRY = {
      get: async (key: string, type?: string) => {
        if (key === "ws:test-ws") return ws;
        const value = store.get(key);
        if (value === undefined) return null;
        return type === "json" ? JSON.parse(value) : value;
      },
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
    };
    (made.env as unknown as Record<string, unknown>).WORKSPACE_SECRETS_KEY =
      "test-secrets-key-0123456789";
    return { ...made, store };
  }

  const meta = (files?: object) => ({
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": files ? { extensions: { [FILES]: files } } : {},
  });

  async function call(env: Env, method: string, params: Record<string, unknown>) {
    const response = await app.request(
      "/test-ws/mcp",
      {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": method,
          ...(method === "tools/call" ? { "Mcp-Name": String(params.name) } : {}),
        },
      },
      env,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
  }

  const fileArg = { id: "file-1", name: "shot.png", mimeType: "image/png", size: 11 };

  it("advertises the extension, and lists put's file argument only to clients that declare it", async () => {
    const { env } = await filesEnv();
    const discover = await call(env, "server/discover", { _meta: meta({ upload: {} }) });
    const capabilities = discover.result?.capabilities as { extensions?: Record<string, unknown> };
    expect(capabilities.extensions?.[FILES]).toEqual({ upload: {}, maxInlineBytes: 1048576 });

    const putSchema = async (files?: object) => {
      const listed = await call(env, "tools/list", { _meta: meta(files) });
      const tools = listed.result?.tools as { name: string; inputSchema: any }[];
      return tools.find((t) => t.name === "put")!.inputSchema.properties;
    };
    expect((await putSchema({ upload: {} })).file["x-mcp-file"].maxSize).toBe(100_000_000);
    expect(await putSchema({})).toHaveProperty("file");
    expect(await putSchema()).not.toHaveProperty("file");

    const { env: unsigned } = await makeEnv();
    const plain = await call(unsigned, "server/discover", { _meta: meta({ upload: {} }) });
    const plainCaps = plain.result?.capabilities as { extensions?: Record<string, unknown> };
    expect(plainCaps.extensions?.[FILES]).toBeUndefined();
  });

  it("asks for an upload, takes the bytes, and returns put's result on the retry", async () => {
    const { env, bucket } = await filesEnv();
    const args = { file: fileArg, repo: "acme/web" };
    const first = await call(env, "tools/call", {
      name: "put",
      arguments: args,
      _meta: meta({ upload: {} }),
    });
    expect(first.result?.resultType).toBe("upload_required");
    const [target] = first.result!.uploads as {
      fileId: string;
      url: string;
      headers: Record<string, string>;
      credentials: string;
    }[];
    expect(target).toMatchObject({
      fileId: "file-1",
      headers: { "Content-Type": "image/png" },
      credentials: "omit",
    });
    const requestState = first.result?.requestState as string;
    expect(typeof requestState).toBe("string");
    expect(bucket.store.size).toBe(0);

    // Before the bytes arrive the retry says so.
    const early = await call(env, "tools/call", {
      name: "put",
      arguments: args,
      requestState,
      _meta: meta({ upload: {} }),
    });
    expect(early.result?.isError).toBe(true);

    // The target takes exactly the declared size.
    const { pathname } = new URL(target!.url);
    const tooBig = await app.request(
      pathname,
      { method: "PUT", body: new Uint8Array(12), headers: { "Content-Length": "12" } },
      env,
    );
    expect(tooBig.status).toBe(413);
    const uploaded = await app.request(
      pathname,
      { method: "PUT", body: PNG_BYTES, headers: { "Content-Length": "11" } },
      env,
    );
    expect(uploaded.status).toBe(200);

    const retry = await call(env, "tools/call", {
      name: "put",
      arguments: args,
      requestState,
      _meta: meta({ upload: {} }),
    });
    expect(retry.result?.isError).toBe(false);
    const result = retry.result?.structuredContent as Record<string, string>;
    expect(result.key).toMatch(/^screenshots\/acme-web\/.*shot.*\.png$/);
    expect(result.markdown).toBe(`![shot.png](${result.url})`);
    expect(bucket.store.get(result.key!)?.data).toEqual(PNG_BYTES);

    // The state belongs to these arguments.
    const other = await call(env, "tools/call", {
      name: "put",
      arguments: { ...args, alt: "changed" },
      requestState,
      _meta: meta({ upload: {} }),
    });
    expect(other.result?.isError).toBe(true);
    expect(JSON.stringify(other.result?.content)).toContain("requestState");
  });

  it("uploads inline file.data directly and checks its size and digest", async () => {
    const { env, bucket } = await filesEnv();
    const ok = await call(env, "tools/call", {
      name: "put",
      arguments: { file: { ...fileArg, data: PNG_B64 }, key: "shots/inline.png" },
      _meta: meta({}),
    });
    expect(ok.result?.isError).toBe(false);
    expect(bucket.store.get("shots/inline.png")?.data).toEqual(PNG_BYTES);

    const wrongSize = await call(env, "tools/call", {
      name: "put",
      arguments: { file: { ...fileArg, size: 12, data: PNG_B64 }, key: "shots/a.png" },
      _meta: meta({}),
    });
    expect(wrongSize.result?.isError).toBe(true);
    const wrongDigest = await call(env, "tools/call", {
      name: "put",
      arguments: {
        file: { ...fileArg, data: PNG_B64, digest: { algorithm: "sha-256", value: "nope" } },
        key: "shots/b.png",
      },
      _meta: meta({}),
    });
    expect(wrongDigest.result?.isError).toBe(true);
    expect(bucket.store.has("shots/a.png") || bucket.store.has("shots/b.png")).toBe(false);
  });

  it("explains the alternatives to a client that can't upload out of band", async () => {
    const { env } = await filesEnv();
    const refused = await call(env, "tools/call", {
      name: "put",
      arguments: { file: fileArg },
      _meta: meta({}),
    });
    expect(refused.result?.isError).toBe(true);
    expect(JSON.stringify(refused.result?.content)).toContain("contentBase64");
  });
});

describe("no storage bindings of its own", () => {
  /** What uploads-mcp is deployed with: no D1, KV, R2, Slack, or rate limiter (wrangler.jsonc). */
  function mcpOnly(env: Env): Env {
    const copy = { ...env } as Record<string, unknown>;
    for (const name of [
      "DB",
      "REGISTRY",
      "GITHUB_CACHE",
      "UPLOADS",
      "UPLOADS_DEFAULT",
      "SLACK",
      "WRITE_LIMITER",
    ]) {
      delete copy[name];
    }
    return copy as unknown as Env;
  }

  it("signs in, reads, writes, and takes a ticketed upload through uploads-api alone", async () => {
    const made = await makeEnv({ webOrigin: "https://uploads.test" });
    (made.env as unknown as Record<string, unknown>).WORKSPACE_SECRETS_KEY = "test-secrets-key";
    const env = mcpOnly(made.env);

    const whoami = await callTool(env, "whoami", {});
    expect(whoami.structuredContent).toMatchObject({ ok: true, workspace: "test-ws" });

    const put = await callTool(env, "put", {
      files: [{ filename: "a.png", contentBase64: btoa(String.fromCharCode(...PNG_BYTES)) }],
    });
    expect(put.isError).toBe(false);

    const list = await callTool(env, "list", {});
    expect(list.isError).toBe(false);

    const signed = await callTool(env, "sign_upload_url", { files: [{ filename: "b.png" }] });
    expect(signed.isError).toBe(false);
    const [upload] = (signed.structuredContent as { uploads: { uploadUrl: string }[] }).uploads;
    const response = await app.request(
      new URL(upload!.uploadUrl).pathname,
      { method: "PUT", body: PNG_BYTES, headers: { "Content-Length": String(PNG_BYTES.length) } },
      env,
    );
    expect(response.status).toBe(200);
  });
});
