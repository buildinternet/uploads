/**
 * GitHub App auth for the api worker (spec: .context/267-github-app-titles-design.md).
 * JWT → installation discovery → installation token, each KV-cached in
 * GITHUB_CACHE. Every function degrades to null on failure — callers treat
 * "no token" as "no title", never as an error.
 */

import { b64urlDecode, b64urlEncode } from "./secrets";

/**
 * `env.GITHUB_CACHE.get`, tolerant of a missing binding. GITHUB_CACHE is a
 * core KV binding (uploads#754 item 3) so every deployed worker provisions
 * it, but this module is imported transitively into apps/mcp too (via
 * `@uploads/api/uploader-identity`), and unit tests build minimal envs — a
 * bare `env.GITHUB_CACHE.get(...)` would throw a raw TypeError on `undefined`
 * before ever reaching this module's own try/catch blocks, contradicting its
 * documented "every function degrades to null" contract. Treat a lookup
 * failure the same as a cache miss: fall through to a fresh fetch.
 */
async function cacheGet(env: Env, key: string): Promise<string | null> {
  try {
    return (await env.GITHUB_CACHE?.get(key)) ?? null;
  } catch {
    return null;
  }
}

export interface GithubAppConfig {
  appId: string;
  privateKey: string;
  homeInstallationId: string;
}

/** All-or-nothing read of the App env members; null disables the integration. */
export function githubAppConfig(env: Env): GithubAppConfig | null {
  const appId = env.GITHUB_APP_ID;
  const privateKey = env.GITHUB_APP_PRIVATE_KEY;
  const homeInstallationId = env.GITHUB_APP_HOME_INSTALLATION_ID;
  if (!appId || !privateKey || !homeInstallationId) return null;
  return { appId, privateKey, homeInstallationId };
}

// b64urlDecode accepts plain base64 too (the -/_ swaps no-op, PEM bodies are
// already padded), so one shared codec covers both the JWT parts and the key.
function pemToPkcs8(pem: string): ArrayBuffer {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  return b64urlDecode(body).buffer as ArrayBuffer;
}

/** 10-minute RS256 App JWT, backdated 60s for clock drift. */
export async function appJwt(cfg: GithubAppConfig, nowMs = Date.now()): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8(cfg.privateKey),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const enc = new TextEncoder();
  const now = Math.floor(nowMs / 1000);
  const header = b64urlEncode(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = b64urlEncode(
    enc.encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: cfg.appId })),
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    enc.encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${b64urlEncode(new Uint8Array(signature))}`;
}

/** Standard headers for every GitHub API call this worker makes. */
export function githubHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "user-agent": "uploads.sh",
    "x-github-api-version": "2022-11-28",
  };
}

const INSTALL_TTL = 3600;
const TOKEN_TTL = 3000; // GitHub tokens live 60min; cache 50.

/**
 * Hard deadline on every outbound GitHub call: the titles endpoint awaits
 * these in the request path, so a hanging upstream must abort fast and fall
 * into each caller's existing degrade-to-null handling.
 */
const GITHUB_FETCH_TIMEOUT_MS = 8000;

/** `fetchImpl` with the standard GitHub deadline attached (`timeoutMs` overrides it). */
export function githubFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  timeoutMs: number = GITHUB_FETCH_TIMEOUT_MS,
): Promise<Response> {
  return fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

/**
 * Webhook event types this worker's handler actually reads (see
 * `handleWebhook` in ./github-webhook.ts): `issues`/`pull_request` drive
 * auto-promotion and title-cache invalidation. These are NOT sent unless the
 * App owner ticks them under Settings → Permissions & events → Subscribe to
 * events — unlike `installation`/`installation_repositories`/`ping`, which
 * GitHub always sends regardless of subscription. Issue #293's follow-up:
 * the App shipped with ping green but these two unsubscribed, silently
 * breaking both features.
 */
export const REQUIRED_WEBHOOK_EVENTS = ["issues", "pull_request"] as const;

/**
 * Webhook events that are useful but not load-bearing: `issue_comment`
 * enables bot-comment self-healing (reconciling the managed attachments
 * comment when someone edits/deletes it) but nothing breaks silently without
 * it the way it would for REQUIRED_WEBHOOK_EVENTS. Missing recommended events
 * never flip the health check's `ok` to false — they're surfaced as a
 * separate, non-gating tier (issue #333).
 */
export const RECOMMENDED_WEBHOOK_EVENTS = ["issue_comment"] as const;

/**
 * The App's subscribed webhook events, straight from `GET /app` (App-JWT
 * auth, not installation-token — this is app-level metadata, no installation
 * needed). Returns null on any failure so callers degrade the same way the
 * rest of this module does: "unknown" is never reported as "broken".
 */
export async function appEventSubscriptions(
  cfg: GithubAppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<string[] | null> {
  try {
    const res = await githubFetch(fetchImpl, "https://api.github.com/app", {
      headers: githubHeaders(await appJwt(cfg)),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { events?: unknown };
    if (!Array.isArray(body.events)) return null;
    return body.events.filter((e): e is string => typeof e === "string");
  } catch {
    return null;
  }
}

/**
 * Installation id for `repo` ("owner/name"), or null when the App is not
 * installed there. 404 (not installed) is cached as "none"; transient
 * failures are not cached.
 */
export async function installationForRepo(
  env: Env,
  cfg: GithubAppConfig,
  repo: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number | null> {
  const key = `ghinst:${repo}`;
  const cached = await cacheGet(env, key);
  if (cached !== null) return cached === "none" ? null : Number(cached);
  try {
    const res = await githubFetch(fetchImpl, `https://api.github.com/repos/${repo}/installation`, {
      headers: githubHeaders(await appJwt(cfg)),
    });
    if (res.status === 404) {
      await env.GITHUB_CACHE.put(key, "none", { expirationTtl: INSTALL_TTL });
      return null;
    }
    if (!res.ok) return null;
    const body = (await res.json()) as { id?: number };
    if (typeof body.id !== "number") return null;
    await env.GITHUB_CACHE.put(key, String(body.id), { expirationTtl: INSTALL_TTL });
    return body.id;
  } catch {
    return null;
  }
}

