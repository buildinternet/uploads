/**
 * MCP Events on the hosted server (SEP-3415, webhook delivery only):
 * `events/list`, `events/subscribe` and `events/unsubscribe`. The rules,
 * storage and delivery live in `@uploads/api/mcp-events`, which the hold
 * service also calls when it emits `uploads.file.held` and `uploads.file.approved`.
 *
 * Attached only when the caller is a signed-in user who can read files, so a
 * workspace token never sees the capability. The capability goes under
 * `extensions` (the spec) and also as a top-level `events` key (what
 * ChatGPT reads, per its MCP Events guide).
 */
import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";
import { EVENT_TYPES, EVENTS_EXTENSION_ID } from "@uploads/api/mcp-events";
import type { WorkspaceApi } from "./api-client";

/** Pass-through params schema: the api module validates and reports InvalidParams itself. */
const anyParams = {
  "~standard": {
    version: 1 as const,
    vendor: "uploads",
    validate: (value: unknown) => ({ value: value ?? {} }),
  },
};

type EventsAnswer = {
  result?: Record<string, unknown>;
  rpcError?: { code: number; message: string; data?: Record<string, unknown> };
};

/** `events/subscribe|unsubscribe` through uploads-api, which keeps the subscriptions. */
async function relay(api: WorkspaceApi, op: string, params: unknown) {
  const answer = await api<EventsAnswer>(`/mcp/events/${op}`, {
    method: "POST",
    body: params ?? {},
  });
  if (answer.rpcError) {
    throw new ProtocolError(answer.rpcError.code, answer.rpcError.message, answer.rpcError.data);
  }
  return { ...answer.result };
}

export function attachEvents(server: McpServer, api: WorkspaceApi): void {
  const low = server.server;
  low.registerCapabilities({
    extensions: { [EVENTS_EXTENSION_ID]: {} },
    ...({ events: {} } as Record<string, unknown>),
  });
  low.setRequestHandler("events/list", { params: anyParams }, () => ({
    resultType: "complete",
    events: [...EVENT_TYPES],
  }));
  low.setRequestHandler("events/subscribe", { params: anyParams }, (params) =>
    relay(api, "subscribe", params),
  );
  low.setRequestHandler("events/unsubscribe", { params: anyParams }, (params) =>
    relay(api, "unsubscribe", params),
  );
}
