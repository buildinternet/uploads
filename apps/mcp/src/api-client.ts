/**
 * Calls uploads-api over the `API` service binding as the MCP caller.
 *
 * Tools that write go through uploads-api's `/v1/workspaces/:workspace/*`
 * routes, so the rules that guard a write (scopes, rate limits, holds,
 * soft-delete, comment sync) live in one place and the CLI, web, and MCP
 * can't drift. The caller's own credential is forwarded: an `up_`/`ups_`
 * token takes the API's normal token lane, and an OAuth JWT or an upload
 * ticket (`PUT /u/<ticket>`) is verified by `dualWorkspaceAuth` on host
 * `api.internal`, which only a service binding can send. uploads-api never
 * trusts identity from this worker.
 */
import { insufficientScopeError } from "@buildinternet/uploads/mcp";
import { badKey } from "@uploads/api/files";
import { fromWire, ValidationError } from "@uploads/errors";

/** Only a service binding can send this host; uploads-api keys its relay lane on it. */
const API_ORIGIN = "https://api.internal";

export interface ApiRequest {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, string | number | undefined>;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as is, in place of a JSON body: file bytes for `PUT files/:key`. */
  raw?: Uint8Array | { stream: ReadableStream<Uint8Array>; size: number };
  headers?: Record<string, string>;
}

/** One workspace's API, as the caller. Paths are relative to `/v1/workspaces/:workspace`. */
export type WorkspaceApi = <T>(path: string, request?: ApiRequest) => Promise<T>;

export interface WorkspaceApiOptions {
  api: Fetcher | undefined;
  /**
   * The `Authorization` value to send: `Bearer <the caller's credential>`,
   * or `Ticket <upload ticket>` on the ticketed upload path.
   */
  authorization: string | undefined;
  workspaceName: string;
  /** Stamped into insufficient-scope errors so the client can re-consent. */
  resourceMetadataUrl: string;
}

export function workspaceApi(options: WorkspaceApiOptions): WorkspaceApi {
  const { api, authorization, workspaceName, resourceMetadataUrl } = options;
  return async <T>(path: string, request: ApiRequest = {}): Promise<T> => {
    if (!api || !authorization) throw new Error("this tool is unavailable on this server");
    const url = new URL(`/v1/workspaces/${encodeURIComponent(workspaceName)}${path}`, API_ORIGIN);
    for (const [name, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const headers: Record<string, string> = { ...request.headers, Authorization: authorization };
    let body: BodyInit | undefined;
    if (request.raw instanceof Uint8Array) {
      body = request.raw as Uint8Array<ArrayBuffer>;
    } else if (request.raw) {
      // A known length lets uploads-api stream the body to storage.
      headers["Content-Length"] = String(request.raw.size);
      body = fixedLength(request.raw.stream, request.raw.size);
    } else if (request.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(request.body);
    }
    const response = await api.fetch(url.href, {
      method: request.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      body,
      // Node's fetch (tests) refuses a stream body without it.
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit);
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

/**
 * Workers send a plain stream chunked; piping it through a
 * `FixedLengthStream` sends its Content-Length. Elsewhere (tests) the
 * stream goes as is.
 */
function fixedLength(stream: ReadableStream<Uint8Array>, size: number): ReadableStream<Uint8Array> {
  const Fixed = (globalThis as { FixedLengthStream?: new (size: number) => TransformStream })
    .FixedLengthStream;
  if (!Fixed) return stream;
  const fixed = new Fixed(size);
  void stream.pipeTo(fixed.writable).catch(() => undefined);
  return fixed.readable as ReadableStream<Uint8Array>;
}

/**
 * Encodes an object key for a `files/:key{.+}` path, keeping its slashes.
 * An invalid key is refused here: a `..` segment would otherwise resolve
 * the URL to a different route.
 */
export function keyPath(key: string): string {
  if (badKey(key)) throw new ValidationError("invalid key", { code: "invalid_key" });
  return key.split("/").map(encodeURIComponent).join("/");
}
