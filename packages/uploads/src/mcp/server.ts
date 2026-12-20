/**
 * MCP (Model Context Protocol) server core, built on the v2 TypeScript SDK
 * (`@modelcontextprotocol/server`), which speaks spec `2026-07-28` and the
 * 2025-era revisions side by side.
 *
 * Tools stay declarative: callers pass `McpTool[]` with hand-written JSON
 * Schema and this module registers them with the SDK. That keeps the two tool
 * sets (./tools.ts and apps/mcp/src/tools.ts) free of SDK imports and confines
 * the dependency to this file.
 *
 * Runtime-agnostic, so the JSON Schema validator is injected rather than
 * chosen here: the SDK bundles no provider in its root entry, and the two
 * available ones are not interchangeable — Ajv compiles schemas at runtime and
 * workerd rejects that, so Workers callers must pass the `@cfworker/json-schema`
 * provider. See `@modelcontextprotocol/server/validators/{ajv,cf-worker}`.
 *
 * The stdio transport comes from `@modelcontextprotocol/server/stdio`; logs
 * must never go to stdout.
 */
import {
  fromJsonSchema,
  McpServer,
  type CacheHint,
  type CallToolResult,
  type Implementation,
  type jsonSchemaValidator,
} from "@modelcontextprotocol/server";
import { UploadsError } from "../errors.js";
import { errorCodeFromUnknown, recordEvent } from "../telemetry.js";
import { ToolBatchError } from "./batch-error.js";

export {
  appProp,
  screenProp,
  captionProp,
  canonicalMetaFromArgs,
  METADATA_DESCRIPTION,
  METADATA_PATH_CUE,
  MCP_EXAMPLE_PNG_BASE64,
  metadataArgWithCanonical,
  metadataProp,
  stateProp,
  optBool,
  optPosInt,
  optString,
  optStringArray,
  optStringRecord,
  usage,
  type ToolArgs,
} from "./args.js";
export { ToolBatchError, batchFailureMessage } from "./batch-error.js";
export {
  SEARCH_DOCS_DESCRIPTION,
  SEARCH_DOCS_INPUT_SCHEMA,
  runSearchDocsTool,
} from "./docs-tool.js";
export { mapBounded } from "../async.js";
export { McpServer, type jsonSchemaValidator };
export {
  commentResultSchema,
  deleteResultSchema,
  findFilesResultSchema,
  galleryFindResultSchema,
  galleryResultSchema,
  hostedOutputSchemas,
  listResultSchema,
  metadataFacetsResultSchema,
  metadataResultSchema,
  promoteToolResultSchema,
  purgeExpiredResultSchema,
  putResultSchema,
  reconcileResultSchema,
  repoLinkStatusResultSchema,
  stdioOutputSchemas,
  usageResultSchema,
  withOutputSchemas,
} from "./output-schemas.js";

/** MCP tool safety hints. Required so tools/list advertises them for review. */
export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
}

/** Lookup / list / whoami. Does not change workspace or public state. */
export const mcpRead: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};

/** Creates or updates a public object, gallery, or comment without deleting. */
export const mcpWritePublic: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
};

/** Can delete, overwrite, release held content, or send an irreversible message. */
export const mcpDestroyPublic: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: true,
};

/** Shared by hosted and stdio tools that publish files. */
export const mcpUploadNotice =
  "Anyone with the public link can read the file without signing in. GitHub attachments use a random prefix for resolved private repos and predictable paths otherwise. Redact first. When enabled, checks for likely secrets and sensitive personal data can hold screenshots for review after upload.";

/** Mutates first-party / internal state only (ledger, reports). */
export const mcpWriteInternal: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

/**
 * Per-tool auth policy for ChatGPT / Codex plugin review. Advertised on
 * tools/list as `_meta.securitySchemes` (the SDK has no first-class field).
 */
export type McpSecurityScheme = { type: "noauth" } | { type: "oauth2"; scopes: string[] };

function oauth(scopes: string[]): McpSecurityScheme[] {
  return [{ type: "oauth2", scopes }];
}

export const mcpOAuthRead = oauth(["files:read"]);
export const mcpOAuthWrite = oauth(["files:write"]);
export const mcpOAuthDelete = oauth(["files:delete"]);
/** Authenticated, no particular file scope (hosted `whoami`). */
export const mcpOAuthAny = oauth([]);
/** Callable without a token (stdio `whoami` when unsigned-in). */
export const mcpNoAuth: McpSecurityScheme[] = [{ type: "noauth" }];