/** Login-shaped guard before interpolating into a GitHub API path segment. */
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/**
 * Repo-shaped guard before interpolating into a GitHub API path segment —
 * same grammar the route handlers validate on the way in (e.g.
 * `routes/github-comment.ts`'s `REPO_RE`), repeated here as defense in depth
 * since this function is a shared library call, not just reachable from
 * already-validated route bodies.
 */
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/**
 * `login`'s collaborator permission on `repo` ("admin" | "write" | "maintain"
 * | "read" | "triage" | "none"), or `null` when it can't be determined (App
 * not installed, no installation token, non-collaborator lookup failure, a
 * malformed login, or a malformed repo). Used only for the claim-authorization
 * gate (issue #297, `github-claim-authz.ts`) — this is GitHub's own
 * authorization data, not anything self-reported by the calling workspace.
 */
export async function collaboratorPermission(
  env: Env,
  cfg: GithubAppConfig,
  installationId: number,
  repo: string,
  login: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  if (!REPO_RE.test(repo) || !LOGIN_RE.test(login)) return null;
  const token = await installationToken(env, cfg, installationId, fetchImpl);
  if (!token) return null;
  try {
    const res = await githubFetch(
      fetchImpl,
      `https://api.github.com/repos/${repo}/collaborators/${login}/permission`,
      { headers: githubHeaders(token) },
    );
    if (!res.ok) {
      console.warn(
        JSON.stringify({
          message: "collaborator permission lookup failed",
          repo,
          login,
          status: res.status,
        }),
      );
      return null;
    }
    const body = (await res.json().catch(() => null)) as { permission?: unknown } | null;
    return typeof body?.permission === "string" ? body.permission : null;
  } catch {
    return null;
  }
}

/**
 * PR/issue actor cache TTL — deliberately short: assignees and requested
 * reviewers change mid-review, and a stale allow/deny either lets one extra
 * comment through or (in log-only mode) misreports — 60s bounds both.
 */
const PR_ACTORS_TTL = 60;

/**
 * Numeric GitHub user ids of the actors on `repo`'s PR/issue `num`: the
 * author, assignees, and (pulls only) requested reviewers. `null` when the
 * list can't be determined (no installation token, API failure, malformed
 * input) — callers must treat null as "unknown", never as "empty" (issue
 * #297 actor-on-PR gate: a lookup failure must skip the check, not decline).
 * Cached in GITHUB_CACHE under `pr-actors:{kind}:{repo}:{num}`.
 */
