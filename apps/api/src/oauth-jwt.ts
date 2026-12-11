/**
 * Resource-server verification of OAuth 2.1 access tokens minted by the
 * uploads-auth authorization server (issue #224). Shared by uploads-mcp,
 * which verifies the caller's token, and uploads-api, which verifies the same
 * token when uploads-mcp relays it over the `API` service binding. Verifies JWTs locally with
 * `jose` against the AS's public JWKS, cached in-isolate for a few minutes.
 * The JWKS document is fetched over the `AUTH` service binding when present
 * (production/preview — a direct call to uploads-auth, edge-independent and
 * skipping the web `/api/auth` proxy; see {@link jwksFetcherFor}) and over
 * plain `fetch` as a local-dev fallback.
 *
 * Token shape (see docs/superpowers/specs/2026-07-17-oauth-authorization-server-design.md):
 * issuer `${AUTH_ORIGIN}/api/auth`, `workspace` (primary slug, or null for a
 * user with none) and `workspaces` (all slugs) custom claims, and scopes in
 * the standard `scope` claim — handled defensively in case better-auth's
 * oauth-provider emits a `scopes` array instead (unverified at write time).
 */
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";

import { FILE_SCOPES, type FileScope } from "./file-scopes";

export { FILE_SCOPES, type FileScope };

/**
 * Audiences of the hosted MCP resource (apps/mcp). uploads-mcp verifies
 * caller tokens against these, and uploads-api accepts the same tokens when
 * uploads-mcp relays them over its `API` service binding
 * (`dual-workspace-auth.ts`), so both workers read this one list.
 */
export const MCP_OAUTH_AUDIENCES = [
  "https://agents.uploads.sh/mcp",
  "https://agents.uploads.sh",
  "https://mcp.uploads.sh/mcp",
  "https://mcp.uploads.sh",
];

const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;

type JwksCache = { jwks: JSONWebKeySet; expiresAt: number };
let jwksCache: JwksCache | null = null;

/** Test-only: drop the per-isolate JWKS cache so a fresh fetcher re-resolves. */
export function resetOAuthJwksCacheForTests(): void {
  jwksCache = null;
}

/** Fetches a JWKS document from a URL. Overridable in tests to avoid network. */
export type JwksFetcher = (jwksUrl: string) => Promise<JSONWebKeySet>;

/** Validate + parse a JWKS response, shared by the HTTP and binding fetchers. */
async function readJwks(res: Response): Promise<JSONWebKeySet> {
  if (!res.ok) throw new Error(`jwks fetch failed: ${res.status}`);
  const body = (await res.json()) as JSONWebKeySet;
  if (!body || !Array.isArray(body.keys)) throw new Error("malformed jwks document");
  return body;
}

const defaultJwksFetcher: JwksFetcher = async (jwksUrl) => readJwks(await fetch(jwksUrl));

/** Direct binding origin for uploads-auth; the service binding ignores the host and routes by path (matches apps/api's `AUTH_INTERNAL_ORIGIN`). */
const AUTH_INTERNAL_ORIGIN = "https://auth.internal";

/** Narrow shape {@link jwksFetcherFor} needs — the optional `AUTH` service binding. */
export interface JwksFetchEnv {
  AUTH?: Fetcher;
}

/**
 * The JWKS fetcher to verify OAuth tokens with: prefer the `AUTH` service
 * binding (production/preview) so the fetch is a direct worker-to-worker call
 * to uploads-auth — it never leaves the account, so token verification is
 * immune to public-edge WAF/bot rules and edge incidents, and it skips the
 * web `/api/auth` proxy hop (the default issuer origin is `uploads.sh`). Falls
 * back to plain `fetch` against the public JWKS URL when the binding is absent
 * (local dev / `wrangler dev` without the sibling worker). Mirrors the
 * binding-else-HTTP pattern in apps/web's api-proxy.ts and #999.
 */
export function jwksFetcherFor(env: JwksFetchEnv): JwksFetcher {
  const auth = env.AUTH;
  if (!auth) return defaultJwksFetcher;
  return async (jwksUrl) => {
    // Keep the path (`/api/auth/jwks`), swap the host for the internal alias so
    // the binding routes straight to the auth worker rather than the web proxy.
    const target = new URL(new URL(jwksUrl).pathname, AUTH_INTERNAL_ORIGIN).href;
    return readJwks(await auth.fetch(target));
  };
}

async function loadJwks(jwksUrl: string, fetcher: JwksFetcher): Promise<JSONWebKeySet | null> {
  const now = Date.now();
  if (jwksCache && now < jwksCache.expiresAt) return jwksCache.jwks;
  try {
    const jwks = await fetcher(jwksUrl);
    jwksCache = { jwks, expiresAt: now + JWKS_CACHE_TTL_MS };
    return jwks;
  } catch {
    return null;
  }
}

