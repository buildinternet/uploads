/**
 * The operator MCP server, https://agents.uploads.sh/ops: tools for
 * uploads.sh platform admins (tools.ts). It shares a host with the public
 * server (apps/mcp, /mcp) but is its own worker on zone routes, so nothing
 * operator-only ships in the public one.
 *
 * Operators sign in with the same OAuth as the public server, for this
 * server's own resource (MCP_URL). uploads-auth issues that token only to an
 * admin (isOpsTokenFor in apps/auth/src/auth.ts), and this worker reads the
 * role from D1 again on every call, so removing admin cuts off the next call.
 * Tokens for the public server don't open this one: their `aud` differs.
 */
import {
  createMcpHandler,
  isLegacyRequest,
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { jwksFetcherFor, verifyOAuthJwt, type JwksFetcher } from "@uploads/mcp/oauth";
import { registerTools } from "./tools";

const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
const VERSION = "0.1.0";

const INSTRUCTIONS =
  "Operator tools for uploads.sh production. list_feedback reads the feedback people and agents sent with `uploads report` and the MCP feedback tools, with our review status; set_feedback_status records it as addressed or won't fix (only when the person asks). Answers hold people's emails and workspace names: keep them out of public issues, PRs and commits.";

const validator = new CfWorkerJsonSchemaValidator();

/** Test seam: verify tokens against a fixed JWKS. */
export interface OpsOptions {
  jwksFetcher?: JwksFetcher;
}

export function createHandler(options: OpsOptions = {}): ExportedHandler<Env> {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const mcpPath = new URL(env.MCP_URL).pathname;
      const resource = env.MCP_URL;
      // The zone routes also match paths that only start with these (/opsfoo).
      if (url.pathname === `${RESOURCE_METADATA_PATH}${mcpPath}`) {
        return resourceMetadata(resource, env);
      }
      if (url.pathname !== mcpPath) return jsonError(404, "not_found", "Not found.");
      // Stateless: no sessions to resume or end, and no server-initiated stream.
      if (request.method !== "POST") {
        return jsonError(405, "method_not_allowed", "Use POST.", { allow: "POST" });
      }
      const token = /^Bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token) return unauthorized(resource);

      const authOrigin = env.AUTH_ORIGIN.replace(/\/+$/, "");
      const verified = await verifyOAuthJwt(token, {
        issuer: `${authOrigin}/api/auth`,
        audience: [resource],
        jwksFetcher: options.jwksFetcher ?? jwksFetcherFor(env),
      });
      const operatorId = typeof verified?.raw.sub === "string" ? verified.raw.sub : null;
      if (!operatorId) return unauthorized(resource, true);
      if (!(await isOperator(env.DB, operatorId))) {
        return jsonError(403, "forbidden", "Only uploads.sh operators can use this server.");
      }
      if (env.LIMITER) {
        const { success } = await env.LIMITER.limit({ key: operatorId });
        if (!success) return jsonRpcError(429, "Rate limited. Try again in a minute.");
      }

      const createServer = () => {
        const server = new McpServer(
          { name: "uploads-ops", title: "uploads.sh ops (operators only)", version: VERSION },
          { instructions: INSTRUCTIONS },
        );
        registerTools(server, { db: env.DB, operatorId, validator });
        return server;
      };
      // 2025-era clients: the stateless JSON transport, as apps/mcp does.
      if (await isLegacyRequest(request.clone())) {
        const server = createServer();
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        try {
          await server.connect(transport);
          return await transport.handleRequest(request);
        } finally {
          await server.close();
        }
      }
      const handler = createMcpHandler(createServer, { legacy: "reject" });
      try {
        return await handler.fetch(request);
      } finally {
        await handler.close();
      }
    },
  };
}

/**
 * Whether the user is a platform admin now (Better Auth's `admin()` role,
 * which may be a comma-separated list) and not banned.
 */
export async function isOperator(db: D1Database, userId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT role, banned FROM "user" WHERE id = ?`)
    .bind(userId)
    .first<{ role: string | null; banned: number | null }>();
  if (!row || row.banned) return false;
  return (row.role ?? "")
    .split(",")
    .map((r) => r.trim())
    .includes("admin");
}

// RFC 9728: where MCP clients learn which authorization server to sign in with.
function resourceMetadata(resource: string, env: Env) {
  return Response.json(
    {
      resource,
      authorization_servers: [`${env.AUTH_ORIGIN.replace(/\/+$/, "")}/api/auth`],
      bearer_methods_supported: ["header"],
      resource_name: "uploads.sh ops (operators only)",
    },
    { headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } },
  );
}

// A 401 that points MCP clients at the resource metadata, so they start (or redo) sign-in.
function unauthorized(resource: string, invalid = false) {
  const metadata = new URL(`${RESOURCE_METADATA_PATH}${new URL(resource).pathname}`, resource);
  const challenge = [
    `Bearer resource_metadata="${metadata}"`,
    ...(invalid ? ['error="invalid_token"'] : []),
  ].join(", ");
  return jsonRpcError(401, "Sign in to uploads.sh as an operator to use this server.", {
    "www-authenticate": challenge,
  });
}

function jsonRpcError(status: number, message: string, headers: HeadersInit = {}) {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message }, id: null },
    { status, headers },
  );
}

function jsonError(status: number, code: string, message: string, headers: HeadersInit = {}) {
  return Response.json({ error: { code, message } }, { status, headers });
}
