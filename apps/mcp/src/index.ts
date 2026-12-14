/**
 * Remote MCP server for uploads.sh — a standalone worker on agents.uploads.sh (alternate: mcp.uploads.sh).
 *
 * Stateless MCP Streamable HTTP: each POST carries one JSON-RPC message and
 * gets its response (or 202 for notifications) in the same HTTP exchange. No
 * sessions and no SSE stream — spec-compliant for a stateless server, so
 * GET/DELETE on the endpoint are 405. Auth is the REST API's per-workspace
 * bearer-token middleware; the protocol core is the CLI package's
 * `createMcpServer`, shared verbatim.
 */
import { UploadsError } from "@buildinternet/uploads";
import {
  createMcpServer,
  MCP_SERVER_DISPLAY,
  MCP_SERVER_ICONS,
  type McpServer,
} from "@buildinternet/uploads/mcp";
import {
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import type { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import {
  AppError,
  ForbiddenError,
  isAppError,
  MethodNotAllowedError,
  NotFoundError,
  PayloadTooLargeError,
  UnauthorizedError,
  ValidationError,
} from "@uploads/errors";
import { reportHandledError } from "@uploads/observability";
import { setIssueContext } from "@uploads/observability/issues";
import type { FileScope } from "@uploads/api/workspace";
import type { UploaderIdentity } from "@uploads/api/uploader-identity";
import type { StreamedBody } from "@uploads/api/files";
import { DEFAULT_MAX_UPLOAD_BYTES } from "@uploads/api/guards";
import { mcpClientInfo, type ClientInfo } from "@uploads/api/client-activity";
import { protectedResourceMetadata, requestOrigin } from "@uploads/api/well-known";
import { Hono, type Context, type Next } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { version as uploadsVersion } from "../../../packages/uploads/package.json";
import { createRemoteTools, runTicketedPut } from "./tools";
import { canSignUploadTickets, verifyUploadTicket } from "./upload-ticket";
import { FILES_CAPABILITY, FILES_EXTENSION_ID, requestMayUseFiles } from "./file-uploads";
import { fetchSession, type McpSession, type WorkspacePolicy } from "./session";
import {
  MCP_OAUTH_AUDIENCES,
  invalidTokenChallenge,
  isJwtShaped,
  jwksFetcherFor,
  missingTokenChallenge,
  wwwAuthenticateChallenge,
  verifyOAuthJwt,
} from "./oauth";
import { ROBOTS_TXT } from "./robots";
import { registerStagedMediaResource, withStagedMediaApp } from "./staged-media-ui";
import { traceTools } from "./tool-spans";
import { loadSkills } from "./skills";
import { attachEvents } from "./events";
import { workspaceApi, type WorkspaceApi } from "./api-client";
import type { EventsPrincipal } from "@uploads/api/mcp-events";

/**
 * Both prod hostnames this worker answers on (see wrangler.jsonc routes) are
 * accepted as `aud`, in `/mcp` and origin form. Generic clients copy the
 * origin into authorize `resource=` (RFC 8707); the AS mints `aud` from
 * that. Mirrored into the AS's `oauthResources()` list — keep both in
 * lockstep. A JWT minted against any of these works on either route.
 * uploads-api reads the same list to accept relayed tokens.
 */
const OAUTH_AUDIENCES = MCP_OAUTH_AUDIENCES;

/** Request context, set by the auth middleware from uploads-api's session answer. */
type McpVars = {
  Bindings: Env;
  Variables: {
    workspace: WorkspacePolicy;
    workspaceName: string;
    /** `/mcp` OAuth only: every workspace the token lists. */
    workspaceChoices?: string[];
    /** `/mcp` with a user's credential: calls may route by repo to a collaborator workspace. */
    repoRouting?: boolean;
    authScopes: FileScope[];
    uploaderIdentity: UploaderIdentity;
  };
};

function applySession(c: Context<McpVars>, session: McpSession): void {
  c.set("workspace", session.policy);
  c.set("workspaceName", session.workspace);
  c.set("authScopes", session.scopes);
  c.set("uploaderIdentity", session.uploader);
  setIssueContext({
    userId: session.uploader.kind === "user" ? session.uploader.userId : null,
    workspace: session.workspace,
  });
}

/**
 * The JSON Schema validator for `createMcpServer`'s tool registration. Built
 * once at module scope — it's stateless config, not per-request state — and
 * MUST be the `@cfworker/json-schema`-backed provider: the Ajv provider
 * compiles schemas with `new Function` at runtime, which workerd rejects (see
 * packages/uploads/src/mcp/server.ts's module doc and the design doc's
 * "JSON Schema validator is injected per runtime" section).
 */
const validator = new CfWorkerJsonSchemaValidator();

function authOriginOf(env: Env): string {
  // #731 phase C: falls back to the WEB origin (issuer now lives at
  // uploads.sh/api/auth) — kept in lockstep with the AUTH_ORIGIN var in
  // wrangler.jsonc.
  return (env.AUTH_ORIGIN || "https://uploads.sh").replace(/\/+$/, "");
}

function bearerFrom(header: string | undefined): string {
  // RFC 9110 §11.1: auth scheme names are case-insensitive.
  return header?.match(/^Bearer +(.+)$/i)?.[1] ?? "";
}

/** Actionable 403 for a token whose user has no workspace yet (`workspace: null`). */
function noWorkspaceError(): ForbiddenError {
  return new ForbiddenError(
    "This account has no workspace yet. Create one at https://uploads.sh, then reconnect.",
    { code: "workspace_required" },
  );
}

/**
 * Verifies a JWT-shaped bearer against the AS JWKS and, on success, sets the
 * same context vars `tokenWorkspaceAuth`/`workspaceAuth` set (workspace
 * record, name, scopes) so downstream tool handlers don't need to know which
 * auth lane ran. `pathWorkspace` is set only for the `/:workspace/mcp` route,
 * where the token must additionally list that workspace in its `workspaces`
 * claim — otherwise this is the token-inferred `/mcp` route, which uses the
 * token's primary `workspace` claim.
 */
async function oauthAuth(
  c: Context<McpVars>,
  token: string,
  pathWorkspace: string | undefined,
): Promise<Response | null> {
  const currentIssuer = `${authOriginOf(c.env)}/api/auth`;
  const verified = await verifyOAuthJwt(token, {
    // #731 phase E: the pre-flip `auth.uploads.sh/api/auth` issuer is no longer
    // accepted. Legacy access tokens (bounded ~1h expiry) have long since aged
    // out since the phase-C flip; a client presenting a stale one gets a 401,
    // re-discovers the current issuer via RFC 9728, and re-authorizes.
    issuer: currentIssuer,
    audience: OAUTH_AUDIENCES,
    // Fetch the AS JWKS over the AUTH service binding (direct to uploads-auth,
    // edge-independent) when present; plain fetch in local dev.
    jwksFetcher: jwksFetcherFor(c.env),
  });
  if (!verified) return invalidTokenChallenge(c.req.url);

  const workspaceName = pathWorkspace ?? verified.workspace ?? undefined;
  if (pathWorkspace) {
    // Path-based route: the presented JWT must grant access to THIS workspace.
    // A uniform 401 (not the invalid_token challenge, which is only for a bad
    // credential) — mirrors the existing up_ token behavior for a workspace
    // mismatch (see mcp.test.ts "rejects the same token against a different
    // workspace path").
    if (!verified.workspaces.includes(pathWorkspace)) throw new UnauthorizedError();
  } else if (verified.workspace === null) {
    throw noWorkspaceError();
  }

  if (!workspaceName) throw new UnauthorizedError();
  // uploads-api verifies the token again and answers the workspace's
  // policy; a workspace deleted since issuance is its 401.
  applySession(
    c,
    await fetchSession(c.env.API, `Bearer ${token}`, workspaceName, await clientInfoOf(c)),
  );
  // `/mcp` only: calls may move to any workspace the token lists. The
  // `/:workspace/mcp` route stays pinned to its path.
  if (!pathWorkspace) {
    const choices = [...new Set([workspaceName, ...verified.workspaces])];
    if (choices.length > 1) c.set("workspaceChoices", choices);
  }
  return null;
}

/** POST /mcp: JWT-shaped bearer → OAuth verification; everything else → the existing up_ token path. */
async function mcpBearerAuth(c: Context<McpVars>, next: Next): Promise<Response | void> {
  const token = bearerFrom(c.req.header("Authorization"));
  // No credential at all → 401 with the RFC 9728 discovery challenge; MCP
  // clients start the OAuth flow from this response's `resource_metadata`.
  if (!token) return missingTokenChallenge(c.req.url);
  if (isJwtShaped(token)) {
    const response = await oauthAuth(c, token, undefined);
    if (response) return response;
    allowRepoRouting(c);
    return next();
  }
  let session: McpSession;
  try {
    session = await fetchSession(c.env.API, `Bearer ${token}`, undefined, await clientInfoOf(c));
  } catch (err) {
    if (isAppError(err) && err.status === 401) return invalidApiTokenChallenge(c, err);
    throw err;
  }
  applySession(c, session);
  allowRepoRouting(c);
  return next();
}

/**
 * `/mcp` with a plain API token (`up_`/`upk_`/`ups_`) that uploads-api
 * rejected. The token names its own workspace here, so a 401 means the
 * credential itself is bad (unknown, revoked, expired, or its workspace is
 * gone). Keep uploads-api's error body (it says when a token expired) and add
 * the same RFC 9728 `invalid_token` challenge the OAuth path sends, so an MCP
 * client can find the authorization server and sign in again instead of
 * retrying the dead token.
 */
function invalidApiTokenChallenge(c: Context<McpVars>, err: AppError): Response {
  return c.json(err.toWire(), 401, {
    "WWW-Authenticate": wwwAuthenticateChallenge(c.req.url),
  });
}

/**
 * `/mcp` only: a user's calls may move by `repo` to a workspace they can
 * upload to as a GitHub collaborator. Service tokens stay in their workspace.
 */
function allowRepoRouting(c: Context<McpVars>): void {
  if (c.get("uploaderIdentity")?.kind === "user") c.set("repoRouting", true);
}

/** /:workspace/mcp: JWT-shaped bearer → OAuth verification scoped to the path workspace; everything else → the existing up_ token path. */
async function workspacePathAuth(c: Context<McpVars>, next: Next): Promise<Response | void> {
  const token = bearerFrom(c.req.header("Authorization"));
  if (isJwtShaped(token)) {
    const response = await oauthAuth(c, token, c.req.param("workspace"));
    if (response) return response;
    return next();
  }
  if (!token) throw new UnauthorizedError();
  applySession(
    c,
    await fetchSession(
      c.env.API,
      `Bearer ${token}`,
      c.req.param("workspace"),
      await clientInfoOf(c),
    ),
  );
  return next();
}

/** Builds a fresh server for this request — same tool catalog for both eras, so they can't drift. */
function buildServer(
  c: Context<McpVars>,
  skills: SkillsExtension | undefined,
  events: EventsPrincipal | null,
  fileUploads: FileUploadsMode,
): McpServer {
  const server = createMcpServer({
    // Advertise the published CLI version (the MCP Registry listing), not
    // this worker's private package.json, which is inert.
    serverInfo: { name: "uploads-mcp", version: uploadsVersion, ...MCP_SERVER_DISPLAY },
    tools: traceTools(
      withStagedMediaApp(
        createRemoteTools({
          env: c.env,
          workspace: c.get("workspace"),
          workspaceName: c.get("workspaceName"),
          workspaceChoices: c.get("workspaceChoices"),
          repoRouting: c.get("repoRouting"),
          authScopes: c.get("authScopes"),
          uploaderIdentity: c.get("uploaderIdentity") ?? { kind: "none" },
          resourceMetadataUrl: `${requestOrigin(c.req.url)}/.well-known/oauth-protected-resource`,
          apiAuthorization: apiAuthorizationFor(bearerFrom(c.req.header("Authorization"))),
          fileUploads: fileUploads === "list",
        }),
        c.get("authScopes").includes("files:read"),
      ),
    ),
    validator,
  });
  if (c.get("authScopes").includes("files:read")) registerStagedMediaResource(server);
  skills?.attach(server);
  if (events) {
    attachEvents(
      server,
      workspaceApi({
        api: c.env.API,
        authorization: apiAuthorizationFor(bearerFrom(c.req.header("Authorization"))),
        workspaceName: c.get("workspaceName"),
        resourceMetadataUrl: `${requestOrigin(c.req.url)}/.well-known/oauth-protected-resource`,
      }),
    );
  }
  if (fileUploads !== "off") {
    server.server.registerCapabilities({ extensions: { [FILES_EXTENSION_ID]: FILES_CAPABILITY } });
  }
  return server;
}

/**
 * MCP File Uploads (`file-uploads.ts`) for this request: `off` without
 * signing keys or files:write; otherwise always advertised, and `put` lists
 * its `file` argument (`list`) only when the client may use it.
 */
type FileUploadsMode = "off" | "advertise" | "list";

async function fileUploadsMode(c: Context<McpVars>): Promise<FileUploadsMode> {
  if (!canSignUploadTickets(c.env) || !c.get("authScopes").includes("files:write")) return "off";
  return (await requestMayUseFiles(c.req.raw)) ? "list" : "advertise";
}

/** uploads-api as the ticket's minting credential (`dualWorkspaceAuth`'s ticket lane). */
function ticketApi(env: Env, workspaceName: string, ticket: string): WorkspaceApi {
  return workspaceApi({
    api: env.API,
    authorization: `Ticket ${ticket}`,
    workspaceName,
    resourceMetadataUrl: "",
  });
}

/**
 * The events principal when MCP Events apply to this request: a signed-in
 * user with `files:read`. Webhook subscriptions need a principal (SEP-3415).
 */
function eventsPrincipal(c: Context<McpVars>): EventsPrincipal | null {
  const identity = c.get("uploaderIdentity");
  if (identity?.kind !== "user" || !c.get("authScopes").includes("files:read")) return null;
  return { workspace: c.get("workspaceName"), userId: identity.userId };
}

/**
 * The SDK defaults this to 4 MiB. `put` inlines file bytes as base64, and
 * Cloudflare already accepts a 100 MB request on this zone.
 */
const MCP_MAX_REQUEST_BODY_BYTES = 100_000_000;

/**
 * Routes the two protocol eras explicitly rather than leaning on
 * `createMcpHandler`'s own legacy fallback, because that fallback constructs
 * its transport without `enableJsonResponse` and answers with an SSE stream
 * whenever the caller's `Accept` header permits one. Every existing
 * agents.uploads.sh caller receives plain JSON today, and this migration must
 * not silently change their wire shape — so the legacy leg is hand-wired to
 * be byte-identical to the pre-SDK behavior, while `legacy: "reject"` on the
 * modern leg is an unreachable safety net (isLegacyRequest already claimed
 * anything that would hit it).
 */
async function handleMcp(c: Context<McpVars>): Promise<Response> {
  const skills = await loadSkills();
  const events = eventsPrincipal(c);
  const fileUploads = await fileUploadsMode(c);
  if (
    await isLegacyRequest(c.req.raw, undefined, {
      maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
    })
  ) {
    const server = buildServer(c, skills, events, fileUploads);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
    });
    try {
      await server.connect(transport);
      // Reject a JSON-RPC batch here. This transport accepts a short array,
      // and the legacy leg keeps the pre-SDK -32600. Rebuild the request so
      // the transport reads the bytes; `parsedBody` would skip maxRequestBodySize.
      const text = await c.req.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      if (Array.isArray(parsed)) {
        return c.json(
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
          200,
        );
      }
      return await transport.handleRequest(
        new Request(c.req.url, { method: "POST", headers: c.req.raw.headers, body: text }),
      );
    } finally {
      await server.close();
    }
  }

  const handler = createMcpHandler(() => buildServer(c, skills, events, fileUploads), {
    legacy: "reject",
    maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
  });
  try {
    return await handler.fetch(c.req.raw);
  } finally {
    await handler.close();
  }
}

