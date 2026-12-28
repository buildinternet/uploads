/// <reference types="node" />

import { describe, expect, it } from "vitest";
import { replaceFileMetadata } from "../src/file-metadata";
import {
  MAX_FEEDS_PER_WORKSPACE,
  createFeed,
  deleteFeedsForWorkspace,
  findFeedByRepoPath,
  getFeed,
  listFeeds,
  resolvePublicFeed,
  softDeleteFeed,
} from "../src/feeds";
import { findLatestRepoScreenshots } from "../src/feed-service";
import { SqliteD1, database } from "./helpers/sqlite-d1";

const MIGRATIONS = [
  "migrations/20260713210559_file_metadata.sql",
  "migrations/20260915120000_feeds.sql",
  "migrations/20260915153000_feeds_number.sql",
  "migrations/20261004120000_feeds_source.sql",
];

function newSqlite(): SqliteD1 {
  return new SqliteD1(MIGRATIONS);
}

describe("feed persistence against SQLite", () => {
  it("creates a durable feed, reuses the same repo+path slot, and isolates tenants", async () => {
    const sqlite = newSqlite();
    try {
      const db = database(sqlite);
      const first = await createFeed(db, {
        workspace: "alpha",
        repo: "BuildInternet/Uploads",
        now: new Date("2026-09-15T12:00:00Z"),
      });
      expect(first.status).toBe("ok");
      if (first.status !== "ok") throw new Error("create failed");
      expect(first.created).toBe(true);
      expect(first.value.repo).toBe("buildinternet/uploads");
      expect(first.value.path).toBe("");
      expect(first.value.number).toBe(0);
      expect(first.value.kind).toBe("");
      expect(first.value.id).toMatch(/^feed_[A-Za-z0-9_-]{22}$/);

      const again = await createFeed(db, {
        workspace: "alpha",
        repo: "buildinternet/uploads",
      });
      expect(again.status).toBe("ok");
      if (again.status !== "ok") throw new Error("reuse failed");
      expect(again.created).toBe(false);
      expect(again.value.id).toBe(first.value.id);

      const otherPath = await createFeed(db, {
        workspace: "alpha",
        repo: "buildinternet/uploads",
        path: "/settings",
      });
      expect(otherPath.status).toBe("ok");
      if (otherPath.status !== "ok") throw new Error("path create failed");
      expect(otherPath.created).toBe(true);
      expect(otherPath.value.id).not.toBe(first.value.id);

      expect(await getFeed(db, "beta", first.value.id)).toBeNull();
      expect(await resolvePublicFeed(db, first.value.id)).toMatchObject({
        id: first.value.id,
        workspace: "alpha",
      });
    } finally {
      sqlite.close();
    }
  });

  it("rejects an invalid repo and a non-printable path", async () => {
    const sqlite = newSqlite();
    try {
      const db = database(sqlite);
      expect(await createFeed(db, { workspace: "alpha", repo: "not-a-repo" })).toMatchObject({
        status: "invalid",
        field: "repo",
      });
      expect(
        await createFeed(db, { workspace: "alpha", repo: "acme/app", path: "ok\nnope" }),
      ).toMatchObject({ status: "invalid", field: "path" });
      expect(
        await createFeed(db, { workspace: "alpha", repo: "acme/app", number: 0 }),
      ).toMatchObject({ status: "invalid", field: "number" });
      expect(
        await createFeed(db, { workspace: "alpha", repo: "acme/app", pr: 1, issue: 2 }),
      ).toMatchObject({ status: "invalid", field: "number" });
    } finally {
      sqlite.close();
    }
  });

  it("lists newest first, soft-deletes, and lets the slot be reused after delete", async () => {
    const sqlite = newSqlite();
    try {
      const db = database(sqlite);
      const older = await createFeed(db, {
        workspace: "alpha",
        repo: "acme/one",
        now: new Date("2026-09-15T10:00:00Z"),
      });
      const newer = await createFeed(db, {
        workspace: "alpha",
        repo: "acme/two",
        now: new Date("2026-09-15T11:00:00Z"),
      });
      expect(older.status).toBe("ok");
      expect(newer.status).toBe("ok");
      if (older.status !== "ok" || newer.status !== "ok") throw new Error("create failed");

      const page = await listFeeds(db, "alpha", { limit: 1 });
      expect(page.feeds.map((feed) => feed.id)).toEqual([newer.value.id]);
      expect(page.nextCursor).toEqual({
        createdAt: newer.value.created_at,
        id: newer.value.id,
      });
      const rest = await listFeeds(db, "alpha", { limit: 10, cursor: page.nextCursor! });
      expect(rest.feeds.map((feed) => feed.id)).toEqual([older.value.id]);
      expect(rest.nextCursor).toBeNull();

      const deleted = await softDeleteFeed(db, "alpha", older.value.id);
      expect(deleted.status).toBe("ok");
      expect(await getFeed(db, "alpha", older.value.id)).toBeNull();
      expect(await resolvePublicFeed(db, older.value.id)).toBeNull();

      const recreated = await createFeed(db, { workspace: "alpha", repo: "acme/one" });
      expect(recreated.status).toBe("ok");
      if (recreated.status !== "ok") throw new Error("recreate failed");
      expect(recreated.created).toBe(true);
      expect(recreated.value.id).not.toBe(older.value.id);
    } finally {
      sqlite.close();
    }
  });

  it("enforces the per-workspace cap and hard-deletes on workspace teardown", async () => {
    const sqlite = newSqlite();
    try {
      const db = database(sqlite);
      for (let i = 0; i < MAX_FEEDS_PER_WORKSPACE; i++) {
        const created = await createFeed(db, { workspace: "alpha", repo: `acme/app${i}` });
        expect(created.status).toBe("ok");
      }
      expect(await createFeed(db, { workspace: "alpha", repo: "acme/overflow" })).toMatchObject({
        status: "limit",
        limit: MAX_FEEDS_PER_WORKSPACE,
      });
      const other = await createFeed(db, { workspace: "beta", repo: "acme/app" });
      expect(other.status).toBe("ok");

      const removed = await deleteFeedsForWorkspace(db, "alpha");
      expect(removed.feeds).toBe(MAX_FEEDS_PER_WORKSPACE);
      expect(await findFeedByRepoPath(db, "alpha", "acme/app0", "")).toBeNull();
      expect(other.status === "ok" && (await getFeed(db, "beta", other.value.id))).toMatchObject({
        repo: "acme/app",
      });
    } finally {
      sqlite.close();
    }
  });

  it("lists newest gh.repo matches, drops promoted shadows, and filters by path", async () => {
    const sqlite = newSqlite();
    try {
      const db = database(sqlite);
      await replaceFileMetadata(db, "alpha", "gh/acme/app/pull/1/old.png", {
        "gh.repo": "acme/app",
        path: "/settings",
      });
      // Stamp older updated_at so the later row wins newest-first.
      sqlite.db
        .prepare(`UPDATE file_metadata SET updated_at = ? WHERE workspace = ? AND object_key = ?`)
        .run("2026-09-01T00:00:00.000Z", "alpha", "gh/acme/app/pull/1/old.png");

      await replaceFileMetadata(db, "alpha", "gh/acme/app/pull/2/new.png", {
        "gh.repo": "acme/app",
        path: "/billing",
        state: "after",
      });
      await replaceFileMetadata(db, "alpha", "gh/acme/app/branch/feat/shadow.png", {
        "gh.repo": "acme/app",
        path: "/settings",
        "gh.status": "promoted",
      });
      await replaceFileMetadata(db, "alpha", "gh/other/app/pull/1/skip.png", {
        "gh.repo": "other/app",
        path: "/settings",
      });

      const latest = await findLatestRepoScreenshots(db, "alpha", { repo: "acme/app" });
      expect(latest.map((row) => row.key)).toEqual([
        "gh/acme/app/pull/2/new.png",
        "gh/acme/app/pull/1/old.png",
      ]);
      expect(latest[0]?.metadata.state).toBe("after");

      const settings = await findLatestRepoScreenshots(db, "alpha", {
        repo: "acme/app",
        path: "/settings",
      });
      expect(settings.map((row) => row.key)).toEqual(["gh/acme/app/pull/1/old.png"]);
    } finally {
      sqlite.close();
    }
  });

  it("creates a PR-scoped feed, reuses that number, and filters on gh.number", async () => {
    const sqlite = newSqlite();
    try {
      const db = database(sqlite);
      await replaceFileMetadata(db, "alpha", "gh/acme/app/pull/1/one.png", {
        "gh.repo": "acme/app",
        "gh.number": "1",
        "gh.kind": "pull",
      });
      await replaceFileMetadata(db, "alpha", "gh/acme/app/pull/2/two.png", {
        "gh.repo": "acme/app",
        "gh.number": "2",
        "gh.kind": "pull",
      });

      const created = await createFeed(db, {
        workspace: "alpha",
        repo: "acme/app",
        pr: 1,
      });
      expect(created.status).toBe("ok");
      if (created.status !== "ok") throw new Error("create failed");
      expect(created.created).toBe(true);
      expect(created.value.number).toBe(1);
      expect(created.value.kind).toBe("pull");

      const again = await createFeed(db, {
        workspace: "alpha",
        repo: "acme/app",
        number: 1,
      });
      expect(again.status).toBe("ok");
      if (again.status !== "ok") throw new Error("reuse failed");
      expect(again.created).toBe(false);
      expect(again.value.id).toBe(created.value.id);

      const other = await createFeed(db, { workspace: "alpha", repo: "acme/app", issue: 2 });
      expect(other.status).toBe("ok");
      if (other.status !== "ok") throw new Error("other create failed");
      expect(other.created).toBe(true);
      expect(other.value.id).not.toBe(created.value.id);
      expect(other.value.kind).toBe("issue");

      const repoWide = await createFeed(db, { workspace: "alpha", repo: "acme/app" });
      expect(repoWide.status).toBe("ok");
      if (repoWide.status !== "ok") throw new Error("repo-wide create failed");
      expect(repoWide.value.id).not.toBe(created.value.id);

      const prOne = await findLatestRepoScreenshots(db, "alpha", { repo: "acme/app", number: 1 });
      expect(prOne.map((row) => row.key)).toEqual(["gh/acme/app/pull/1/one.png"]);
    } finally {
      sqlite.close();
    }
  });

  it("leaves PR/issue-scoped feeds uncapped and caps repo-scoped user feeds at 50", async () => {
    const sqlite = newSqlite();
    try {
      const db = database(sqlite);
      for (let i = 0; i < MAX_FEEDS_PER_WORKSPACE; i++) {
        const created = await createFeed(db, { workspace: "alpha", repo: `acme/app${i}` });
        expect(created).toMatchObject({ status: "ok", value: { source: "user" } });
      }
      expect(await createFeed(db, { workspace: "alpha", repo: "acme/overflow" })).toEqual({
        status: "limit",
        limit: MAX_FEEDS_PER_WORKSPACE,
      });
      // The full repo-scoped quota does not block PR or issue feeds, and
      // they have no quota of their own: 60 user-created PR feeds all succeed.
      for (let n = 1; n <= 60; n++) {
        expect(await createFeed(db, { workspace: "alpha", repo: "acme/web", pr: n })).toMatchObject(
          {
            status: "ok",
            created: true,
            value: { source: "user" },
          },
        );
      }
      expect(
        await createFeed(db, { workspace: "alpha", repo: "acme/web", issue: 61 }),
      ).toMatchObject({
        status: "ok",
        created: true,
      });
      // Comment sync stays uncapped, repo-scoped included.
      expect(
        await createFeed(db, { workspace: "alpha", repo: "acme/overflow", source: "comment" }),
      ).toMatchObject({ status: "ok", created: true, value: { source: "comment" } });
    } finally {
      sqlite.close();
    }
  });

  it("reuses a comment-sync row for a user create without counting it (index review focus 4)", async () => {
    const sqlite = newSqlite();
    try {
      const db = database(sqlite);
      const comment = await createFeed(db, {
        workspace: "alpha",
        repo: "acme/web",
        issue: 7,
        source: "comment",
      });
      if (comment.status !== "ok") throw new Error("comment create failed");
      for (let i = 0; i < MAX_FEEDS_PER_WORKSPACE; i++) {
        await createFeed(db, { workspace: "alpha", repo: `acme/app${i}` });
      }

      const user = await createFeed(db, { workspace: "alpha", repo: "Acme/Web", pr: 7 });
      expect(user).toMatchObject({
        status: "ok",
        created: false,
        value: { id: comment.value.id, source: "comment", kind: "issue" },
      });
      const byNumber = await createFeed(db, { workspace: "alpha", repo: "acme/web", number: 7 });
      expect(byNumber).toMatchObject({ status: "ok", value: { id: comment.value.id } });

      const counted = sqlite.db
        .prepare(
          `SELECT COUNT(*) AS n FROM feeds
           WHERE workspace = 'alpha' AND deleted_at IS NULL AND number = 0`,
        )
        .get() as { n: number };
      expect(counted.n).toBe(MAX_FEEDS_PER_WORKSPACE);
    } finally {
      sqlite.close();
    }
  });

  it("recreates a revoked link with the source of whoever creates the new row", async () => {
    const sqlite = newSqlite();
    try {
      const db = database(sqlite);
      const comment = await createFeed(db, {
        workspace: "alpha",
        repo: "acme/web",
        pr: 1,
        source: "comment",
      });
      if (comment.status !== "ok") throw new Error("create failed");
      await softDeleteFeed(db, "alpha", comment.value.id);
      const resynced = await createFeed(db, {
        workspace: "alpha",
        repo: "acme/web",
        pr: 1,
        source: "comment",
      });
      expect(resynced).toMatchObject({ status: "ok", created: true, value: { source: "comment" } });
      if (resynced.status !== "ok") throw new Error("recreate failed");
      expect(resynced.value.id).not.toBe(comment.value.id);

      const user = await createFeed(db, { workspace: "alpha", repo: "acme/web", pr: 2 });
      if (user.status !== "ok") throw new Error("create failed");
      await softDeleteFeed(db, "alpha", user.value.id);
      const synced = await createFeed(db, {
        workspace: "alpha",
        repo: "acme/web",
        pr: 2,
        source: "comment",
      });
      expect(synced).toMatchObject({ status: "ok", created: true, value: { source: "comment" } });
    } finally {
      sqlite.close();
    }
  });

  it("returns the same row to concurrent creates for one scope", async () => {
    const sqlite = newSqlite();
    try {
      const db = database(sqlite);
      const input = { workspace: "alpha", repo: "acme/web", pr: 9, source: "comment" } as const;
      const results = await Promise.all([createFeed(db, input), createFeed(db, input)]);
      const ok = results.map((result) => {
        if (result.status !== "ok") throw new Error("create failed");
        return result;
      });
      expect(ok.map((result) => result.created).sort()).toEqual([false, true]);
      expect(ok[0]!.value).toEqual(ok[1]!.value);
      expect((await listFeeds(db, "alpha")).feeds).toHaveLength(1);
    } finally {
      sqlite.close();
    }
  });

  it("maps legacy NULL-source rows to null and counts repo-scoped ones toward the cap", async () => {
    const sqlite = newSqlite();
    try {
      const db = database(sqlite);
      sqlite.db
        .prepare(
          `INSERT INTO feeds (id, workspace, repo, path, number, kind, created_at, updated_at, deleted_at)
           VALUES ('feed_legacylegacylegacy0000', 'alpha', 'acme/old', '', 0, '', '2026-09-20T00:00:00Z', '2026-09-20T00:00:00Z', NULL),
                  ('feed_legacylegacylegacy0001', 'alpha', 'acme/old', '', 5, 'pull', '2026-09-20T00:00:00Z', '2026-09-20T00:00:00Z', NULL)`,
        )
        .run();
      expect(await getFeed(db, "alpha", "feed_legacylegacylegacy0000")).toMatchObject({
        source: null,
      });
      // The legacy repo-scoped row takes one of the 50 slots; the legacy PR row does not.
      for (let i = 0; i < MAX_FEEDS_PER_WORKSPACE - 1; i++) {
        const created = await createFeed(db, { workspace: "alpha", repo: `acme/app${i}` });
        expect(created.status).toBe("ok");
      }
      expect(await createFeed(db, { workspace: "alpha", repo: "acme/overflow" })).toEqual({
        status: "limit",
        limit: MAX_FEEDS_PER_WORKSPACE,
      });
    } finally {
      sqlite.close();
    }
  });
});
