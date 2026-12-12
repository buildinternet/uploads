/**
 * The caller's credential, resolved by uploads-api (`routes/mcp-host.ts`)
 * instead of this worker's own D1/KV reads: workspace, scopes, uploader, and
 * the workspace fields `put` checks before it sends bytes.
 */
import type { FileScope } from "@uploads/api/workspace";
import type { KeyPolicyRecord } from "@uploads/api/files";
import type { UploadPolicyOverrides } from "@uploads/api/guards";
import type { UploaderIdentity } from "@uploads/api/uploader-identity";
import type { ClientInfo } from "@uploads/api/client-activity";
import { AppError, fromWire } from "@uploads/errors";

/** Only a service binding can send this host. */
const API_ORIGIN = "https://api.internal";

/** Workspace fields `put` reads: size ceilings and key policy. */
export type WorkspacePolicy = UploadPolicyOverrides & KeyPolicyRecord;

export interface McpSession {
  workspace: string;
  scopes: FileScope[];
  uploader: UploaderIdentity;
  policy: WorkspacePolicy;
}

/**
 * `GET /v1/workspaces/:ws/mcp/session`, or `/v1/mcp/session` when the
 * workspace comes from the token itself. `client` is recorded for
 * `/admin/clients`. `repo` is the routed call's repo, which uploads-api
 * needs to let a repo collaborator in. Errors are uploads-api's own (a bad
 * token is its 401).
 */
export async function fetchSession(
  api: Fetcher | undefined,
  authorization: string,
  workspace: string | undefined,
  client?: ClientInfo | null,
  repo?: string,
): Promise<McpSession> {
  if (!api) {
    throw new AppError({
      code: "api_unavailable",
      type: "internal",
      message: "uploads-api is not bound to this worker.",
      expose: false,
    });
  }
  const path = workspace
    ? `/v1/workspaces/${encodeURIComponent(workspace)}/mcp/session`
    : "/v1/mcp/session";
  const url = new URL(path, API_ORIGIN);
  if (repo) url.searchParams.set("repo", repo);
  if (client) {
    url.searchParams.set("clientName", client.clientName);
    if (client.clientVersion) url.searchParams.set("clientVersion", client.clientVersion);
  }
  const response = await api.fetch(url.href, { headers: { Authorization: authorization } });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw fromWire(payload);
  return payload as McpSession;
}
