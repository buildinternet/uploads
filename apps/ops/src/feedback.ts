/**
 * Feedback reports (`uploads report`, the stdio MCP `report` tool, the hosted
 * MCP `feedback` tool), stored by uploads-api in `uploads_cli_reports`
 * (apps/api/src/routes/reports.ts), and the operators' review status on each.
 * Both queries use `uploads_cli_reports_status_created_idx` or
 * `uploads_cli_reports_created_idx` (migration 20261211120000).
 */

export const FEEDBACK_STATUSES = ["open", "addressed", "wont_fix"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

/** Long messages are cut so a page of feedback fits a client's tool-result cap. */
export const MESSAGE_PREVIEW_CHARS = 600;

export interface FeedbackFilter {
  status?: FeedbackStatus;
  type?: string;
  surface?: string;
  workspace?: string;
  since?: string;
  until?: string;
  limit: number;
}

interface FeedbackRow {
  id: string;
  created_at: string;
  message: string;
  type: string;
  surface: string;
  client_kind: string | null;
  contact: string | null;
  follow_up_ok: number | null;
  workspace: string | null;
  user_id: string | null;
  user_email: string | null;
  user_name: string | null;
  cli_version: string | null;
  os: string | null;
  command: string | null;
  error_code: string | null;
  attachment_filename: string | null;
  attachment_bytes: number | null;
  status: string;
  status_note: string | null;
  status_updated_at: string | null;
}

export async function listFeedback(db: D1Database, filter: FeedbackFilter) {
  const where: string[] = [];
  const binds: unknown[] = [];
  const add = (sql: string, value: unknown) => {
    where.push(sql);
    binds.push(value);
  };
  if (filter.status) add("r.status = ?", filter.status);
  if (filter.since) add("r.created_at >= ?", filter.since);
  if (filter.until) add("r.created_at < ?", filter.until);
  if (filter.type) add("r.type = ?", filter.type);
  if (filter.surface) add("r.surface = ?", filter.surface);
  if (filter.workspace) add("r.workspace = ?", filter.workspace);
  const { results } = await db
    .prepare(
      `SELECT r.id, r.created_at, r.message, r.type, r.surface, r.client_kind, r.contact,
              r.follow_up_ok, r.workspace, r.user_id, u.email AS user_email, u.name AS user_name,
              r.cli_version, r.os, r.command, r.error_code, r.attachment_filename,
              r.attachment_bytes, r.status, r.status_note, r.status_updated_at
       FROM uploads_cli_reports r LEFT JOIN "user" u ON u.id = r.user_id
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY r.created_at DESC
       LIMIT ?`,
    )
    .bind(...binds, filter.limit)
    .all<FeedbackRow>();
  return {
    feedback: results.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      type: r.type,
      surface: r.surface,
      clientKind: r.client_kind,
      message:
        r.message.length > MESSAGE_PREVIEW_CHARS
          ? `${r.message.slice(0, MESSAGE_PREVIEW_CHARS)}…`
          : r.message,
      sender: {
        workspace: r.workspace,
        userId: r.user_id,
        email: r.user_email,
        name: r.user_name,
        contact: r.contact,
        followUpOk: r.follow_up_ok === null ? null : r.follow_up_ok === 1,
      },
      context: {
        cliVersion: r.cli_version,
        os: r.os,
        command: r.command,
        errorCode: r.error_code,
        attachment: r.attachment_filename
          ? { filename: r.attachment_filename, bytes: r.attachment_bytes }
          : null,
      },
      review: { status: r.status, note: r.status_note, updatedAt: r.status_updated_at },
    })),
  };
}

/**
 * Records where pieces of feedback stand. Marking it open again clears the
 * note. Returns the ids it changed and the ones it didn't find.
 */
export async function setFeedbackStatus(
  db: D1Database,
  input: { ids: string[]; status: FeedbackStatus; note?: string; operatorId: string },
  now = new Date(),
) {
  const ids = [...new Set(input.ids)];
  const note = input.status === "open" ? null : (input.note?.trim() ?? null) || null;
  const placeholders = ids.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `UPDATE uploads_cli_reports
       SET status = ?, status_note = ?, status_updated_at = ?, status_updated_by = ?
       WHERE id IN (${placeholders})
       RETURNING id`,
    )
    .bind(input.status, note, now.toISOString(), input.operatorId, ...ids)
    .all<{ id: string }>();
  const updated = results.map((r) => r.id);
  const found = new Set(updated);
  return {
    status: input.status,
    note,
    updated,
    notFound: ids.filter((id) => !found.has(id)),
  };
}
