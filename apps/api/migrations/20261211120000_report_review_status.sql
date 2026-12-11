-- Operator review status for feedback reports (`uploads report`, the hosted
-- MCP `feedback` tool). Read and set by the operator MCP server (apps/ops:
-- list_feedback / set_feedback_status). Internal only: the sender is never
-- told. `status_updated_by` is the operator's Better Auth user id.
ALTER TABLE uploads_cli_reports ADD COLUMN status TEXT NOT NULL DEFAULT 'open';
ALTER TABLE uploads_cli_reports ADD COLUMN status_note TEXT;
ALTER TABLE uploads_cli_reports ADD COLUMN status_updated_at TEXT;
ALTER TABLE uploads_cli_reports ADD COLUMN status_updated_by TEXT;

-- list_feedback filters by status, newest first.
CREATE INDEX uploads_cli_reports_status_created_idx
  ON uploads_cli_reports (status, created_at);
