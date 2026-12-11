/**
 * What the hosted MCP worker (uploads-mcp) needs from uploads-api besides the
 * workspace routes its tools call, so it holds no D1, R2 or KV binding of its
 * own. Reachable only on the relay host (`INTERNAL_API_HOST`), which only the
 * MCP's `API` service binding can address.
 *
 *   GET  /v1/mcp/session                          an `up_`/`upk_` bearer on `/mcp`
 *   GET  /v1/workspaces/:ws/mcp/session           any credential, one workspace
 *   POST /v1/workspaces/:ws/mcp/events/:op        `events/subscribe|unsubscribe`
 *   PUT  /v1/workspaces/:ws/mcp/file-slots/:slot  save a ticketed `put` result
 *   GET  /v1/workspaces/:ws/mcp/file-slots/:slot  read it on the `put` retry
 *
 * The session answers the credential's workspace, scopes and uploader, plus
 * the record fields `put` checks before it sends bytes (size ceilings, key
 * policy). With `clientName`, it also records the MCP client for
 * `/admin/clients`, as `workspaceAuth` does for the CLI.
 */
import { NotFoundError, ValidationError } from "@uploads/errors";
import { Hono, type Context, type MiddlewareHandler, type Next } from "hono";
import { mcpClientInfo, recordClient } from "../client-activity";
import { dualWorkspaceAuth, type DualAuthVars } from "../dual-workspace-auth";
import { respondError } from "../error-response";
import {
  McpEventsError,
  subscribeEvent,
  unsubscribeEvent,
  type EventsPrincipal,
} from "../mcp-events";
import { verifyUploadTicket } from "../upload-ticket";
import { requireScope, tokenWorkspaceAuth, type WorkspaceVars } from "../workspace";
import { INTERNAL_API_HOST } from "./internal-slack";

/** KV key (REGISTRY) of one saved `put` result; the MCP used the same key. */
export function fileSlotKey(workspace: string, slot: string): string {
  return `mcpfile:${workspace}:${slot}`;
}

/** Saved results outlive the `requestState` that points at them. */
export const FILE_SLOT_TTL_S = 2 * 60 * 60;

const SLOT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SLOT_MAX_BYTES = 256 * 1024;

async function relayOnly(c: Context, next: Next): Promise<void> {
  if (new URL(c.req.url).hostname !== INTERNAL_API_HOST) throw new NotFoundError();
  await next();
}

function scoped(scope: Parameters<typeof requireScope>[0]): MiddlewareHandler<DualAuthVars> {
  return requireScope(scope) as unknown as MiddlewareHandler<DualAuthVars>;
}

async function sessionHandler(c: Context<WorkspaceVars>) {
  const clientName = c.req.query("clientName");
  if (clientName) {
    const client = mcpClientInfo({ name: clientName, version: c.req.query("clientVersion") });
    if (client) await recordClient(c, client);
  }
  const record = c.get("workspace");
  return c.json({
    workspace: c.get("workspaceName"),
    scopes: c.get("authScopes"),
    uploader: c.get("uploaderIdentity") ?? { kind: "none" },
    policy: {
      plan: record.plan,
      maxUploadBytes: record.maxUploadBytes,
      maxVideoUploadBytes: record.maxVideoUploadBytes,
      autoPrefixBareKeys: record.autoPrefixBareKeys,
      allowedKeyPrefixes: record.allowedKeyPrefixes,
      maxKeyDepth: record.maxKeyDepth,
    },
  });
}

/**
 * MCP Events (`mcp-events.ts`) for a signed-in user with `files:read`. A
 * protocol error comes back as `{ rpcError }` with status 200, so the MCP
 * can rethrow it as the same JSON-RPC error.
 */
async function eventsHandler(c: Context<DualAuthVars>) {
  const identity = c.get("uploaderIdentity");
  if (identity?.kind !== "user") throw new NotFoundError();
  const principal: EventsPrincipal = { workspace: c.get("workspaceName"), userId: identity.userId };
  const op = c.req.param("op");
  const params = await c.req.json().catch(() => undefined);
  try {
    if (op === "subscribe")
      return c.json({ result: await subscribeEvent(c.env, principal, params) });
    if (op === "unsubscribe") {
      return c.json({ result: await unsubscribeEvent(c.env, principal, params) });
    }
  } catch (err) {
    if (err instanceof McpEventsError) {
      return c.json({ rpcError: { code: err.code, message: err.message, data: err.data } });
    }
    throw err;
  }
  throw new NotFoundError();
}

function slotParam(c: Context<DualAuthVars>): string {
  const slot = c.req.param("slot") ?? "";
  if (!SLOT_PATTERN.test(slot)) throw new ValidationError("invalid slot", { code: "invalid_slot" });
  return slot;
}

/** Ticket lane only: the ticket must name this slot. */
async function putSlotHandler(c: Context<DualAuthVars>) {
  const slot = slotParam(c);
  const authorization = c.req.header("Authorization") ?? "";
  const claims = authorization.startsWith("Ticket ")
    ? await verifyUploadTicket(c.env, authorization.slice("Ticket ".length))
    : null;
  if (!claims || claims.slot !== slot) throw new NotFoundError();
  const tooLarge = () => new ValidationError("slot result too large", { code: "slot_too_large" });
  if (Number(c.req.header("Content-Length") ?? 0) > SLOT_MAX_BYTES) throw tooLarge();
  const bytes = await c.req.arrayBuffer();
  if (bytes.byteLength > SLOT_MAX_BYTES) throw tooLarge();
  const body = new TextDecoder().decode(bytes);
  try {
    JSON.parse(body);
  } catch {
    throw new ValidationError("slot result must be JSON", { code: "invalid_json" });
  }
  await c.env.REGISTRY.put(fileSlotKey(c.get("workspaceName"), slot), body, {
    expirationTtl: FILE_SLOT_TTL_S,
  });
  return c.body(null, 204);
}

async function getSlotHandler(c: Context<DualAuthVars>) {
  const stored = await c.env.REGISTRY.get(fileSlotKey(c.get("workspaceName"), slotParam(c)));
  return c.json({ result: stored === null ? null : (JSON.parse(stored) as unknown) });
}

export const mcpSession = new Hono<WorkspaceVars>()
  .use("*", relayOnly)
  .get("/session", tokenWorkspaceAuth, sessionHandler)
  .onError((err, c) => respondError(c, err));

export const workspaceMcp = new Hono<DualAuthVars>()
  .use("/:workspace/mcp/*", relayOnly)
  .get(
    "/:workspace/mcp/session",
    dualWorkspaceAuth(),
    sessionHandler as unknown as MiddlewareHandler<DualAuthVars>,
  )
  .post(
    "/:workspace/mcp/events/:op",
    dualWorkspaceAuth(),
    scoped("files:read"),
    eventsHandler as unknown as MiddlewareHandler<DualAuthVars>,
  )
  .put(
    "/:workspace/mcp/file-slots/:slot",
    dualWorkspaceAuth(),
    putSlotHandler as unknown as MiddlewareHandler<DualAuthVars>,
  )
  .get(
    "/:workspace/mcp/file-slots/:slot",
    dualWorkspaceAuth(),
    scoped("files:write"),
    getSlotHandler as unknown as MiddlewareHandler<DualAuthVars>,
  )
  .onError((err, c) => respondError(c, err));