/**
 * Thrown when a presented token is missing a required scope. wrapHandler
 * turns this into a tool error that carries `_meta["mcp/www_authenticate"]`
 * so ChatGPT can prompt a re-consent.
 */
export class McpAuthError extends Error {
  readonly challenge: string;
  constructor(message: string, challenge: string) {
    super(message);
    this.name = "McpAuthError";
    this.challenge = challenge;
  }
}

/** Tool-error text for a missing file scope, including where to get it. */
export function insufficientScopeMessage(scope: string): string {
  return `This token needs the ${scope} scope. Ask a workspace admin, or mint a token with ${scope} at https://uploads.sh/account/developers.`;
}

/** Build an insufficient_scope challenge pointing at this resource's metadata. */
export function insufficientScopeError(resourceMetadataUrl: string, scope: string): McpAuthError {
  return new McpAuthError(
    insufficientScopeMessage(scope),
    `Bearer resource_metadata="${resourceMetadataUrl}", error="insufficient_scope", error_description="This tool requires the ${scope} scope"`,
  );
}

export interface McpTool {
  name: string;
  description: string;
  /**
   * Human-readable label. Sent as both the tool's `title` and
   * `annotations.title`: the Claude connector directory reads the annotation.
   */
  title: string;
  /** Brand icon used by MCP App navigation entrypoints. */
  icons?: Implementation["icons"];
  annotations: McpToolAnnotations;
  securitySchemes: McpSecurityScheme[];
  /** Hand-written JSON Schema for the tool's arguments. */
  inputSchema: Record<string, unknown>;
  /**
   * Hand-written JSON Schema for successful `structuredContent`. Required
   * whenever the handler returns structured data (OpenAI Scan Tools).
   */
  outputSchema?: Record<string, unknown>;
  /** Optional MCP App linkage and host extensions. Auth metadata stays authoritative. */
  _meta?: Record<string, unknown>;
  handler: (args: Record<string, unknown>, call?: McpToolCallContext) => Promise<unknown>;
}

/**
 * What a tool handler may read about the request beyond its arguments
 * (protocol 2026-07-28 only; both fields are absent on 2025-era requests).
 */
export interface McpToolCallContext {
  /** `params.requestState` a client echoes when it retries a call. */
  requestState?: string;
  /** The client capabilities this request declared in its `_meta`. */
  clientCapabilities?: Record<string, unknown>;
}

/**
 * Returned by a handler to send `result` as the whole `tools/call` result,
 * unwrapped. For results that aren't ordinary tool output, such as the File
 * Uploads extension's `resultType: "upload_required"`. It must still carry
 * `content` and, for a tool with an output schema, a `structuredContent`
 * that schema accepts.
 */
export class RawToolResult {
  constructor(readonly result: CallToolResult) {}
}

const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

/** The SDK's per-request context, read loosely: only these two fields are used. */
function callContextOf(ctx: unknown): McpToolCallContext {
  const req = (ctx as { mcpReq?: { requestState?: () => unknown; envelope?: unknown } } | undefined)
    ?.mcpReq;
  const requestState = req?.requestState?.();
  const declared = (req?.envelope as Record<string, unknown> | undefined)?.[
    CLIENT_CAPABILITIES_META_KEY
  ];
  return {
    ...(typeof requestState === "string" ? { requestState } : {}),
    ...(declared && typeof declared === "object"
      ? { clientCapabilities: declared as Record<string, unknown> }
      : {}),
  };
}

/**
 * The tool catalog is fixed for the lifetime of a deploy, so a generous
 * freshness hint is honest. `private` rather than `public` because the list is
 * behind auth and, on the hosted worker, filtered by the caller's token
 * scopes — a shared intermediary must never serve one caller's tool list to
 * another.
 */
const TOOLS_LIST_CACHE_HINT: CacheHint = { ttlMs: 3_600_000, cacheScope: "private" };

/**
 * Bound on array elements plus object members in one `tools/call` arguments
 * object. The SDK leaves this off, so one request inside the body cap can
 * exhaust memory while the schema walks a nested payload. Real calls stay
 * far under it (at most 20 files, 24 metadata keys).
 */