/**
 * Cheap routing check: does the credential look like a compact JWS (three
 * non-empty base64url segments)? `up_<workspace>_…` tokens never match (no
 * dots), so this decides the auth lane without validating the token.
 */
export function isJwtShaped(raw: string): boolean {
  const parts = raw.split(".");
  if (parts.length !== 3) return false;
  return parts.every((p) => p.length > 0 && /^[A-Za-z0-9_-]+$/.test(p));
}

/**
 * Extract FILE_SCOPES-ladder scopes from a verified payload. The AS emits a
 * space-delimited `scope` string per RFC 6749, but better-auth's
 * oauth-provider plugin behavior for `scope` vs. an array `scopes` claim
 * wasn't independently confirmed against a running 1.6.23 instance at write
 * time, so both shapes are read defensively; unknown scope strings are
 * dropped rather than passed through.
 */
export function extractFileScopes(payload: JWTPayload): FileScope[] {
  const record = payload as Record<string, unknown>;
  const raw = record.scope ?? record.scopes;
  let tokens: string[];
  if (typeof raw === "string") {
    tokens = raw.split(/\s+/).filter(Boolean);
  } else if (Array.isArray(raw)) {
    tokens = raw.filter((s): s is string => typeof s === "string");
  } else {
    tokens = [];
  }
  const seen = new Set<FileScope>();
  for (const t of tokens) {
    if ((FILE_SCOPES as readonly string[]).includes(t)) seen.add(t as FileScope);
  }
  return [...seen];
}

/** `workspace` (primary slug or null) and `workspaces` (all slugs) custom claims. */
function extractWorkspaceClaims(payload: JWTPayload): {
  workspace: string | null;
  workspaces: string[];
} {
  const record = payload as Record<string, unknown>;
  const workspace = typeof record.workspace === "string" ? record.workspace : null;
  const workspaces = Array.isArray(record.workspaces)
    ? record.workspaces.filter((w): w is string => typeof w === "string")
    : [];
  return { workspace, workspaces };
}

/** A successfully verified OAuth access token, projected to what MCP auth needs. */
export interface VerifiedOAuthToken {
  /** Primary workspace slug, or null when the user has no workspace yet. */
  workspace: string | null;
  /** All workspace slugs the token's user belongs to. */
  workspaces: string[];
  /** FILE_SCOPES-ladder scopes carried by the token. */
  scopes: FileScope[];
  /** The full verified payload, for callers that need other claims. */
  raw: JWTPayload;
}

export interface OAuthJwtConfig {
  /**
   * Expected `iss` — `${AUTH_ORIGIN}/api/auth`. jose does an exact match, or
   * accepts any value when an array is passed (a general capability; the #731
   * phase-C dual-issuer window that used it was retired in phase E).
   */
  issuer: string | string[];
  /** Acceptable `aud` values — this resource's canonical URIs. */
  audience: string[];
  /** JWKS endpoint. Defaults to `${primary issuer origin}/api/auth/jwks`. */
  jwksUrl?: string;
  /** Test seam: skip the network fetch and cache, verify against this fetcher. */
  jwksFetcher?: JwksFetcher;
}

/**
 * JWKS lives at the (primary) issuer's origin. When an array is passed the
 * first entry is treated as primary.
 */
function defaultJwksUrl(issuer: string | string[]): string {
  const primary = Array.isArray(issuer) ? issuer[0] : issuer;
  return new URL("/api/auth/jwks", primary).href;
}

/**
 * Verify an OAuth access-token JWT against the AS JWKS. Checks signature,
 * `iss`, `aud` (any of the configured audiences), and `exp` (jose enforces
 * expiry). Returns the projected token on success, `null` on ANY failure —
 * callers treat null exactly like an invalid opaque token. Never throws.
 */
export async function verifyOAuthJwt(
  token: string,
  config: OAuthJwtConfig,
): Promise<VerifiedOAuthToken | null> {
  try {
    const jwksUrl = config.jwksUrl ?? defaultJwksUrl(config.issuer);
    const fetcher = config.jwksFetcher ?? defaultJwksFetcher;
    const jwks = await loadJwks(jwksUrl, fetcher);
    if (!jwks) return null;
    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
      issuer: config.issuer,
      audience: config.audience,
    });
    const { workspace, workspaces } = extractWorkspaceClaims(payload);
    return {
      workspace,
      workspaces,
      scopes: extractFileScopes(payload),
      raw: payload,
    };
  } catch {
    return null;
  }
}
