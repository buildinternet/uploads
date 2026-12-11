/**
 * Calls uploads-api over the `API` service binding as the MCP caller.
 *
 * Tools that write go through uploads-api's `/v1/workspaces/:workspace/*`
 * routes, so the rules that guard a write (scopes, rate limits, holds,
 * soft-delete, comment sync) live in one place and the CLI, web, and MCP
 * can't drift. The caller's own bearer is forwarded: an `up_`/`ups_` token
 * takes the API's normal token lane, and an OAuth JWT is verified by
 * `dualWorkspaceAuth` on host `api.internal`, which only a service binding
 * can send. uploads-api never trusts identity from this worker.
 */
import { insufficientScopeError } from "@buildinternet/uploads/mcp";
import { fromWire } from "@uploads/errors";

/** Only a service binding can send this host; uploads-api keys its relay lane on it. */
const API_ORIGIN = "https://api.internal";

export interface ApiRequest {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, string | number | undefined>;
  /** Sent as JSON. */
  body?: unknown;
}

/** One workspace's API, as the caller. Paths are relative to `/v1/workspaces/:workspace`. */
export type WorkspaceApi = <T>(path: string, request?: ApiRequest) => Promise<T>;

export interface WorkspaceApiOptions {
  api: Fetcher | undefined;
  /** The caller's bearer credential, exactly as presented to this worker. */
  bearer: string | undefined;
  workspaceName: string;
  /** Stamped into insufficient-scope errors so the client can re-consent. */
  resourceMetadataUrl: string;
}

export function workspaceApi(options: WorkspaceApiOptions): WorkspaceApi {
  const { api, bearer, workspaceName, resourceMetadataUrl } = options;
  return async <T>(path: string, request: ApiRequest = {}): Promise<T> => {
    if (!api || !bearer) throw new Error("this tool is unavailable on this server");
    const url = new URL(`/v1/workspaces/${encodeURIComponent(workspaceName)}${path}`, API_ORIGIN);
    for (const [name, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${bearer}` };
    let body: string | undefined;
    if (request.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(request.body);
    }
    const response = await api.fetch(url.href, {
      method: request.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      body,
    });
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = fromWire(payload);
      if (error.code === "insufficient_scope") {
        const scope = (error.details as { required_scope?: unknown } | undefined)?.required_scope;
        throw insufficientScopeError(
          resourceMetadataUrl,
          typeof scope === "string" ? scope : "files:write",
        );
      }
      throw error;
    }
    return payload as T;
  };
}

/** Encodes an object key for a `files/:key{.+}` path, keeping its slashes. */
export function keyPath(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}