export async function fetchPrActors(
  env: Env,
  cfg: GithubAppConfig,
  installationId: number,
  repo: string,
  kind: "pull" | "issues",
  num: number,
  fetchImpl: typeof fetch = fetch,
): Promise<number[] | null> {
  if (!REPO_RE.test(repo) || !Number.isSafeInteger(num) || num < 1) return null;
  const key = `pr-actors:${kind}:${repo}:${num}`;
  const cached = await cacheGet(env, key);
  if (cached !== null) {
    try {
      const ids = JSON.parse(cached) as unknown;
      if (Array.isArray(ids) && ids.every((id) => typeof id === "number")) return ids;
    } catch {
      // Unparseable cache entry — fall through to a fresh fetch.
    }
  }
  const token = await installationToken(env, cfg, installationId, fetchImpl);
  if (!token) return null;
  try {
    const path = kind === "pull" ? "pulls" : "issues";
    const res = await githubFetch(
      fetchImpl,
      `https://api.github.com/repos/${repo}/${path}/${num}`,
      {
        headers: githubHeaders(token),
      },
    );
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as {
      user?: { id?: unknown };
      assignees?: { id?: unknown }[];
      requested_reviewers?: { id?: unknown }[];
    } | null;
    if (!body) return null;
    const ids = new Set<number>();
    // Safe integers only — an unsafe id would round and could collide with a
    // different (also-rounded) id at comparison time. Same rule as
    // resolveUploaderAccountId, so both sides of the gate agree.
    if (Number.isSafeInteger(body.user?.id)) ids.add(body.user!.id as number);
    for (const list of [body.assignees, body.requested_reviewers]) {
      if (!Array.isArray(list)) continue;
      for (const actor of list) if (Number.isSafeInteger(actor?.id)) ids.add(actor.id as number);
    }
    const actors = [...ids];
    await env.GITHUB_CACHE.put(key, JSON.stringify(actors), { expirationTtl: PR_ACTORS_TTL });
    return actors;
  } catch {
    return null;
  }
}

/**
 * Short-lived installation token, KV-cached below its 60-minute life. Tokens
 * are read-only (App permissions) and expire server-side, so KV storage is an
 * accepted trade-off (spec §Components).
 */
export async function installationToken(
  env: Env,
  cfg: GithubAppConfig,
  installationId: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const key = `ghtok:${installationId}`;
  const cached = await cacheGet(env, key);
  if (cached !== null) return cached;
  try {
    const res = await githubFetch(
      fetchImpl,
      `https://api.github.com/app/installations/${installationId}/access_tokens`,
      { method: "POST", headers: githubHeaders(await appJwt(cfg)) },
    );
    if (res.status !== 201) return null;
    const body = (await res.json()) as { token?: string };
    if (typeof body.token !== "string") return null;
    await env.GITHUB_CACHE.put(key, body.token, { expirationTtl: TOKEN_TTL });
    return body.token;
  } catch {
    return null;
  }
}

/** What GitHub reports about one App installation: who owns it and what it granted. */
export interface InstallationInfo {
  account: string;
  /** "Organization" or "User". */
  accountType: string;
  /** Granted permissions only, e.g. `{ checks: "write", single_file: "read" }`. */
  permissions: Record<string, string>;
}

/** KV key for `installationInfo`. Cleared by the `installation` webhook (new permissions accepted). */
export function installationInfoKey(installationId: number | string): string {
  return `ghinstinfo:${installationId}`;
}

/**
 * The installation's account and granted permissions (`GET /app/installations/:id`),
 * KV-cached like the token. Null when it can't be read; callers then behave as
 * before and let GitHub answer.
 */
