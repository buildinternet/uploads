/**
 * Who uploaded to a workspace recently without being one of its members:
 * the people repo-collaborator.ts lets in for a linked repo's files, plus
 * anyone who has since left. Settings → Access lists them under the
 * "Repo collaborators can upload" switch, so an admin can see what the
 * switch allows before deciding on it.
 *
 * Read from the `gh.uploader-id` and `gh.uploader` tags that uploads with
 * GitHub context carry (uploader-identity.ts). Every collaborator upload is
 * a `gh/` key with that context, so none is missed; an untagged upload has
 * no user to report.
 */
import type { D1Queryable } from "./db-session";

/** How far back the list looks. */
export const OUTSIDE_UPLOADERS_DAYS = 30;

/** At most this many people, most recent first. */
const OUTSIDE_UPLOADERS_MAX = 20;

/**
 * Uploaders read from D1 before members are dropped. Generous, so a
 * workspace whose members upload a lot still has room for outsiders.
 */
const UPLOADERS_SCAN = 200;

export interface OutsideUploader {
  /** GitHub login, when the upload recorded one. */
  login: string | null;
  uploads: number;
  lastUploadAt: string;
}

interface UploaderRow {
  user_id: string;
  login: string | null;
  uploads: number;
  last_at: string;
}

/**
 * People who uploaded to `workspace` in the last `OUTSIDE_UPLOADERS_DAYS`
 * days and are not in `memberIds`, most recent first.
 */
export async function outsideUploaders(
  db: D1Queryable,
  workspace: string,
  memberIds: ReadonlySet<string>,
  now: Date = new Date(),
): Promise<OutsideUploader[]> {
  const since = new Date(now.getTime() - OUTSIDE_UPLOADERS_DAYS * 86_400_000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT u.meta_value AS user_id,
              -- Bare column: SQLite takes it from the row MAX(u.updated_at)
              -- picked, so this is the login on the latest upload.
              l.meta_value AS login,
              COUNT(*) AS uploads,
              MAX(u.updated_at) AS last_at
       FROM file_metadata u
       LEFT JOIN file_metadata l
         ON l.workspace = u.workspace AND l.object_key = u.object_key AND l.meta_key = 'gh.uploader'
       WHERE u.workspace = ? AND u.meta_key = 'gh.uploader-id'
         AND trim(u.meta_value) != '' AND u.updated_at >= ?
       GROUP BY u.meta_value
       ORDER BY last_at DESC
       LIMIT ?`,
    )
    .bind(workspace, since, UPLOADERS_SCAN)
    .all<UploaderRow>();
  return (results ?? [])
    .filter((row) => !memberIds.has(row.user_id))
    .slice(0, OUTSIDE_UPLOADERS_MAX)
    .map((row) => ({
      login: row.login?.trim() || null,
      uploads: Number(row.uploads) || 0,
      lastUploadAt: row.last_at,
    }));
}