/** The `Authorization` value tools forward to uploads-api, if the caller sent a bearer. */
function apiAuthorizationFor(bearer: string | null | undefined): string | undefined {
  return bearer ? `Bearer ${bearer}` : undefined;
}

/** Bodies larger than this (tool calls carrying file bytes) skip the clientInfo read. */
const CLIENT_INFO_MAX_BODY_BYTES = 64 * 1024;

/**
 * The MCP host's clientInfo, which uploads-api records for this credential
 * (`client_activity`, surface `mcp-remote`): `params.clientInfo` on a
 * 2025-era `initialize`, or the `_meta` key the 2026-07-28 protocol repeats
 * on every request. Reads a clone of the body so the transport still gets
 * the original, and skips large bodies rather than parse megabytes of base64.
 */
async function clientInfoOf(c: Context<McpVars>): Promise<ClientInfo | null> {
  if (c.req.method !== "POST") return null;
  // Runs before the credential is checked, so a body without a declared
  // length is never buffered.
  const declared = c.req.header("Content-Length");
  if (declared === undefined || !(Number(declared) <= CLIENT_INFO_MAX_BODY_BYTES)) return null;
  let params: { clientInfo?: unknown; _meta?: Record<string, unknown> } | undefined;
  try {
    const text = await c.req.raw.clone().text();
    if (text.length > CLIENT_INFO_MAX_BODY_BYTES || !text.includes("clientInfo")) return null;
    params = (JSON.parse(text) as { params?: typeof params } | null)?.params;
  } catch {
    return null;
  }
  return mcpClientInfo(params?._meta?.[CLIENT_INFO_META_KEY] ?? params?.clientInfo);
}

