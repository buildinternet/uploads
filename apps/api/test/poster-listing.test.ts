import { describe, expect, it } from "vitest";
import { MP4, makePosterEnv, PNG, WORKSPACE } from "./poster-fixtures";
import { listObjects, putObject } from "../src/files-core";

describe("listObjects hides server-owned keys", () => {
  it("omits _internal/ objects from an unprefixed listing", async () => {
    const { env, ws } = makePosterEnv();
    const video = await putObject(env, ws, "videos/clip.mp4", MP4, WORKSPACE);
    const image = await putObject(env, ws, "images/pic.png", PNG, WORKSPACE);

    const listing = await listObjects(env, ws, {});
    expect(listing.items).toHaveLength(2);
    expect(listing.items.some((i) => i.key.startsWith("_internal/"))).toBe(false);
    expect(listing.items.map((i) => i.key).sort()).toEqual([image.key, video.key].sort());
  });

  it("omits them even when _internal/ is asked for explicitly", async () => {
    // prefix: "_internal/" must not be an escape hatch to enumerate them.
    const { env, ws } = makePosterEnv();
    await putObject(env, ws, "videos/clip.mp4", MP4, WORKSPACE);

    const listing = await listObjects(env, ws, { prefix: "_internal/" });
    expect(listing.items).toHaveLength(0);
  });

  it("leaves gh/-prefixed listings unchanged", async () => {
    // The managed comment path must see exactly what it saw before.
    const { env, ws } = makePosterEnv();
    const gh = await putObject(env, ws, "gh/acme/web/pull/12/hero.png", PNG, WORKSPACE);

    const listing = await listObjects(env, ws, { prefix: "gh/" });
    expect(listing.items.map((i) => i.key)).toEqual([gh.key]);
  });

  it("fills a page past hidden keys instead of returning it short", async () => {
    // `_internal/` sorts before lowercase keys, so a limit-1 page used to be
    // the hidden poster alone: empty items plus a cursor.
    const { env, ws } = makePosterEnv();
    const video = await putObject(env, ws, "videos/clip.mp4", MP4, WORKSPACE);

    const listing = await listObjects(env, ws, { limit: 1 });
    expect(listing.items.map((i) => i.key)).toEqual([video.key]);
  });

  it("skips a long run of hidden keys in one jump, then pages on", async () => {
    const { env, ws, bucket } = makePosterEnv();
    for (let i = 0; i < 30; i++) {
      await bucket.put(
        `${ws.prefix ?? ""}_internal/posters/p${String(i).padStart(2, "0")}.jpg`,
        PNG,
      );
    }
    const a = await putObject(env, ws, "images/a.png", PNG, WORKSPACE);
    const b = await putObject(env, ws, "images/b.png", PNG, WORKSPACE);

    const first = await listObjects(env, ws, { limit: 1 });
    expect(first.items.map((i) => i.key)).toEqual([a.key]);
    expect(first.cursor).not.toBeNull();
    const second = await listObjects(env, ws, { limit: 1, cursor: first.cursor! });
    expect(second.items.map((i) => i.key)).toEqual([b.key]);
    const third = await listObjects(env, ws, { limit: 1, cursor: second.cursor ?? undefined });
    expect(second.cursor === null || third.items.length === 0).toBe(true);
  });

  it("still moves forward past a hidden key that sorts after the jump marker", async () => {
    const { env, ws, bucket } = makePosterEnv();
    for (let i = 0; i < 10; i++) {
      await bucket.put(`${ws.prefix ?? ""}_internal/p${i}.jpg`, PNG);
    }
    // Written outside the API: sorts after `_internal/\u{10FFFF}`.
    await bucket.put(`${ws.prefix ?? ""}_internal/\u{10FFFF}z`, PNG);
    const a = await putObject(env, ws, "images/a.png", PNG, WORKSPACE);
    const b = await putObject(env, ws, "images/b.png", PNG, WORKSPACE);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 6; page++) {
      const result = await listObjects(env, ws, { limit: 1, cursor });
      seen.push(...result.items.map((i) => i.key));
      if (!result.cursor) break;
      cursor = result.cursor;
    }
    expect(seen).toEqual([a.key, b.key]);
  });
});