const MAX_TOOL_INPUT_ELEMENTS = 10_000;

/** Tool failures become tool results (isError), never JSON-RPC errors. */
function toolErrorText(err: unknown): string {
  if (err instanceof UploadsError) return `${err.message} (${err.code})`;
  return err instanceof Error ? err.message : String(err);
}

/**
 * Wraps a tool handler so its outcome becomes a `CallToolResult` and every
 * call is recorded. A throw is reported to the client as an errored tool
 * result rather than a protocol error, which is what lets an agent read the
 * message and retry.
 */
function wrapHandler(tool: McpTool, apiUrl: string | undefined) {
  const command = `tool ${tool.name}`.slice(0, 120);
  return async (args: Record<string, unknown>, ctx?: unknown): Promise<CallToolResult> => {
    const start = Date.now();
    try {
      const result = await tool.handler(args ?? {}, callContextOf(ctx));
      recordEvent(
        { surface: "mcp", command, exitCode: 0, durationMs: Date.now() - start },
        { apiUrl },
      );
      if (result instanceof RawToolResult) return result.result;
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as CallToolResult["structuredContent"],
        isError: false,
      };
    } catch (err) {
      recordEvent(
        {
          surface: "mcp",
          command,
          exitCode: 1,
          durationMs: Date.now() - start,
          errorCode: errorCodeFromUnknown(err),
        },
        { apiUrl },
      );
      // Multi-file total failure: keep structuredContent so agents see every
      // per-file error, not only the first message string.
      if (err instanceof ToolBatchError) {
        return {
          content: [{ type: "text", text: JSON.stringify(err.structuredContent, null, 2) }],
          structuredContent: err.structuredContent as CallToolResult["structuredContent"],
          isError: true,
        };
      }
      if (err instanceof McpAuthError) {
        return {
          content: [{ type: "text", text: err.message }],
          isError: true,
          _meta: { "mcp/www_authenticate": [err.challenge] },
        };
      }
      return { content: [{ type: "text", text: toolErrorText(err) }], isError: true };
    }
  };
}

/**
 * Brand mark on `serverInfo.icons` (MCP `Icon`, spec 2026-07-28). PNG is the
 * type clients that render icons MUST support. The file is the site's
 * apple-touch-icon (180×180 pixel chevron), already public on uploads.sh.
 */
export const MCP_SERVER_ICONS: NonNullable<Implementation["icons"]> = [
  {
    src: "https://uploads.sh/apple-touch-icon.png",
    mimeType: "image/png",
    sizes: ["180x180"],
  },
];

/**
 * Display fields shared by the hosted and stdio `serverInfo`. Clients that
 * list a server (the Claude connector directory among them) show `title`;
 * without it they fall back to the hostname or the machine `name`.
 */
export const MCP_SERVER_DISPLAY = {
  title: "uploads.sh",
  description:
    "Host screenshots, recordings, and files on uploads.sh and embed them in GitHub PRs and issues.",
  websiteUrl: "https://uploads.sh",
  icons: MCP_SERVER_ICONS,
} satisfies Partial<Implementation>;

export function createMcpServer(opts: {
  serverInfo: Implementation;
  tools: McpTool[];
  /** API base for telemetry (honors uploads --api-url). */
  apiUrl?: string;
  /**
   * Runtime's JSON Schema validator. Node callers pass the Ajv provider;
   * Workers callers must pass the `@cfworker/json-schema` one.
   */
  validator: jsonSchemaValidator;
}): McpServer {
  const { serverInfo, tools, apiUrl, validator } = opts;
  const server = new McpServer(serverInfo, {
    cacheHints: { "tools/list": TOOLS_LIST_CACHE_HINT },
    maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
  });
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        ...(tool.icons ? { icons: tool.icons } : {}),
        description: tool.description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(tool.inputSchema, validator),
        ...(tool.outputSchema
          ? { outputSchema: fromJsonSchema<Record<string, unknown>>(tool.outputSchema, validator) }
          : {}),
        annotations: { title: tool.title, ...tool.annotations },
        _meta: { ...tool._meta, securitySchemes: tool.securitySchemes },
      },
      wrapHandler(tool, apiUrl),
    );
  }
  return server;
}