function respondError(c: Context, err: unknown): Response {
  // A tool's `usage()` error reached over plain HTTP (the `/u/` route) is a
  // bad request, not a 500.
  const appErr = isAppError(err)
    ? err
    : err instanceof UploadsError && err.code === "USAGE"
      ? new ValidationError(err.message, { cause: err })
      : AppError.from(err);
  if (appErr.status >= 500) {
    reportHandledError(appErr.cause instanceof Error ? appErr.cause : appErr);
  }
  return c.json(appErr.toWire(), appErr.status as ContentfulStatusCode);
}

/** Largest `PUT /u/<ticket>` body read into memory; anything bigger streams. */
const TICKET_BUFFER_MAX_BYTES = DEFAULT_MAX_UPLOAD_BYTES;

/**
 * `PUT /u/<ticket>`: one file from a `sign_upload_url` URL (issue #1242).
 * The ticket is the only credential — it names the workspace, the uploader,
 * and the `put` arguments — so no bearer is read here. The body goes through
 * the same `put` path as the tool, minus the comment sync.
 */
async function handleTicketUpload(c: Context<McpVars>): Promise<Response> {
  const ticket = c.req.param("ticket") ?? "";
  const claims = await verifyUploadTicket(c.env, ticket);
  if (!claims) {
    throw new UnauthorizedError(
      "This upload URL is invalid or expired. Call sign_upload_url again.",
    );
  }
  // Checked before reading so an oversized or chunked body is never buffered.
  const length = Number(c.req.header("Content-Length") ?? Number.NaN);
  if (!Number.isInteger(length) || length < 0) {
    throw new ValidationError("Content-Length is required (curl -T sends it).", {
      code: "length_required",
    });
  }
  const tooLarge = () =>
    new PayloadTooLargeError(`This upload URL accepts up to ${claims.maxBytes} bytes.`);
  if (length > claims.maxBytes) throw tooLarge();
  setIssueContext({ workspace: claims.ws });

  // Small bodies are buffered so they get every check `put` makes; larger
  // ones stream to storage (`streamed-body.ts`) to stay inside the isolate's
  // 128 MB, which concurrent requests share.
  let body: Uint8Array | StreamedBody;
  if (length <= TICKET_BUFFER_MAX_BYTES || !c.req.raw.body) {
    body = new Uint8Array(await c.req.arrayBuffer());
    if (body.byteLength > claims.maxBytes) throw tooLarge();
  } else {
    body = { stream: c.req.raw.body, size: length };
  }
  const result = await runTicketedPut(
    {
      env: c.env,
      // The ticket already carries this file's ceiling; uploads-api checks the
      // workspace's own limits (and that it still exists) on the PUT.
      workspace: { maxUploadBytes: claims.maxBytes, maxVideoUploadBytes: claims.maxBytes },
      workspaceName: claims.ws,
      // Minting required files:write; that's all a `sign_upload_url` PUT
      // does. `put`'s File Uploads ticket carries its scopes for the comment.
      authScopes: (claims.scopes ?? ["files:write"]).filter(
        (scope): scope is FileScope => scope === "files:write" || scope === "files:read",
      ),
      uploaderIdentity: claims.who,
      // uploads-api verifies the ticket itself and acts as the credential
      // that minted it (`dualWorkspaceAuth`'s ticket lane).
      apiAuthorization: `Ticket ${ticket}`,
      resourceMetadataUrl: `${requestOrigin(c.req.url)}/.well-known/oauth-protected-resource`,
    },
    claims.args,
    body,
    { syncComment: claims.slot !== undefined },
  );
  if (claims.slot !== undefined) {
    // The retried `put` call reads this (`putFile` in tools.ts).
    await ticketApi(
      c.env,
      claims.ws,
      ticket,
    )(`/mcp/file-slots/${encodeURIComponent(claims.slot)}`, { method: "PUT", body: result });
  }
  return c.json(result);
}