export async function installationInfo(
  env: Env,
  cfg: GithubAppConfig,
  installationId: number,
  fetchImpl: typeof fetch = fetch,
): Promise<InstallationInfo | null> {
  const key = installationInfoKey(installationId);
  try {
    const cached = (await env.GITHUB_CACHE.get(key, "json")) as InstallationInfo | null;
    if (cached) return cached;
  } catch {
    // Fall through to GitHub.
  }
  try {
    const res = await githubFetch(
      fetchImpl,
      `https://api.github.com/app/installations/${installationId}`,
      { headers: githubHeaders(await appJwt(cfg)) },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as {
      account?: { login?: unknown; type?: unknown };
      permissions?: unknown;
    };
    if (typeof body.account?.login !== "string") return null;
    const permissions: Record<string, string> = {};
    if (body.permissions && typeof body.permissions === "object") {
      for (const [name, level] of Object.entries(body.permissions)) {
        if (typeof level === "string") permissions[name] = level;
      }
    }
    const info: InstallationInfo = {
      account: body.account.login,
      accountType: typeof body.account.type === "string" ? body.account.type : "User",
      permissions,
    };
    await env.GITHUB_CACHE.put(key, JSON.stringify(info), { expirationTtl: TOKEN_TTL }).catch(
      () => {},
    );
    return info;
  } catch {
    return null;
  }
}

/**
 * Permissions added after the first installs. GitHub holds them on an older
 * installation until its owner approves them.
 */
export type OptionalAppPermission = "checks" | "single_file";

/** Whether `permissions` covers `need` (write implies read; full contents covers a single file). */
export function hasAppPermission(
  permissions: Record<string, string>,
  need: OptionalAppPermission,
): boolean {
  if (need === "checks") return permissions.checks === "write";
  return permissions.single_file !== undefined || permissions.contents !== undefined;
}

/** The optional permissions this installation still has to approve. */
export function missingAppPermissions(
  permissions: Record<string, string>,
): OptionalAppPermission[] {
  return (["checks", "single_file"] as const).filter((p) => !hasAppPermission(permissions, p));
}

/** Where the installation's owner reviews (and approves) its permissions. */
export function installationSettingsUrl(info: InstallationInfo, installationId: number): string {
  return info.accountType === "Organization"
    ? `https://github.com/organizations/${info.account}/settings/installations/${installationId}`
    : `https://github.com/settings/installations/${installationId}`;
}

/** An installation token for `repo`, or null without the App or an installation. */
export async function repoInstallationToken(
  env: Env,
  repo: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const cfg = githubAppConfig(env);
  if (!cfg) return null;
  const installId = await installationForRepo(env, cfg, repo, fetchImpl);
  if (installId === null) return null;
  return installationToken(env, cfg, installId, fetchImpl);
}

/**
 * Repo visibility cache TTL — private/public is rare to flip, but not never
 * (issue #631's private-attachment-prefix decision hinges on it), so 600s
 * bounds staleness without hammering the API on every attachment resolve.
 */
const REPO_PRIVACY_TTL = 600;

/**
 * Whether `repo` ("owner/name") is private, or `null` when it can't be
 * determined (no installation token, API failure). Cached in GITHUB_CACHE
 * under `ghpriv:{repo}` as `"1"`/`"0"`.
 */
export async function repoIsPrivate(
  env: Env,
  cfg: GithubAppConfig,
  installationId: number,
  repo: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean | null> {
  if (!REPO_RE.test(repo)) return null;
  const key = `ghpriv:${repo}`;
  const cached = await cacheGet(env, key);
  if (cached !== null) return cached === "1";
  const token = await installationToken(env, cfg, installationId, fetchImpl);
  if (!token) return null;
  try {
    const res = await githubFetch(fetchImpl, `https://api.github.com/repos/${repo}`, {
      headers: githubHeaders(token),
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { private?: unknown } | null;
    if (typeof body?.private !== "boolean") return null;
    await env.GITHUB_CACHE.put(key, body.private ? "1" : "0", {
      expirationTtl: REPO_PRIVACY_TTL,
    });
    return body.private;
  } catch {
    return null;
  }
}

/**
 * Write-through for `repoIsPrivate`'s cache from webhook payloads (which
 * already carry `repository.private`) — same key/TTL, so a webhook can prime
 * the cache without an extra API round trip.
 */
export async function cacheRepoPrivacy(env: Env, repo: string, isPrivate: boolean): Promise<void> {
  if (!REPO_RE.test(repo)) return;
  const key = `ghpriv:${repo}`;
  const value = isPrivate ? "1" : "0";
  // KV allows about one write per second per key, and a burst of webhooks
  // for one repo all carry the same visibility. Skip the write when the
  // cache already agrees; the entry still expires on its own TTL.
  if ((await cacheGet(env, key)) === value) return;
  await env.GITHUB_CACHE.put(key, value, { expirationTtl: REPO_PRIVACY_TTL });
}

/** PR head-ref cache TTL — a PR's head ref never changes once opened. */
const PR_HEAD_TTL = 3600;

/**
 * Lowercased head branch name for `repo`'s PR `num`, or `null` when it can't
 * be determined (no installation token, API failure). Cached in
 * GITHUB_CACHE under `prhead:{repo}#{num}`.
 */
export async function prHeadBranch(
  env: Env,
  cfg: GithubAppConfig,
  installationId: number,
  repo: string,
  num: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  if (!REPO_RE.test(repo) || !Number.isSafeInteger(num) || num < 1) return null;
  const key = `prhead:${repo}#${num}`;
  const cached = await cacheGet(env, key);
  if (cached !== null) return cached;
  const token = await installationToken(env, cfg, installationId, fetchImpl);
  if (!token) return null;
  try {
    const res = await githubFetch(fetchImpl, `https://api.github.com/repos/${repo}/pulls/${num}`, {
      headers: githubHeaders(token),
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { head?: { ref?: unknown } } | null;
    if (typeof body?.head?.ref !== "string") return null;
    const ref = body.head.ref.toLowerCase();
    // An empty/whitespace ref must fail like a missing one — otherwise `""`
    // flows into `resolveGhKeyContext` as a real branch name and silently
    // shares the repo-level "" sentinel used for issues/branch-less calls.
    if (ref.trim() === "") return null;
    await env.GITHUB_CACHE.put(key, ref, { expirationTtl: PR_HEAD_TTL });
    return ref;
  } catch {
    return null;
  }
}
