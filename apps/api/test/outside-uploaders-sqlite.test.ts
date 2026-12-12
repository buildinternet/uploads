/**
 * `outsideUploaders` against real SQL: people who uploaded lately without
 * being members, read from the uploader tags in `file_metadata`.
 */
import { describe, expect, it } from "vitest";
import { outsideUploaders } from "../src/outside-uploaders";
import { SqliteD1, database } from "./helpers/sqlite-d1";

const MIGRATION = "migrations/20260713210559_file_metadata.sql";
const NOW = new Date("2026-12-11T12:00:00.000Z");

function seed(sqlite: SqliteD1, rows: [string, string, string, string, string][]) {
  const insert = sqlite.db.prepare(
    "INSERT INTO file_metadata (workspace, object_key, meta_key, meta_value, updated_at) VALUES (?, ?, ?, ?, ?)",
  );
  for (const row of rows) insert.run(...row);
}

function upload(ws: string, key: string, userId: string, login: string | null, at: string) {
  const rows: [string, string, string, string, string][] = [
    [ws, key, "gh.uploader-id", userId, at],
  ];
  if (login) rows.push([ws, key, "gh.uploader", login, at]);
  return rows;
}

describe("outsideUploaders", () => {
  it("lists recent non-members with their login and count, most recent first", async () => {
    const sqlite = new SqliteD1(MIGRATION);
    seed(sqlite, [
      ...upload("acme", "gh/acme/site/pull/1/a.png", "u-out", "octo", "2026-12-01T00:00:00.000Z"),
      ...upload("acme", "gh/acme/site/pull/1/b.png", "u-out", "octo", "2026-12-02T00:00:00.000Z"),
      ...upload("acme", "gh/acme/site/pull/2/a.png", "u-left", null, "2026-12-10T00:00:00.000Z"),
      ...upload("acme", "gh/acme/site/pull/3/a.png", "u-member", "me", "2026-12-11T00:00:00.000Z"),
      // Too old, and another workspace.
      ...upload("acme", "gh/acme/site/pull/0/a.png", "u-old", "old", "2026-10-01T00:00:00.000Z"),
      ...upload("other", "gh/x/y/pull/1/a.png", "u-else", "else", "2026-12-05T00:00:00.000Z"),
    ]);
    const result = await outsideUploaders(database(sqlite), "acme", new Set(["u-member"]), NOW);
    expect(result).toEqual([
      { login: null, uploads: 1, lastUploadAt: "2026-12-10T00:00:00.000Z" },
      { login: "octo", uploads: 2, lastUploadAt: "2026-12-02T00:00:00.000Z" },
    ]);
  });

  it("is empty when only members uploaded", async () => {
    const sqlite = new SqliteD1(MIGRATION);
    seed(
      sqlite,
      upload("acme", "gh/acme/site/pull/1/a.png", "u-member", "me", "2026-12-01T00:00:00.000Z"),
    );
    expect(await outsideUploaders(database(sqlite), "acme", new Set(["u-member"]), NOW)).toEqual(
      [],
    );
  });
});