const methodNotAllowed = (_c: Context<McpVars>) => {
  throw new MethodNotAllowedError();
};

/** SEP-1649-style discovery document for HTTP MCP clients probing this origin. */
function mcpServerCard() {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    // Plural, mirroring the ratified `server/discover` result. There is no
    // ratified server-card schema to key off — the `$schema` URL above 404s
    // and SEP-2127 is still an unmerged draft with a different shape — so the
    // discover result is the closest thing to an authority. The same document
    // is generated onto uploads.sh from server.json
    // (scripts/build-mcp-server-card.mjs).
    supportedVersions: ["2026-07-28", "2025-06-18"],
    serverInfo: {
      name: "uploads-mcp",
      title: MCP_SERVER_DISPLAY.title,
      version: uploadsVersion,
      description:
        "Host files on uploads.sh from an agent — put (including branch staging and PR attach), promote, list, delete, usage, galleries, whoami, and GitHub attachment comments.",
      homepage: "https://uploads.sh/",
      icons: MCP_SERVER_ICONS,
    },
    transport: {
      type: "streamable-http",
      endpoint: "https://agents.uploads.sh/mcp",
    },
    capabilities: {
      tools: true,
      resources: true,
      prompts: false,
    },
    authentication: {
      required: true,
      schemes: ["bearer", "oauth2"],
      description:
        "Bearer token — either a per-workspace token (Authorization: Bearer up_<workspace>_…, via invitation + `uploads login`) or an OAuth 2.1 access token from the uploads-auth authorization server (browser consent flow; see /.well-known/oauth-protected-resource). See https://uploads.sh/auth.md",
    },
  };
}

/** RFC 9728 metadata for the MCP endpoint, keyed to the request host. */
function respondProtectedResource(c: Context<McpVars>): Response {
  return c.json(
    protectedResourceMetadata({
      // The protected resource is the `/mcp` endpoint itself (matches the
      // server-card transport endpoint). Generic clients still copy the
      // origin into authorize `resource=`; the AS and this worker's JWT
      // `aud` list accept both forms. Do not switch this advertisement to
      // origin-only.
      resource: `${requestOrigin(c.req.url)}/mcp`,
      resourceName: "uploads.sh MCP server",
      webOrigin: c.env.WEB_ORIGIN || "https://uploads.sh",
      // Only this worker advertises an AS — it's the only resource server
      // that verifies uploads-auth OAuth JWTs (v1 is MCP-only). The issuer,
      // not a well-known URL: clients apply RFC 8414 path-insertion for
      // discovery.
      authorizationServers: [`${authOriginOf(c.env)}/api/auth`],
    }),
    200,
    { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
  );
}

const app = new Hono<McpVars>()
  .get("/health", (c) => c.json({ ok: true }))
  .get("/robots.txt", (c) =>
    c.text(ROBOTS_TXT, 200, {
      "Cache-Control": "public, max-age=86400",
      "Content-Type": "text/plain; charset=utf-8",
    }),
  )
  // Public discovery — registered before /:workspace/* so ".well-known" is not a tenant.
  .get("/.well-known/mcp/server-card.json", (c) => c.json(mcpServerCard()))
  // OAuth Protected Resource Metadata (RFC 9728). Served at both the origin
  // root (where scanners probe) and the RFC path-suffixed location a strict
  // client derives from `resource` = `<origin>/mcp`.
  .get("/.well-known/oauth-protected-resource", respondProtectedResource)
  .get("/.well-known/oauth-protected-resource/mcp", respondProtectedResource)
  // OpenAI plugin portal domain verification. Must return only the token as
  // text/plain — no JSON, no extra bytes. 404 when the secret is unset so a
  // draft that hasn't been issued a token yet doesn't serve an empty body.
  .get("/.well-known/openai-apps-challenge", (c) => {
    const token = c.env.OPENAI_APPS_CHALLENGE?.trim();
    if (!token) throw new NotFoundError();
    return c.text(token, 200, {
      "Cache-Control": "public, max-age=60",
      "Content-Type": "text/plain; charset=utf-8",
    });
  })
  // Any other well-known path (AS / OIDC metadata probes included) is a 404:
  // this origin is a protected resource, not an authorization server. Without
  // this, `/:workspace/*` treats ".well-known" — or "mcp" in
  // /mcp/.well-known/* — as a tenant and answers with a misleading 401.
  .all("/.well-known/*", () => {
    throw new NotFoundError();
  })
  .all("/mcp/.well-known/*", () => {
    throw new NotFoundError();
  })
  // Primary endpoint: the workspace is inferred from the bearer token
  // (up_<workspace>_…) or, for a JWT-shaped bearer, the OAuth token's
  // `workspace` claim — so clients only need the URL and the token.
  .post("/mcp", mcpBearerAuth, handleMcp)
  .on(["GET", "DELETE"], "/mcp", methodNotAllowed)
  // Signed uploads (issue #1242). Before `/:workspace/*`, which would
  // otherwise treat `u` as a workspace and demand a bearer.
  .put("/u/:ticket", handleTicketUpload)
  .all("/u/:ticket", methodNotAllowed)
  // Workspace-prefixed alternate, kept for existing clients.
  .use("/:workspace/*", workspacePathAuth)
  .post("/:workspace/mcp", handleMcp)
  .on(["GET", "DELETE"], "/:workspace/mcp", methodNotAllowed)
  .onError((err, c) => respondError(c, err))
  .notFound((c) => respondError(c, new NotFoundError()));

export default app;
