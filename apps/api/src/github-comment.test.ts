/// <reference types="node" />

import { afterEach, describe, expect, it, vi } from "vitest";
import { gatherCommentBody, upsertBotComment } from "./github-comment";
import { ATTACHMENTS_MARKER, attachmentsMarker, ghPrivateKeyPrefix } from "./github-comment-render";
import { findFeedByScope } from "./feeds";
import { feedItemIdFor } from "@uploads/comment-render/scope";
import { addExternalReference, addGalleryItem, createGallery } from "./galleries";
import { recordContentHash } from "./content-hash";
import { replaceFileMetadata, setServerFileMetadata } from "./file-metadata";
import { objectPublicUrls, storageConfig } from "./storage";
import { posterKeyFor } from "./poster";
import { getOrMintPrefixId } from "./github-private-prefixes";
import { detachAttachment, recordAttachment } from "./github-attachment-index";
import { SHADOW_TIMEOUT_MS } from "./github-attachment-shadow";
import { recordIngestedAsset } from "./github-ingest-ledger";
import type { WorkspaceRecord } from "./workspace";
import { FakeR2Bucket } from "../test/fake-r2";
import { PASSWORD_PROTECTED_PDF } from "../test/pdf-fixture";
import { FakeKv } from "../test/fake-kv";
import { SqliteD1, database } from "../test/helpers/sqlite-d1";

const MIGRATION = [
  "migrations/20260711180000_galleries.sql",
  "migrations/20260713210559_file_metadata.sql",
  "migrations/20260811120000_github_ingested_assets.sql",
  "migrations/20260811210000_github_private_prefixes.sql",
  "migrations/20260903120000_github_attachments.sql",
  "migrations/20261027120000_github_attachments_size.sql",
  "migrations/20260915120000_feeds.sql",
  "migrations/20260915153000_feeds_number.sql",
  "migrations/20261004120000_feeds_source.sql",
  "migrations/20260724140000_file_content_hash.sql",
  "migrations/20261028120000_file_events.sql",
  "migrations/20261028140000_blob_hold.sql",
];
const PRAGMAS = ["PRAGMA foreign_keys = ON"];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeTestEnv() {
  const sqlite = new SqliteD1(MIGRATION, PRAGMAS);
  const bucket = new FakeR2Bucket();
  const kv = new FakeKv();
  const ws: WorkspaceRecord = {
    provider: "r2",
    bucket: "shared",
    binding: "UPLOADS_DEFAULT",
    prefix: "acme/",
    publicBaseUrl: "https://storage.uploads.sh",
  };
  const env = {
    DB: database(sqlite),
    WEB_ORIGIN: "https://uploads.test",
    UPLOADS_DEFAULT: bucket,
    GITHUB_CACHE: kv,
  } as unknown as Env;
  return { env, ws, workspaceName: "acme", bucket, kv, sqlite };
}

/** `ws` with an active lane plus one fallback lane (`lane_fallback1`) backed by `bucket`. */
function withFallbackLane(env: Env, ws: WorkspaceRecord, bucket: FakeR2Bucket): WorkspaceRecord {
  (env as unknown as Record<string, FakeR2Bucket>).UPLOADS_FALLBACK = bucket;
  return {
    ...ws,
    storageLaneId: "lane_active1",
    storageLanes: [
      {
        id: "lane_fallback1",
        provider: "r2",
        bucket: "customer-bucket",
        binding: "UPLOADS_FALLBACK",
        lastActiveAt: "2026-08-01T00:00:00.000Z",
        publicBaseUrl: "https://storage.customer.example.com",
      },
    ],
  };
}

/** Generate a throwaway RSA key and return its PKCS#8 PEM (mirrors github-app.test.ts's testKeyPair). */
async function testPem(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer;
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  const lines = b64.match(/.{1,64}/g)!.join("\n");
  return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----\n`;
}

function fakeFetch(routes: Record<string, (init: RequestInit) => Response>): typeof fetch {
  return (async (url: string, init: RequestInit = {}) => {
    for (const [pattern, handler] of Object.entries(routes)) {
      if (url.includes(pattern)) return handler(init);
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("gatherCommentBody", () => {
  it("returns the empty-state body (no skip) when nothing is staged", async () => {
    const { env, ws, workspaceName } = makeTestEnv();
    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    expect(result.count).toBe(0);
    expect(result.body).toContain("_No attachments are currently associated");
    expect(result.body).toContain("<code>uploads put &lt;file&gt; --pr 12</code>");
  });

  it("swaps in the no-uploads how-to when an empty PR changes uiPaths", async () => {
    const { env, ws, workspaceName, kv } = makeTestEnv();
    Object.assign(env, {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "unused",
      GITHUB_APP_HOME_INSTALLATION_ID: "777",
    });
    kv.store.set("repocfg:acme/web", {
      value: JSON.stringify({
        found: true,
        path: ".uploads.yml",
        config: { uiPaths: ["apps/web/**"] },
        warnings: [],
      }),
    });
    kv.store.set("ghinst:acme/web", { value: "42" });
    kv.store.set("ghtok:42", { value: "tok" });
    vi.stubGlobal(
      "fetch",
      fakeFetch({
        "/pulls/12/files": () =>
          Response.json([{ filename: "apps/web/a.astro" }, { filename: "apps/api/b.ts" }]),
      }),
    );
    try {
      const target = { repo: "acme/web", num: 12, kind: "pull" as const };
      const result = await gatherCommentBody(env, ws, workspaceName, target, {
        detectUiChanges: true,
      });
      expect(result).toMatchObject({ count: 0, noUploads: true, uiFiles: ["apps/web/a.astro"] });
      expect(result.body).toContain("**No uploads on this PR yet**");
      expect(result.body.startsWith(attachmentsMarker(workspaceName))).toBe(true);

      // Turned off for the workspace: the check still learns about the UI
      // files, but the comment keeps the neutral empty state.
      const off = await gatherCommentBody(
        env,
        { ...ws, githubNoUploadsComment: false },
        workspaceName,
        target,
        { detectUiChanges: true },
      );
      expect(off).toMatchObject({ noUploads: false, uiFiles: ["apps/web/a.astro"] });
      expect(off.body).toContain("_No attachments are currently associated");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("counts images committed to the repo and linked from the PR", async () => {
    const { env, ws, workspaceName, kv } = makeTestEnv();
    Object.assign(env, {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "unused",
      GITHUB_APP_HOME_INSTALLATION_ID: "777",
    });
    kv.store.set("repocfg:acme/web", {
      value: JSON.stringify({
        found: true,
        path: ".uploads.yml",
        config: { uiPaths: ["apps/web/**"], checkRequire: ["uploads"] },
        warnings: [],
      }),
    });
    kv.store.set("ghinst:acme/web", { value: "42" });
    kv.store.set("ghtok:42", { value: "tok" });
    const body = [
      "![page](https://github.com/acme/web/blob/e8f02ef/.github/pr-screenshots/12/page.png?raw=true)",
      '<img width="260" src="https://github.com/acme/web/blob/e8f02ef/.github/pr-screenshots/12/mobile.png?raw=true">',
      "![other repo](https://github.com/acme/elsewhere/blob/main/shot.png?raw=true)",
      "[source](https://github.com/acme/web/blob/main/apps/web/a.astro)",
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      fakeFetch({
        "/pulls/12/files": () => Response.json([{ filename: "apps/web/a.astro" }]),
        "/issues/12/labels": () => Response.json([]),
        "/issues/12/comments": () =>
          Response.json([
            {
              body: "https://raw.githubusercontent.com/acme/web/e8f02ef/docs/after.gif",
              user: { type: "User" },
            },
          ]),
        "/issues/12": () => Response.json({ body }),
      }),
    );
    try {
      const target = { repo: "acme/web", num: 12, kind: "pull" as const };
      const result = await gatherCommentBody(env, ws, workspaceName, target, {
        detectUiChanges: true,
      });
      // Two in the description and one in a comment; the other repo's image and the source link don't count.
      expect(result).toMatchObject({ count: 0, githubAttachments: 3, noUploads: false });
      expect(result.requirement?.checklist).toEqual([{ label: "Uploads", met: true }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("counts images in pull request artifacts, from bots too, but not our own mirror", async () => {
    const { env, ws, workspaceName, kv } = makeTestEnv();
    Object.assign(env, {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "unused",
      GITHUB_APP_HOME_INSTALLATION_ID: "777",
    });
    kv.store.set("repocfg:acme/web", {
      value: JSON.stringify({
        found: true,
        path: ".uploads.yml",
        config: { uiPaths: ["apps/web/**"], checkRequire: ["uploads"] },
        warnings: [],
      }),
    });
    kv.store.set("ghinst:acme/web", { value: "42" });
    kv.store.set("ghtok:42", { value: "tok" });
    const shot =
      "![shot](https://github.com/user-attachments/assets/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b)";
    vi.stubGlobal(
      "fetch",
      fakeFetch({
        "/pulls/12/files": () => Response.json([{ filename: "apps/web/a.astro" }]),
        "/pulls/12/artifacts": () =>
          Response.json([
            { name: "visual diff", type: "generic", body: shot, creator: { login: "ci[bot]" } },
            { name: "uploads.sh media", type: "generic", body: shot.replace("0f1e", "1f1e") },
            { name: "report", type: "embedded_html", body: shot.replace("0f1e", "2f1e") },
          ]),
        "/issues/12/labels": () => Response.json([]),
        "/issues/12/comments": () => Response.json([]),
        "/issues/12": () => Response.json({ body: "Fixes the header" }),
      }),
    );
    try {
      const target = { repo: "acme/web", num: 12, kind: "pull" as const };
      const result = await gatherCommentBody(env, ws, workspaceName, target, {
        detectUiChanges: true,
      });
      expect(result).toMatchObject({ count: 0, githubAttachments: 1, noUploads: false });
      expect(result.requirement?.checklist).toEqual([{ label: "Uploads", met: true }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("counts screenshots attached on GitHub in place of uploads", async () => {
    const { env, ws, workspaceName, kv } = makeTestEnv();
    Object.assign(env, {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "unused",
      GITHUB_APP_HOME_INSTALLATION_ID: "777",
    });
    kv.store.set("repocfg:acme/web", {
      value: JSON.stringify({
        found: true,
        path: ".uploads.yml",
        config: { uiPaths: ["apps/web/**"], checkRequire: ["uploads", "mobile"] },
        warnings: [],
      }),
    });
    kv.store.set("ghinst:acme/web", { value: "42" });
    kv.store.set("ghtok:42", { value: "tok" });
    const shot =
      "![shot](https://github.com/user-attachments/assets/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b)";
    vi.stubGlobal(
      "fetch",
      fakeFetch({
        "/pulls/12/files": () => Response.json([{ filename: "apps/web/a.astro" }]),
        "/issues/12/labels": () => Response.json([]),
        "/issues/12/comments": () =>
          Response.json([
            { body: shot.replace("0f1e", "1f1e"), user: { type: "User" } },
            { body: shot.replace("0f1e", "2f1e"), user: { type: "Bot" } },
          ]),
        "/issues/12": () => Response.json({ body: `Fixes the header\n\n${shot}` }),
      }),
    );
    try {
      const target = { repo: "acme/web", num: 12, kind: "pull" as const };
      const result = await gatherCommentBody(env, ws, workspaceName, target, {
        detectUiChanges: true,
      });
      // The bot's comment doesn't count; mobile still needs uploads.sh, so the how-to stays.
      expect(result).toMatchObject({ count: 0, githubAttachments: 2, noUploads: true });
      expect(result.requirement?.checklist).toEqual([
        { label: "Uploads", met: true },
        { label: "Mobile", met: false },
      ]);

      kv.store.set("repocfg:acme/web", {
        value: JSON.stringify({
          found: true,
          path: ".uploads.yml",
          config: { uiPaths: ["apps/web/**"], checkRequire: ["uploads"] },
          warnings: [],
        }),
      });
      const met = await gatherCommentBody(env, ws, workspaceName, target, {
        detectUiChanges: true,
      });
      expect(met).toMatchObject({ githubAttachments: 2, noUploads: false });
      expect(met.body).not.toContain("No uploads on this PR yet");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("falls back to the built-in UI paths for the check and the how-to", async () => {
    const { env, ws, workspaceName, kv } = makeTestEnv();
    Object.assign(env, {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "unused",
      GITHUB_APP_HOME_INSTALLATION_ID: "777",
    });
    const setRepoConfig = (config: Record<string, unknown>) =>
      kv.store.set("repocfg:acme/web", {
        value: JSON.stringify({ found: true, path: ".uploads.yml", config, warnings: [] }),
      });
    setRepoConfig({});
    kv.store.set("ghinst:acme/web", { value: "42" });
    kv.store.set("ghtok:42", { value: "tok" });
    vi.stubGlobal(
      "fetch",
      fakeFetch({
        "/pulls/12/files": () =>
          Response.json([
            { filename: "src/Button.tsx" },
            { filename: "apps/api/b.ts" },
            { filename: "src/email/welcome.ts" },
          ]),
      }),
    );
    try {
      const target = { repo: "acme/web", num: 12, kind: "pull" as const };
      const result = await gatherCommentBody(env, ws, workspaceName, target, {
        detectUiChanges: true,
      });
      expect(result).toMatchObject({
        noUploads: true,
        uiFiles: ["src/Button.tsx", "src/email/welcome.ts"],
      });
      expect(result.body).toContain("**No uploads on this PR yet**");

      // noUploadsComment: false keeps the built-in list for the check only.
      kv.store.delete("repocfg:acme/web");
      setRepoConfig({ noUploadsComment: false });
      const quiet = await gatherCommentBody(env, ws, workspaceName, target, {
        detectUiChanges: true,
      });
      expect(quiet).toMatchObject({
        noUploads: false,
        uiFiles: ["src/Button.tsx", "src/email/welcome.ts"],
      });
      expect(quiet.body).toContain("_No attachments are currently associated");

      // "always" asks on a PR with no UI files, without naming any.
      vi.stubGlobal(
        "fetch",
        fakeFetch({ "/pulls/12/files": () => Response.json([{ filename: "apps/api/b.ts" }]) }),
      );
      kv.store.delete("repocfg:acme/web");
      setRepoConfig({ noUploadsComment: "always" });
      const always = await gatherCommentBody(env, ws, workspaceName, target, {
        detectUiChanges: true,
      });
      expect(always).toMatchObject({ noUploads: true, uiFiles: [] });
      expect(always.body).toContain("**No uploads on this PR yet**");
      expect(always.body).not.toContain("This PR changes UI files");

      // A repo's explicit empty list turns UI detection off entirely.
      kv.store.delete("repocfg:acme/web");
      setRepoConfig({ uiPaths: [] });
      const optedOut = await gatherCommentBody(env, ws, workspaceName, target, {
        detectUiChanges: true,
      });
      expect(optedOut.uiFiles).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses --issue <num> in the add-media hint for issue targets", async () => {
    const { env, ws, workspaceName } = makeTestEnv();
    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 45,
      kind: "issues",
    });
    expect(result.body).toContain("<code>uploads put &lt;file&gt; --issue 45</code>");
  });

  it("renders the workspace's own attachments under the gh prefix", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    expect(result.body.startsWith(attachmentsMarker(workspaceName))).toBe(true);
    expect(result.body).toContain("hero.png");
    expect(result.count).toBe(1);
  });

  it("also lists objects under active private prefixes, plain first (issue #631)", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    const prefixId = await getOrMintPrefixId(env.DB, "acme/web", "main");
    const target = { repo: "acme/web", num: 12, kind: "pull" as const };
    await bucket.put(`acme/${ghPrivateKeyPrefix(prefixId, target)}private.png`, PNG, {
      httpMetadata: { contentType: "image/png" },
    });

    // No metadata rows for the private object (a raw PUT): the PR head
    // branch's prefix is what finds it.
    const result = await gatherCommentBody(env, ws, workspaceName, target, {
      headBranch: "main",
    });
    expect(result.body.startsWith(attachmentsMarker(workspaceName))).toBe(true);
    expect(result.body).toContain("hero.png");
    expect(result.body).toContain("private.png");
    // Ordering: the plain-prefix object appears before the private one.
    expect(result.body.indexOf("hero.png")).toBeLessThan(result.body.indexOf("private.png"));
    expect(result.count).toBe(2);
  });

  it("lists only the private prefixes that hold this target's objects, not every active prefix in the repo (#934)", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const target = { repo: "acme/web", num: 12, kind: "pull" as const };
    // The prefix the attachment actually lives under, stamped the way
    // `put --pr` / attach / promote stamp it.
    const usedId = await getOrMintPrefixId(env.DB, "acme/web", "feature/shots");
    const key = `${ghPrivateKeyPrefix(usedId, target)}private.png`;
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "image/png" } });
    // The index row every server write path records for a managed key.
    await recordAttachment(env.DB, {
      workspace: workspaceName,
      repo: "acme/web",
      kind: "pull",
      num: 12,
      objectKey: key,
      prefixId: usedId,
      laneId: null,
      source: "put",
    });
    // Many other agent branches minted prefixes in this repo; none hold
    // anything for PR 12.
    for (const branch of ["claude/a", "claude/b", "claude/c", "claude/d"]) {
      await getOrMintPrefixId(env.DB, "acme/web", branch);
    }

    bucket.listCalls = 0;
    const result = await gatherCommentBody(env, ws, workspaceName, target);
    expect(result.body).toContain("private.png");
    expect(result.count).toBe(1);
    // Plain prefix + the one private prefix that holds the object, each
    // with its import folder.
    expect(bucket.listCalls).toBe(4);
  });

  it("never lists another repo's private prefix for the same target number (#934 isolation)", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    // One workspace bound to two private repos, both with a PR 12. Private
    // keys omit the repo, so repo A's prefix must be excluded by ownership,
    // not by key shape.
    const targetA = { repo: "acme/web", num: 12, kind: "pull" as const };
    const targetB = { repo: "acme/api", num: 12, kind: "pull" as const };
    const idA = await getOrMintPrefixId(env.DB, targetA.repo, "feature/a");
    const keyA = `${ghPrivateKeyPrefix(idA, targetA)}secret.png`;
    await bucket.put(`acme/${keyA}`, PNG, { httpMetadata: { contentType: "image/png" } });
    await recordAttachment(env.DB, {
      workspace: workspaceName,
      repo: targetA.repo,
      kind: "pull",
      num: 12,
      objectKey: keyA,
      prefixId: idA,
      laneId: null,
      source: "put",
    });

    bucket.listCalls = 0;
    const result = await gatherCommentBody(env, ws, workspaceName, targetB);
    expect(result.body).not.toContain("secret.png");
    expect(result.count).toBe(0);
    // Plain prefix and its import folder only: repo A's id is not a
    // candidate for repo B.
    expect(bucket.listCalls).toBe(2);
  });

  it("finds a metadata-less private object under the repo-level prefix for an issue target (#934)", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const target = { repo: "acme/web", num: 45, kind: "issues" as const };
    // Issues resolve to the branch-less sentinel prefix (branch = "").
    const sentinelId = await getOrMintPrefixId(env.DB, "acme/web", "");
    await bucket.put(`acme/${ghPrivateKeyPrefix(sentinelId, target)}shot.png`, PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    await getOrMintPrefixId(env.DB, "acme/web", "claude/unrelated");

    bucket.listCalls = 0;
    const result = await gatherCommentBody(env, ws, workspaceName, target);
    expect(result.body).toContain("shot.png");
    expect(result.count).toBe(1);
    expect(bucket.listCalls).toBe(4);
  });

  it("includes imported GitHub attachments, plain and private, but not detached ones", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const target = { repo: "acme/web", num: 12, kind: "pull" as const };
    const sentinelId = await getOrMintPrefixId(env.DB, "acme/web", "");
    const plainKey = "gh/acme-web/pull-12/plain-import.png";
    const privateKey = `gh/private/${sentinelId}/ingest/pull-12/private-import.png`;
    const detachedKey = "gh/acme-web/pull-12/removed-import.png";
    for (const key of [plainKey, privateKey, detachedKey]) {
      await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "image/png" } });
    }
    await replaceFileMetadata(env.DB, workspaceName, detachedKey, { "gh.detached": "true" });

    const result = await gatherCommentBody(env, ws, workspaceName, target);
    expect(result.body).toContain("plain-import.png");
    expect(result.body).toContain("private-import.png");
    expect(result.body).not.toContain("removed-import.png");
    expect(result.count).toBe(2);
  });

  it("links an attachment to its /f/ file page by default (flag absent)", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    const result = await gatherCommentBody(env, { ...ws, name: workspaceName }, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    expect(result.body).toContain(`/f/${workspaceName}/`);
  });

  it("links an attachment to its /f/ file page when the flag is explicitly true", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    const result = await gatherCommentBody(
      env,
      { ...ws, name: workspaceName, githubCommentLinkToFilePage: true },
      workspaceName,
      { repo: "acme/web", num: 12, kind: "pull" },
    );
    expect(result.body).toContain(`/f/${workspaceName}/`);
  });

  it("links an attachment to the raw url when githubCommentLinkToFilePage is false", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    const result = await gatherCommentBody(
      env,
      { ...ws, name: workspaceName, githubCommentLinkToFilePage: false },
      workspaceName,
      { repo: "acme/web", num: 12, kind: "pull" },
    );
    expect(result.body).not.toContain(`/f/${workspaceName}/`);
    expect(result.body).not.toContain("/c/");
    // Falls back to the raw storage url.
    expect(result.body).toContain("storage.uploads.sh");
  });

  it("points tagged PR attachments at the feed item pager and keeps img src on the object URL", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const keyA = "gh/acme/web/pull/12/before.png";
    const keyB = "gh/acme/web/pull/12/after.png";
    await bucket.put(`acme/${keyA}`, PNG, { httpMetadata: { contentType: "image/png" } });
    await bucket.put(`acme/${keyB}`, PNG, { httpMetadata: { contentType: "image/png" } });
    await replaceFileMetadata(env.DB, workspaceName, keyA, {
      "gh.repo": "acme/web",
      "gh.number": "12",
      "gh.kind": "pull",
    });
    await replaceFileMetadata(env.DB, workspaceName, keyB, {
      "gh.repo": "acme/web",
      "gh.number": "12",
      "gh.kind": "pull",
    });

    const target = { repo: "acme/web", num: 12, kind: "pull" as const };
    const first = await gatherCommentBody(
      env,
      { ...ws, name: workspaceName },
      workspaceName,
      target,
    );
    const feed = await findFeedByScope(env.DB, workspaceName, "acme/web", "", 12);
    expect(feed).toBeTruthy();
    expect(feed!.source).toBe("comment");
    const idA = await feedItemIdFor(keyA);
    const idB = await feedItemIdFor(keyB);
    expect(first.body).toContain(`/c/${feed!.id}/${idA}`);
    expect(first.body).toContain(`/c/${feed!.id}/${idB}`);
    expect(first.body).not.toContain(`/f/${workspaceName}/`);
    expect(first.body).toMatch(/<img[^>]+src="https:\/\/(embed|storage)\.uploads\.sh\//);

    const second = await gatherCommentBody(
      env,
      { ...ws, name: workspaceName },
      workspaceName,
      target,
    );
    const reused = await findFeedByScope(env.DB, workspaceName, "acme/web", "", 12);
    expect(reused?.id).toBe(feed!.id);
    expect(second.body).toContain(`/c/${feed!.id}/${idA}`);
  });

  it("keeps /f/ click-through when an attachment is not in the PR feed query", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    const result = await gatherCommentBody(env, { ...ws, name: workspaceName }, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    expect(result.body).toContain(`/f/${workspaceName}/`);
    // The live link line still links `/c/<id>`; the untagged item must not
    // get a `/c/<id>/<item>` link.
    expect(result.body).not.toContain(await feedItemIdFor("gh/acme/web/pull/12/hero.png"));
    expect(result.body).not.toMatch(/\/c\/[^"/]+\//);
  });

  it("renders galleries linked to the PR via an external reference, scoped to the calling workspace", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/screenshots/one.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    const created = await createGallery(env.DB, {
      workspace: workspaceName,
      title: "Launch media",
    });
    if (created.status !== "ok") throw new Error(`create failed: ${created.status}`);
    const item = await addGalleryItem(env.DB, workspaceName, created.value.id, {
      expectedVersion: 1,
      objectKey: "screenshots/one.png",
    });
    if (item.status !== "ok") throw new Error(`add item failed: ${item.status}`);
    const reference = await addExternalReference(env.DB, workspaceName, created.value.id, {
      expectedVersion: 2,
      provider: "github",
      resourceType: "item",
      normalizedKey: "github:item:acme/web#12",
      locator: { owner: "acme", repository: "web", number: 12 },
      canonicalUrl: "https://github.com/acme/web/issues/12",
    });
    if (reference.status !== "ok") throw new Error(`add reference failed: ${reference.status}`);

    // A different workspace's gallery, linked to the same PR — must not leak in.
    const otherCreated = await createGallery(env.DB, { workspace: "other-ws", title: "Not ours" });
    if (otherCreated.status !== "ok") throw new Error("other create failed");
    const otherReference = await addExternalReference(env.DB, "other-ws", otherCreated.value.id, {
      expectedVersion: 1,
      provider: "github",
      resourceType: "item",
      normalizedKey: "github:item:acme/web#12",
      locator: { owner: "acme", repository: "web", number: 12 },
      canonicalUrl: "https://github.com/acme/web/issues/12",
    });
    if (otherReference.status !== "ok") throw new Error("other reference failed");

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    expect(result.body.startsWith(attachmentsMarker(workspaceName))).toBe(true);
    expect(result.body).toContain("Launch media");
    expect(result.body).not.toContain("Not ours");
    expect(result.count).toBe(1);
  });
});

describe("gatherCommentBody held uploads", () => {
  const target = { repo: "acme/web", num: 12, kind: "pull" as const };

  it("leaves a held file out and adds an approve line that names no file", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    for (const name of ["shown.png", "secret-settings.png"]) {
      await bucket.put(`acme/gh/acme/web/pull/12/${name}`, PNG, {
        httpMetadata: { contentType: "image/png" },
      });
    }
    await setServerFileMetadata(env.DB, workspaceName, "gh/acme/web/pull/12/secret-settings.png", {
      "ai.hold": "pending",
    });
    const result = await gatherCommentBody(env, ws, workspaceName, target);
    expect(result.body).toContain("shown.png");
    expect(result.body).not.toContain("secret-settings");
    expect(result.body).toContain(
      "🔒 1 file is held for your review · approve with <code>uploads approve --pr 12</code>",
    );
    expect(result.count).toBe(2);
  });

  it("counts a held-only PR so the comment still carries the approve line", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/gh/acme/web/pull/12/token.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    await setServerFileMetadata(env.DB, workspaceName, "gh/acme/web/pull/12/token.png", {
      "ai.hold": "pending",
    });
    const result = await gatherCommentBody(env, ws, workspaceName, target);
    expect(result.count).toBe(1);
    expect(result.body).not.toContain("No attachments are currently associated");
    expect(result.body).not.toContain("token.png");
    expect(result.body).toContain("1 file is held for your review");
  });

  it("renders an approved file normally", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/gh/acme/web/pull/12/ok.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    await setServerFileMetadata(env.DB, workspaceName, "gh/acme/web/pull/12/ok.png", {
      "ai.hold": "approved",
    });
    const result = await gatherCommentBody(env, ws, workspaceName, target);
    expect(result.body).toContain("ok.png");
    expect(result.body).not.toContain("held for your review");
  });
});

describe("gatherCommentBody live link (spec: PR comment links to the live link)", () => {
  const target = { repo: "acme/web", num: 12, kind: "pull" as const };
  const PR12 = { "gh.repo": "acme/web", "gh.number": "12", "gh.kind": "pull" };

  async function putTagged(
    env: Env,
    bucket: FakeR2Bucket,
    key: string,
    meta: Record<string, string>,
  ): Promise<void> {
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "image/png" } });
    await replaceFileMetadata(env.DB, "acme", key, meta);
  }

  it("renders the live link line and records the feed as comment-sourced", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await putTagged(env, bucket, "gh/acme/web/pull/12/a.png", PR12);
    await putTagged(env, bucket, "gh/acme/web/pull/12/b.png", PR12);
    const result = await gatherCommentBody(
      env,
      { ...ws, name: workspaceName },
      workspaceName,
      target,
    );
    const feed = await findFeedByScope(env.DB, workspaceName, "acme/web", "", 12);
    expect(feed?.source).toBe("comment");
    expect(result.body).toContain(
      `<a href="https://uploads.test/c/${feed!.id}"><img height="36" alt="View on uploads.sh" src="https://uploads.sh/brand/comment/view-on-uploads.svg"></a>\n\n<sub><code>uploads put &lt;file&gt; --pr 12</code> · `,
    );
  });

  it("creates no live link on a workspace with no public base URL", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await putTagged(env, bucket, "gh/acme/web/pull/12/a.png", PR12);
    const result = await gatherCommentBody(
      env,
      { ...ws, name: workspaceName, publicBaseUrl: undefined },
      workspaceName,
      target,
    );
    expect(await findFeedByScope(env.DB, workspaceName, "acme/web", "", 12)).toBeNull();
    expect(result.body).not.toContain("view-on-uploads.svg");
    expect(result.body).not.toContain("/c/");
  });

  it("omits the line when githubCommentLinkToFilePage is false", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await putTagged(env, bucket, "gh/acme/web/pull/12/a.png", PR12);
    const result = await gatherCommentBody(
      env,
      { ...ws, name: workspaceName, githubCommentLinkToFilePage: false },
      workspaceName,
      target,
    );
    expect(result.body).not.toContain("view-on-uploads.svg");
    expect(result.body).not.toContain("/c/");
  });

  it("keeps /f/ for an item whose gh.number points at another PR", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const moved = "gh/acme/web/pull/12/moved.png";
    await putTagged(env, bucket, "gh/acme/web/pull/12/a.png", PR12);
    await putTagged(env, bucket, moved, { ...PR12, "gh.number": "13" });
    const result = await gatherCommentBody(
      env,
      { ...ws, name: workspaceName },
      workspaceName,
      target,
    );
    expect(result.body).not.toContain(await feedItemIdFor(moved));
    expect(result.body).toContain(`/f/${workspaceName}/${moved}`);
  });

  it("keeps /f/ for a promoted copy", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const promoted = "gh/acme/web/pull/12/promoted.png";
    await putTagged(env, bucket, "gh/acme/web/pull/12/a.png", PR12);
    await putTagged(env, bucket, promoted, { ...PR12, "gh.status": "promoted" });
    const result = await gatherCommentBody(
      env,
      { ...ws, name: workspaceName },
      workspaceName,
      target,
    );
    expect(result.body).not.toContain(await feedItemIdFor(promoted));
  });

  it("links every in-scope item past the newest 50", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const keys = Array.from(
      { length: 55 },
      (_, i) => `gh/acme/web/pull/12/shot-${String(i).padStart(2, "0")}.png`,
    );
    for (const key of keys) await putTagged(env, bucket, key, PR12);
    const result = await gatherCommentBody(
      env,
      { ...ws, name: workspaceName },
      workspaceName,
      target,
    );
    const feed = await findFeedByScope(env.DB, workspaceName, "acme/web", "", 12);
    for (const key of keys) {
      expect(result.body).toContain(`/c/${feed!.id}/${await feedItemIdFor(key)}`);
    }
    expect(result.body).toContain(`/c/${feed!.id}"><img height="36"`);
  });

  it("links in-scope items even when caption metadata is off", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const key = "gh/acme/web/pull/12/a.png";
    await putTagged(env, bucket, key, PR12);
    const result = await gatherCommentBody(
      env,
      { ...ws, name: workspaceName, githubCommentShowMetadata: false },
      workspaceName,
      target,
    );
    const feed = await findFeedByScope(env.DB, workspaceName, "acme/web", "", 12);
    expect(result.body).toContain(`/c/${feed!.id}/${await feedItemIdFor(key)}`);
    expect(result.body).toContain(`/c/${feed!.id}"><img height="36"`);
  });
});

describe("gatherCommentBody attachment index shadow compare (#934 phase 2)", () => {
  // The shadow flag only: the read flag (#955) would make the index the render.
  const FLAG_ON = { getBooleanValue: async (k: string) => k === "attachment-index-shadow" };
  const FLAG_OFF = { getBooleanValue: async (_k: string, def: boolean) => def };
  const target = { repo: "acme/web", num: 12, kind: "pull" as const };
  const indexRow = (objectKey: string) => ({
    workspace: "acme",
    repo: "acme/web",
    kind: "pull" as const,
    num: 12,
    objectKey,
    prefixId: null,
    laneId: null,
    source: "put" as const,
  });

  function shadowLogs(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
    return spy.mock.calls
      .map((call) => {
        try {
          return JSON.parse(String(call[0])) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((line): line is Record<string, unknown> => line?.component === "attachment-index");
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs a match when the index agrees with the fan-out, and renders from the fan-out", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    (env as { FLAGS?: unknown }).FLAGS = FLAG_ON;
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    await recordAttachment(env.DB, indexRow("gh/acme/web/pull/12/hero.png"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await gatherCommentBody(env, ws, workspaceName, target);
    expect(result.count).toBe(1);
    const lines = shadowLogs(log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      event: "shadow",
      match: true,
      fanout: 1,
      index: 1,
      missing: [],
      extra: [],
      workspace: "acme",
      repo: "acme/web",
      kind: "pull",
      num: 12,
    });
  });

  it("logs the keys the index is missing without changing the render", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    (env as { FLAGS?: unknown }).FLAGS = FLAG_ON;
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    await bucket.put("acme/gh/acme/web/pull/12/unindexed.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    await recordAttachment(env.DB, indexRow("gh/acme/web/pull/12/hero.png"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await gatherCommentBody(env, ws, workspaceName, target);
    expect(result.count).toBe(2);
    expect(result.body).toContain("unindexed.png");
    expect(shadowLogs(log)[0]).toMatchObject({
      match: false,
      fanout: 2,
      index: 1,
      missing: ["gh/acme/web/pull/12/unindexed.png"],
      extra: [],
    });
  });

  it("logs extra index rows (including for an empty fan-out) without rendering them", async () => {
    const { env, ws, workspaceName } = makeTestEnv();
    (env as { FLAGS?: unknown }).FLAGS = FLAG_ON;
    await recordAttachment(env.DB, indexRow("gh/acme/web/pull/12/ghost.png"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await gatherCommentBody(env, ws, workspaceName, target);
    expect(result.count).toBe(0);
    expect(result.body).not.toContain("ghost.png");
    expect(shadowLogs(log)[0]).toMatchObject({
      match: false,
      fanout: 0,
      index: 0 + 1,
      missing: [],
      extra: ["gh/acme/web/pull/12/ghost.png"],
    });
  });

  it("compares against the post-detach render: a detached index row matches a gh.detached object", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    (env as { FLAGS?: unknown }).FLAGS = FLAG_ON;
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    await bucket.put("acme/gh/acme/web/pull/12/detached.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    await replaceFileMetadata(env.DB, workspaceName, "gh/acme/web/pull/12/detached.png", {
      "gh.detached": "true",
    });
    await recordAttachment(env.DB, indexRow("gh/acme/web/pull/12/hero.png"));
    await recordAttachment(env.DB, indexRow("gh/acme/web/pull/12/detached.png"));
    await detachAttachment(env.DB, workspaceName, "gh/acme/web/pull/12/detached.png");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await gatherCommentBody(env, ws, workspaceName, target);
    expect(result.count).toBe(1);
    expect(shadowLogs(log)[0]).toMatchObject({ match: true, fanout: 1, index: 1 });
  });

  it("redacts private prefix ids from logged keys", async () => {
    const { env, ws, workspaceName } = makeTestEnv();
    (env as { FLAGS?: unknown }).FLAGS = FLAG_ON;
    const prefixId = await getOrMintPrefixId(env.DB, "acme/web", "main");
    const key = `${ghPrivateKeyPrefix(prefixId, target)}ghost.png`;
    await recordAttachment(env.DB, { ...indexRow(key), prefixId });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await gatherCommentBody(env, ws, workspaceName, target);
    const line = shadowLogs(log)[0];
    expect(line.extra).toEqual(["gh/private/…/pull/12/ghost.png"]);
    expect(JSON.stringify(line)).not.toContain(prefixId);
  });

  it("caps the logged key lists and reports full counts", async () => {
    const { env, ws, workspaceName } = makeTestEnv();
    (env as { FLAGS?: unknown }).FLAGS = FLAG_ON;
    for (let i = 0; i < 8; i++) {
      await recordAttachment(env.DB, indexRow(`gh/acme/web/pull/12/g${i}.png`));
    }
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await gatherCommentBody(env, ws, workspaceName, target);
    const line = shadowLogs(log)[0];
    expect(line.index).toBe(8);
    expect(line.extraCount).toBe(8);
    expect(line.extra).toHaveLength(5);
  });

  it("renders identically with the binding absent, the flag off, and the flag on", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    // An index that disagrees with the fan-out in both directions.
    await recordAttachment(env.DB, indexRow("gh/acme/web/pull/12/ghost.png"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const absent = await gatherCommentBody(env, ws, workspaceName, target);
    (env as { FLAGS?: unknown }).FLAGS = FLAG_OFF;
    const off = await gatherCommentBody(env, ws, workspaceName, target);
    expect(shadowLogs(log)).toEqual([]);
    (env as { FLAGS?: unknown }).FLAGS = FLAG_ON;
    const on = await gatherCommentBody(env, ws, workspaceName, target);
    expect(shadowLogs(log)).toHaveLength(1);

    expect(absent.count).toBe(1);
    expect(off).toEqual(absent);
    expect(on).toEqual(absent);
  });

  it("skips the shadow when the caller opts out (adoption's pre-write baseline)", async () => {
    const { env, ws, workspaceName } = makeTestEnv();
    (env as { FLAGS?: unknown }).FLAGS = FLAG_ON;
    await recordAttachment(env.DB, indexRow("gh/acme/web/pull/12/ghost.png"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await gatherCommentBody(env, ws, workspaceName, target, { shadow: false });
    expect(shadowLogs(log)).toEqual([]);
  });

  it("abandons a slow index read at the timeout and syncs without it", async () => {
    vi.useFakeTimers();
    try {
      const { env, ws, workspaceName, bucket } = makeTestEnv();
      (env as { FLAGS?: unknown }).FLAGS = FLAG_ON;
      await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
        httpMetadata: { contentType: "image/png" },
      });
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const realPrepare = env.DB.prepare.bind(env.DB);
      vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
        // The listing reads only; prefix discovery is not the shadow.
        if (!sql.includes("FROM github_attachments") || sql.includes("DISTINCT prefix_id")) {
          return realPrepare(sql);
        }
        return { bind: () => ({ all: () => new Promise(() => {}) }) } as never;
      });

      const pending = gatherCommentBody(env, ws, workspaceName, target);
      await vi.advanceTimersByTimeAsync(SHADOW_TIMEOUT_MS + 1);
      expect((await pending).count).toBe(1);
      expect(shadowLogs(log)).toEqual([]);
      expect(error.mock.calls.some((c) => String(c[0]).includes("timed out"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never fails the sync when the index read or the flag lookup throws", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    (env as { FLAGS?: unknown }).FLAGS = {
      getBooleanValue: async () => {
        throw new Error("flagship unreachable");
      },
    };
    expect((await gatherCommentBody(env, ws, workspaceName, target)).count).toBe(1);

    (env as { FLAGS?: unknown }).FLAGS = FLAG_ON;
    const realPrepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("FROM github_attachments") && !sql.includes("DISTINCT prefix_id")) {
        throw new Error("d1 down");
      }
      return realPrepare(sql);
    });
    expect((await gatherCommentBody(env, ws, workspaceName, target)).count).toBe(1);
    expect(shadowLogs(log)).toEqual([]);
    expect(error.mock.calls.some((c) => String(c[0]).includes("shadow"))).toBe(true);
  });
});

describe("gatherCommentBody attachment index read (#955 phase 3)", () => {
  const FLAGS_ON = { getBooleanValue: async () => true };
  const target = { repo: "acme/web", num: 12, kind: "pull" as const };
  const indexRow = (
    objectKey: string,
    extra: Partial<Parameters<typeof recordAttachment>[1]> = {},
  ) => ({
    workspace: "acme",
    repo: "acme/web",
    kind: "pull" as const,
    num: 12,
    objectKey,
    prefixId: null,
    laneId: null,
    source: "put" as const,
    ...extra,
  });

  function readEnv() {
    const t = makeTestEnv();
    (t.env as { FLAGS?: unknown }).FLAGS = FLAGS_ON;
    const list = vi.spyOn(t.bucket, "list");
    const head = vi.spyOn(t.bucket, "head");
    return { ...t, list, head };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders a plain-prefix attachment from the index with zero listObjects calls", async () => {
    const { env, ws, workspaceName, bucket, list } = readEnv();
    const key = "gh/acme/web/pull/12/hero.png";
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "image/png" } });
    await recordAttachment(env.DB, indexRow(key, { size: 8, contentType: "image/png" }));

    const result = await gatherCommentBody(env, ws, workspaceName, target);

    expect(list).not.toHaveBeenCalled();
    expect(result.count).toBe(1);
    const urls = objectPublicUrls(env, await storageConfig(env, ws), key);
    expect(result.body).toContain((urls.embedUrl ?? urls.url) as string);
  });

  it("renders a private-prefix attachment from the index with zero listObjects calls", async () => {
    const { env, ws, workspaceName, bucket, list } = readEnv();
    const id = await getOrMintPrefixId(env.DB, "acme/web", "feat");
    const key = `${ghPrivateKeyPrefix(id, target)}shot.png`;
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "image/png" } });
    await recordAttachment(env.DB, indexRow(key, { prefixId: id }));

    const result = await gatherCommentBody(env, ws, workspaceName, target, { headBranch: "feat" });

    expect(list).not.toHaveBeenCalled();
    expect(result.count).toBe(1);
    expect(result.body).toContain("shot.png");
  });

  it("takes size and content type from the row for the non-media file table", async () => {
    const { env, ws, workspaceName, list } = readEnv();
    await recordAttachment(
      env.DB,
      indexRow("gh/acme/web/pull/12/notes.txt", { size: 2048, contentType: "text/plain" }),
    );

    const result = await gatherCommentBody(env, ws, workspaceName, target);

    expect(list).not.toHaveBeenCalled();
    expect(result.body).toContain("notes.txt");
    expect(result.body).toContain("2.0 KB");
  });

  it("never renders a detached row or one stamped gh.detached", async () => {
    const { env, ws, workspaceName, list } = readEnv();
    await recordAttachment(env.DB, indexRow("gh/acme/web/pull/12/kept.png"));
    await recordAttachment(env.DB, indexRow("gh/acme/web/pull/12/gone.png"));
    await detachAttachment(env.DB, "acme", "gh/acme/web/pull/12/gone.png");
    await recordAttachment(env.DB, indexRow("gh/acme/web/pull/12/meta-gone.png"));
    await replaceFileMetadata(env.DB, workspaceName, "gh/acme/web/pull/12/meta-gone.png", {
      "gh.detached": "true",
    });

    const result = await gatherCommentBody(env, ws, workspaceName, target);

    expect(list).not.toHaveBeenCalled();
    expect(result.count).toBe(1);
    expect(result.body).toContain("kept.png");
    expect(result.body).not.toContain("gone.png");
  });

  it("derives the poster from the row's lane without probing storage", async () => {
    const { env, ws, workspaceName, list, head } = readEnv();
    const key = "gh/acme/web/pull/12/clip.mp4";
    await recordAttachment(env.DB, indexRow(key, { contentType: "video/mp4" }));
    await setServerFileMetadata(env.DB, workspaceName, key, { "video.poster": "1" });

    const result = await gatherCommentBody(env, ws, workspaceName, target);

    expect(list).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
    const urls = objectPublicUrls(env, await storageConfig(env, ws), posterKeyFor(key));
    expect(result.body).toContain((urls.embedUrl ?? urls.url) as string);
  });

  it("builds object and poster URLs from a fallback lane named by lane_id", async () => {
    const { env, ws, workspaceName, list } = readEnv();
    const wsWithFallback = withFallbackLane(env, ws, new FakeR2Bucket());
    const key = "gh/acme/web/pull/12/clip.mp4";
    await recordAttachment(env.DB, indexRow(key, { laneId: "lane_fallback1" }));
    await recordAttachment(
      env.DB,
      indexRow("gh/acme/web/pull/12/gone-lane.png", { laneId: "lane_removed" }),
    );
    await setServerFileMetadata(env.DB, workspaceName, key, { "video.poster": "1" });

    const result = await gatherCommentBody(env, wsWithFallback, workspaceName, target);

    expect(list).not.toHaveBeenCalled();
    expect(result.body).toContain(`https://storage.customer.example.com/${posterKeyFor(key)}`);
    // An id no longer among the lanes falls back to the active lane.
    const activeUrls = objectPublicUrls(
      env,
      await storageConfig(env, wsWithFallback),
      "gh/acme/web/pull/12/gone-lane.png",
    );
    expect(result.body).toContain((activeUrls.embedUrl ?? activeUrls.url) as string);
  });

  it("trusts an empty index when the target has no gh.ref metadata", async () => {
    const { env, ws, workspaceName, list } = readEnv();

    const result = await gatherCommentBody(env, ws, workspaceName, target);

    expect(list).not.toHaveBeenCalled();
    expect(result.count).toBe(0);
    expect(result.body).toContain("_No attachments are currently associated");
  });

  it("falls back to listing R2 when the index is empty but gh.ref metadata exists", async () => {
    const { env, ws, workspaceName, bucket, list } = readEnv();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const key = "gh/acme/web/pull/12/legacy.png";
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "image/png" } });
    await replaceFileMetadata(env.DB, workspaceName, key, { "gh.ref": "acme/web#12" });

    const result = await gatherCommentBody(env, ws, workspaceName, target);

    expect(list).toHaveBeenCalled();
    expect(result.count).toBe(1);
    expect(result.body).toContain("legacy.png");
    const lines = log.mock.calls
      .map((c) => {
        try {
          return JSON.parse(String(c[0])) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((l) => l?.component === "attachment-index");
    expect(lines).toContainEqual(
      expect.objectContaining({ event: "list-on-miss", repo: "acme/web", num: 12 }),
    );
  });

  it("lists only the import folders, and only when the ingest ledger has a live row", async () => {
    const { env, ws, workspaceName, bucket, list } = readEnv();
    await recordAttachment(env.DB, indexRow("gh/acme/web/pull/12/hero.png"));
    const ingestKey = "gh/acme-web/pull-12/asset.png";
    await bucket.put(`acme/${ingestKey}`, PNG, { httpMetadata: { contentType: "image/png" } });

    // No ledger row yet: the import folder is not listed and does not render.
    let result = await gatherCommentBody(env, ws, workspaceName, target);
    expect(list).not.toHaveBeenCalled();
    expect(result.count).toBe(1);

    await recordIngestedAsset(env.DB, {
      repo: "acme/web",
      assetId: "assets/abc",
      workspace: "acme",
      objectKey: ingestKey,
      kind: "pull",
      num: 12,
      source: "body",
      createdAt: new Date().toISOString(),
    });
    result = await gatherCommentBody(env, ws, workspaceName, target);
    const prefixes = list.mock.calls.map((c) => c[0]?.prefix);
    expect(prefixes).toEqual(["acme/gh/acme-web/pull-12/"]);
    expect(result.count).toBe(2);
    expect(result.body).toContain("asset.png");
  });

  it("lists R2 as before with the flag off", async () => {
    const { env, ws, workspaceName, bucket, list } = readEnv();
    (env as { FLAGS?: unknown }).FLAGS = {
      getBooleanValue: async (_k: string, def: boolean) => def,
    };
    await bucket.put("acme/gh/acme/web/pull/12/hero.png", PNG, {
      httpMetadata: { contentType: "image/png" },
    });

    const result = await gatherCommentBody(env, ws, workspaceName, target);

    expect(list).toHaveBeenCalled();
    expect(result.count).toBe(1);
  });
});

describe("gatherCommentBody attachment metadata (issue #365)", () => {
  async function seed(env: Env, bucket: FakeR2Bucket, meta: Record<string, string>) {
    await bucket.put("acme/gh/acme/web/pull/12/before.webp", PNG);
    await replaceFileMetadata(env.DB, "acme", "gh/acme/web/pull/12/before.webp", meta);
  }

  it("renders path and state from D1 on the attachment", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await seed(env, bucket, { path: "/settings", state: "before" });

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });

    expect(result.body).toContain("<code>/settings</code> · <code>before</code>");
  });

  it("never fetches or renders EXIF-derived keys", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await seed(env, bucket, {
      path: "/settings",
      device: "iPhone 15 Pro",
      software: "Adobe Photoshop 26.0",
    });

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });

    const body = result.body;
    expect(body).toContain("<code>/settings</code>");
    expect(body).not.toContain("iPhone");
    expect(body).not.toContain("Photoshop");
  });

  it("renders exactly as before when the workspace has no metadata", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await bucket.put("acme/gh/acme/web/pull/12/before.webp", PNG);

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });

    expect(result.body).not.toContain("<code>/");
  });

  it("skips the path/state D1 read when githubCommentShowMetadata is false (issue #709: the gh.detached filter read still runs)", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await seed(env, bucket, { path: "/settings", state: "before" });

    let metadataQueries = 0;
    // Delegate explicitly rather than spreading `env.DB` — it is a class
    // instance, so a spread would drop its prototype methods.
    const spied = {
      prepare: (sql: string) => {
        if (sql.includes("FROM file_metadata")) metadataQueries++;
        return env.DB.prepare(sql);
      },
      batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
    } as unknown as D1Database;

    const result = await gatherCommentBody(
      { ...env, DB: spied } as Env,
      { ...ws, githubCommentShowMetadata: false },
      workspaceName,
      { repo: "acme/web", num: 12, kind: "pull" },
    );

    // Only the unconditional gh.detached + feed-scope read (private-prefix
    // discovery reads the attachment index). The held-key lookup reads
    // blob_hold. The path/state fetch is skipped.
    expect(metadataQueries).toBe(1);
    expect(result.body).not.toContain("<code>/settings");
  });

  it("does not leak another workspace's metadata for the same object key", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    await seed(env, bucket, { path: "/settings", state: "before" });

    // A different workspace's metadata on the SAME object key — must not leak
    // into acme's rendered comment. The D1 row is scoped by the `workspace`
    // column, not by anything derived from the object key.
    await replaceFileMetadata(env.DB, "other-ws", "gh/acme/web/pull/12/before.webp", {
      path: "/intruder-path",
      state: "compromised",
    });

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });

    const body = result.body;
    expect(body).toContain("<code>/settings</code> · <code>before</code>");
    expect(body).not.toContain("/intruder-path");
    expect(body).not.toContain("compromised");
  });
});

describe("gatherCommentBody poster hydration (issue #299)", () => {
  it("attaches a poster url computed from the key, never from metadata", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const key = "gh/acme/web/pull/12/clip.mp4";
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "video/mp4" } });
    // The real write path (`generateAndStorePoster`, files-core.ts) always
    // writes the poster object alongside the `video.poster` flag — the
    // poster URL now resolves the poster's own lane (PR C simplify
    // follow-up), so the fixture must reflect that real invariant rather
    // than the flag alone.
    await bucket.put(`acme/${posterKeyFor(key)}`, PNG, {
      httpMetadata: { contentType: "image/jpeg" },
    });
    // The real write path (`setServerFileMetadata`) is what generateAndStorePoster
    // (Task 8) uses — this is the only legitimate way `video.poster` gets set.
    await setServerFileMetadata(env.DB, workspaceName, key, { "video.poster": "1" });
    // A hostile row: no client-facing write path can produce this (`video.*` is
    // server-reserved — file-metadata.ts's `isServerMetaKey`), but seed it
    // directly to prove the renderer can't be fooled into using a stored URL
    // even if one somehow existed under a plausible-looking key.
    const hostileAt = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO file_metadata (workspace, object_key, meta_key, meta_value, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(workspaceName, key, "video.poster_hostile", "https://evil.example/x.jpg", hostileAt)
      .run();

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });

    const cfg = await storageConfig(env, ws);
    const expectedUrls = objectPublicUrls(env, cfg, posterKeyFor(key));
    const expectedPosterUrl = expectedUrls.embedUrl ?? expectedUrls.url;
    expect(expectedPosterUrl).toBeTruthy();
    expect(result.body).toContain(expectedPosterUrl as string);
    expect(result.body).not.toContain("evil.example");
  });

  it("leaves posterUrl unset when video.poster is absent", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const key = "gh/acme/web/pull/12/clip.mp4";
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "video/mp4" } });
    // No file_metadata row at all — the common case for every non-video
    // attachment, and for a video whose poster generation was skipped/failed.

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    expect(result.body).not.toContain("_internal/posters");
    expect(result.body).toContain("clip.mp4");
  });

  it("carries duration and dimensions onto videoMeta", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const key = "gh/acme/web/pull/12/clip.mp4";
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "video/mp4" } });
    // See the poster-hydration test above: the poster resolves its own
    // lane now, so it must actually exist for its URL to render.
    await bucket.put(`acme/${posterKeyFor(key)}`, PNG, {
      httpMetadata: { contentType: "image/jpeg" },
    });
    await setServerFileMetadata(env.DB, workspaceName, key, {
      "video.poster": "1",
      "video.duration": "14",
      "video.width": "1920",
      "video.height": "1080",
    });

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    // formatDuration(14) === "0:14" (github-comment-render.ts / poster.ts).
    // Task 11's caption format: "▶ Play video · 0:14 · ...". Dimensions feed
    // display width selection rather than appearing verbatim, so duration is
    // the one directly observable proof that videoMeta parsed as numbers.
    expect(result.body).toContain("0:14");
  });

  it("hydrates imageMeta from server-owned image.width/height rows", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const key = "gh/acme/web/pull/12/icon.png";
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "image/png" } });
    await setServerFileMetadata(env.DB, workspaceName, key, {
      "image.width": "96",
      "image.height": "64",
    });

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    // Solo density's tier would be 720; real dims cap at natural width.
    expect(result.body).toContain('<img width="96"');
  });

  it("drops non-finite or non-positive image dimension rows", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const key = "gh/acme/web/pull/12/icon.png";
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "image/png" } });
    await setServerFileMetadata(env.DB, workspaceName, key, {
      "image.width": "abc",
      "image.height": "-5",
    });

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    // Neither parses → no imageMeta → filename heuristic (solo default 720).
    expect(result.body).toContain('<img width="720"');
  });

  // Two-lane storage (simplify follow-up on PR #771): the poster resolves
  // its OWN lane, independent of where the primary video lives.
  it("resolves a poster living in a different (fallback) lane than the video", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const key = "gh/acme/web/pull/12/clip.mp4";
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "video/mp4" } });

    const fallbackBucket = new FakeR2Bucket();
    await fallbackBucket.put(posterKeyFor(key), PNG, {
      httpMetadata: { contentType: "image/jpeg" },
    });
    const wsWithFallback = withFallbackLane(env, ws, fallbackBucket);
    await setServerFileMetadata(env.DB, workspaceName, key, { "video.poster": "1" });

    const result = await gatherCommentBody(env, wsWithFallback, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    expect(result.body).toContain(`https://storage.customer.example.com/${posterKeyFor(key)}`);
  });

  it("inlines a PDF first-page poster from pdf.poster, with the page count", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const key = "gh/acme/web/pull/12/report.pdf";
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "application/pdf" } });
    await bucket.put(`acme/${posterKeyFor(key)}`, PNG, {
      httpMetadata: { contentType: "image/jpeg" },
    });
    await setServerFileMetadata(env.DB, workspaceName, key, {
      "pdf.poster": "1",
      "pdf.pages": "3",
    });

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });

    const cfg = await storageConfig(env, ws);
    const expectedUrls = objectPublicUrls(env, cfg, posterKeyFor(key));
    const expectedPosterUrl = expectedUrls.embedUrl ?? expectedUrls.url;
    expect(expectedPosterUrl).toBeTruthy();
    expect(result.body).toContain(expectedPosterUrl as string);
    expect(result.body).toContain("Open PDF · 3 pages");
  });

  it("does not inline a stale video.poster row on a PDF", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const key = "gh/acme/web/pull/12/report.pdf";
    await bucket.put(`acme/${key}`, PNG, { httpMetadata: { contentType: "application/pdf" } });
    await bucket.put(`acme/${posterKeyFor(key)}`, PNG, {
      httpMetadata: { contentType: "image/jpeg" },
    });
    await setServerFileMetadata(env.DB, workspaceName, key, { "video.poster": "1" });

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    expect(result.body).not.toContain("_internal/posters");
    expect(result.body).toContain("report.pdf");
  });

  it("keeps a password-protected PDF in the file table with no poster url", async () => {
    const { env, ws, workspaceName, bucket } = makeTestEnv();
    const key = "gh/acme/web/pull/12/secret.pdf";
    await bucket.put(`acme/${key}`, PASSWORD_PROTECTED_PDF, {
      httpMetadata: { contentType: "application/pdf" },
    });

    const result = await gatherCommentBody(env, ws, workspaceName, {
      repo: "acme/web",
      num: 12,
      kind: "pull",
    });
    expect(result.body).toContain("secret.pdf");
    expect(result.body).not.toContain("_internal/posters");
    expect(result.body).not.toContain("Open PDF");
    expect(result.body).toContain("| PDF |");
  });
});

describe("upsertBotComment", () => {
  it("creates the comment when no marker comment exists", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = fakeFetch({
      "/access_tokens": () => new Response(JSON.stringify({ token: "t" }), { status: 201 }),
      "/issues/12/comments": (init) =>
        init.method === "POST"
          ? new Response(JSON.stringify({ html_url: "https://github.com/acme/web/pull/12#c1" }), {
              status: 201,
            })
          : new Response(JSON.stringify([]), { status: 200 }),
    });
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "created",
      commentUrl: "https://github.com/acme/web/pull/12#c1",
    });
  });

  it("patches the existing marker comment", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = fakeFetch({
      "/access_tokens": () => new Response(JSON.stringify({ token: "t" }), { status: 201 }),
      "/issues/12/comments": () =>
        new Response(
          JSON.stringify([{ id: 7, body: `x ${ATTACHMENTS_MARKER} y`, html_url: "u" }]),
          {
            status: 200,
          },
        ),
      "/issues/comments/7": () =>
        new Response(JSON.stringify({ html_url: "https://github.com/acme/web/pull/12#c7" }), {
          status: 200,
        }),
    });
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c7",
    });
  });

  it("tolerates a marker comment authored by someone else — matches on body, not author", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = fakeFetch({
      "/access_tokens": () => new Response(JSON.stringify({ token: "t" }), { status: 201 }),
      "/issues/12/comments": () =>
        new Response(
          JSON.stringify([
            { id: 3, body: "unrelated comment", html_url: "u" },
            { id: 7, body: `${ATTACHMENTS_MARKER}\nold body`, html_url: "u" },
          ]),
          { status: 200 },
        ),
      "/issues/comments/7": () =>
        new Response(JSON.stringify({ html_url: "https://github.com/acme/web/pull/12#c7" }), {
          status: 200,
        }),
    });
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c7",
    });
  });

  it("degrades to forbidden on 403 from the write call", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = fakeFetch({
      "/access_tokens": () => new Response(JSON.stringify({ token: "t" }), { status: 201 }),
      "/issues/12/comments": (init) =>
        init.method === "POST"
          ? new Response("no", { status: 403 })
          : new Response(JSON.stringify([]), { status: 200 }),
    });
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({ degrade: "forbidden" });
  });

  it("degrades to forbidden on 403 from the list call", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = fakeFetch({
      "/access_tokens": () => new Response(JSON.stringify({ token: "t" }), { status: 201 }),
      "/issues/12/comments": () => new Response("no", { status: 403 }),
    });
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({ degrade: "forbidden" });
  });

  it("degrades to unavailable when the installation token mint fails", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = fakeFetch({
      "/access_tokens": () => new Response("nope", { status: 401 }),
    });
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({ degrade: "unavailable" });
  });

  it("degrades to unavailable when the write call throws (network error)", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    // Pre-seed the cached token so no signing/minting is needed for this case.
    await kv.put("ghtok:42", "cached-token");
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/issues/12/comments") && init.method !== "POST") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({ degrade: "unavailable" });
  });

  it("uses a cached comment id to PATCH directly, without listing", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    await kv.put("ghcomment:acme:acme/web#12", "55");
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      // A cache hit must never list — fail loudly if it does.
      if (url.includes("/issues/12/comments")) throw new Error("listed on cache hit");
      if (url.includes("/issues/comments/55") && init.method === "PATCH") {
        return new Response(
          JSON.stringify({ id: 55, html_url: "https://github.com/acme/web/pull/12#c55" }),
          { status: 200 },
        );
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c55",
    });
  });

  it("re-hunts and recreates when the cached comment was deleted (404), refreshing the cache", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    await kv.put("ghcomment:acme:acme/web#12", "55");
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      if (url.includes("/issues/comments/55")) return new Response("gone", { status: 404 });
      if (url.includes("/issues/12/comments")) {
        return init.method === "POST"
          ? new Response(
              JSON.stringify({ id: 88, html_url: "https://github.com/acme/web/pull/12#c88" }),
              { status: 201 },
            )
          : new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "created",
      commentUrl: "https://github.com/acme/web/pull/12#c88",
    });
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBe("88");
  });

  it("finds the marker comment beyond the first page and caches its id", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: "noise" }));
    const fetchImpl = (async (url: string) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      if (url.includes("&page=2")) {
        return new Response(JSON.stringify([{ id: 777, body: ATTACHMENTS_MARKER }]), {
          status: 200,
        });
      }
      if (url.includes("&page=1")) return new Response(JSON.stringify(fullPage), { status: 200 });
      if (url.includes("/issues/comments/777")) {
        return new Response(
          JSON.stringify({ id: 777, html_url: "https://github.com/acme/web/pull/12#c777" }),
          { status: 200 },
        );
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c777",
    });
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBe("777");
  });

  it("caches the id of a freshly created comment", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = fakeFetch({
      "/access_tokens": () => new Response(JSON.stringify({ token: "t" }), { status: 201 }),
      "/issues/12/comments": (init) =>
        init.method === "POST"
          ? new Response(
              JSON.stringify({ id: 99, html_url: "https://github.com/acme/web/pull/12#c99" }),
              { status: 201 },
            )
          : new Response(JSON.stringify([]), { status: 200 }),
    });
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "created",
      commentUrl: "https://github.com/acme/web/pull/12#c99",
    });
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBe("99");
  });

  it("finds a namespaced marker comment first, even when a legacy marker comment also exists", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = fakeFetch({
      "/access_tokens": () => new Response(JSON.stringify({ token: "t" }), { status: 201 }),
      "/issues/12/comments": () =>
        new Response(
          JSON.stringify([
            { id: 1, body: `${ATTACHMENTS_MARKER}\nother workspace's legacy comment` },
            { id: 2, body: `${attachmentsMarker("acme")}\nours` },
          ]),
          { status: 200 },
        ),
      "/issues/comments/2": () =>
        new Response(
          JSON.stringify({ id: 2, html_url: "https://github.com/acme/web/pull/12#c2" }),
          {
            status: 200,
          },
        ),
    });
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c2",
    });
  });

  it("adopts a legacy (unnamespaced) marker comment when no namespaced one exists yet", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = fakeFetch({
      "/access_tokens": () => new Response(JSON.stringify({ token: "t" }), { status: 201 }),
      "/issues/12/comments": () =>
        new Response(JSON.stringify([{ id: 5, body: `${ATTACHMENTS_MARKER}\nold body` }]), {
          status: 200,
        }),
      "/issues/comments/5": () =>
        new Response(
          JSON.stringify({ id: 5, html_url: "https://github.com/acme/web/pull/12#c5" }),
          {
            status: 200,
          },
        ),
    });
    // The namespaced marker is already the first line of `body` — patching the
    // legacy comment with it migrates the comment in place.
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      `${attachmentsMarker("acme")}\nnew body`,
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c5",
    });
  });

  it("uses a distinct cache key per workspace so two workspaces on one repo never collide", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    await kv.put("ghcomment:acme:acme/web#12", "55");
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      // A cache hit for "acme" must never be used by a different workspace.
      if (url.includes("/issues/comments/55"))
        throw new Error("wrong workspace's cache entry used");
      if (url.includes("/issues/12/comments")) {
        return init.method === "POST"
          ? new Response(
              JSON.stringify({ id: 66, html_url: "https://github.com/other-ws/web/pull/12#c66" }),
              { status: 201 },
            )
          : new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "other-ws",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "created",
      commentUrl: "https://github.com/other-ws/web/pull/12#c66",
    });
    expect(await kv.get("ghcomment:other-ws:acme/web#12")).toBe("66");
  });

  it("collapses duplicate marker comments: patches the oldest, deletes the extras (issue #470)", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const deleted: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      if (url.includes("/issues/12/comments")) {
        return new Response(
          JSON.stringify([
            { id: 7, body: `${attachmentsMarker("acme")}\nfirst` },
            { id: 8, body: `${attachmentsMarker("acme")}\nduplicate` },
          ]),
          { status: 200 },
        );
      }
      if (init.method === "DELETE") {
        deleted.push(url);
        return new Response(null, { status: 204 });
      }
      if (url.includes("/issues/comments/7") && init.method === "PATCH") {
        return new Response(
          JSON.stringify({ id: 7, html_url: "https://github.com/acme/web/pull/12#c7" }),
          { status: 200 },
        );
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c7",
    });
    expect(deleted).toEqual(["https://api.github.com/repos/acme/web/issues/comments/8"]);
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBe("7");
  });

  it("collects duplicates across pages, keeping the oldest", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fullPage = [
      { id: 7, body: `${attachmentsMarker("acme")}\nfirst` },
      ...Array.from({ length: 99 }, (_, i) => ({ id: 100 + i, body: "noise" })),
    ];
    const deleted: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      if (url.includes("&page=1")) return new Response(JSON.stringify(fullPage), { status: 200 });
      if (url.includes("&page=2")) {
        return new Response(
          JSON.stringify([{ id: 900, body: `${attachmentsMarker("acme")}\nduplicate` }]),
          { status: 200 },
        );
      }
      if (init.method === "DELETE") {
        deleted.push(url);
        return new Response(null, { status: 204 });
      }
      if (url.includes("/issues/comments/7") && init.method === "PATCH") {
        return new Response(
          JSON.stringify({ id: 7, html_url: "https://github.com/acme/web/pull/12#c7" }),
          { status: 200 },
        );
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c7",
    });
    expect(deleted).toEqual(["https://api.github.com/repos/acme/web/issues/comments/900"]);
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBe("7");
  });

  it("still reports updated when deleting a duplicate fails", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      if (url.includes("/issues/12/comments")) {
        return new Response(
          JSON.stringify([
            { id: 7, body: `${attachmentsMarker("acme")}\nfirst` },
            { id: 8, body: `${attachmentsMarker("acme")}\nduplicate` },
          ]),
          { status: 200 },
        );
      }
      if (init.method === "DELETE") return new Response("no", { status: 403 });
      if (url.includes("/issues/comments/7") && init.method === "PATCH") {
        return new Response(
          JSON.stringify({ id: 7, html_url: "https://github.com/acme/web/pull/12#c7" }),
          { status: 200 },
        );
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c7",
    });
  });

  it("never deletes another workspace's legacy marker comment while deduping", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      if (url.includes("/issues/12/comments")) {
        return new Response(
          JSON.stringify([
            { id: 1, body: `${ATTACHMENTS_MARKER}\nsomeone else's legacy comment` },
            { id: 7, body: `${attachmentsMarker("acme")}\nours` },
            { id: 8, body: `${attachmentsMarker("acme")}\nour duplicate` },
          ]),
          { status: 200 },
        );
      }
      if (init.method === "DELETE") {
        if (url.includes("/issues/comments/1")) throw new Error("deleted a legacy comment");
        return new Response(null, { status: 204 });
      }
      if (url.includes("/issues/comments/7") && init.method === "PATCH") {
        return new Response(
          JSON.stringify({ id: 7, html_url: "https://github.com/acme/web/pull/12#c7" }),
          { status: 200 },
        );
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c7",
    });
  });

  it("in legacy mode (no workspace) never deletes a second legacy comment", async () => {
    // Mirrors the CLI's gh-path guard: with the shared legacy marker a second
    // hit may belong to a different workspace, so it is adopted, never deleted.
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const deleted: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      if (url.includes("/issues/12/comments")) {
        return new Response(
          JSON.stringify([
            { id: 20, body: `${ATTACHMENTS_MARKER}\nfirst` },
            { id: 21, body: `${ATTACHMENTS_MARKER}\ncould be another workspace` },
          ]),
          { status: 200 },
        );
      }
      if (init.method === "DELETE") {
        deleted.push(url);
        return new Response(null, { status: 204 });
      }
      if (url.includes("/issues/comments/20") && init.method === "PATCH") {
        return new Response(
          JSON.stringify({ id: 20, html_url: "https://github.com/acme/web/pull/12#c20" }),
          { status: 200 },
        );
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    // An empty workspace name degrades attachmentsMarker() to the shared
    // legacy marker — the only way this path is reachable server-side.
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c20",
    });
    expect(deleted).toEqual([]);
  });

  it("forceHunt ignores a warm cached id so a duplicate is collapsed (issue #480)", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    // Warm cache pointing at the NEWER of two marker comments — exactly the
    // state that left #468's duplicate untouched for a cache lifetime.
    await kv.put("ghcomment:acme:acme/web#12", "8");
    const deleted: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      if (url.includes("/issues/12/comments")) {
        return new Response(
          JSON.stringify([
            { id: 7, body: `${attachmentsMarker("acme")}\nfirst` },
            { id: 8, body: `${attachmentsMarker("acme")}\nduplicate` },
          ]),
          { status: 200 },
        );
      }
      if (init.method === "DELETE") {
        deleted.push(url);
        return new Response(null, { status: 204 });
      }
      if (url.includes("/issues/comments/7") && init.method === "PATCH") {
        return new Response(
          JSON.stringify({ id: 7, html_url: "https://github.com/acme/web/pull/12#c7" }),
          { status: 200 },
        );
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
      { forceHunt: true },
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c7",
    });
    expect(deleted).toEqual(["https://api.github.com/repos/acme/web/issues/comments/8"]);
    // The cache now points at the surviving (oldest) comment.
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBe("7");
  });

  it("leaves the cached-id fast path alone without forceHunt", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    await kv.put("ghcomment:acme:acme/web#12", "8");
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      if (url.includes("/issues/12/comments")) throw new Error("listed on cache hit");
      if (url.includes("/issues/comments/8") && init.method === "PATCH") {
        return new Response(
          JSON.stringify({ id: 8, html_url: "https://github.com/acme/web/pull/12#c8" }),
          { status: 200 },
        );
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
      { forceHunt: false },
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c8",
    });
  });

  it("patches an existing comment to empty when createIfMissing is false", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = fakeFetch({
      "/access_tokens": () => new Response(JSON.stringify({ token: "t" }), { status: 201 }),
      "/issues/12/comments": (init) => {
        if (init.method === "POST") throw new Error("must not create");
        return new Response(
          JSON.stringify([{ id: 99, body: `${attachmentsMarker("acme")}\nold body` }]),
          { status: 200 },
        );
      },
      "/issues/comments/99": () =>
        new Response(
          JSON.stringify({ id: 99, html_url: "https://github.com/acme/web/pull/12#c99" }),
          { status: 200 },
        ),
    });
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "EMPTY BODY",
      "acme",
      fetchImpl,
      { createIfMissing: false },
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c99",
    });
  });

  it("no-ops (skipped) when createIfMissing is false and no comment exists", async () => {
    const { env } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const fetchImpl = fakeFetch({
      "/access_tokens": () => new Response(JSON.stringify({ token: "t" }), { status: 201 }),
      "/issues/12/comments": (init) => {
        if (init.method === "POST") throw new Error("must not create");
        return new Response(JSON.stringify([]), { status: 200 });
      },
    });
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "EMPTY BODY",
      "acme",
      fetchImpl,
      { createIfMissing: false },
    );
    expect(res).toEqual({ action: "skipped" });
  });
});

/**
 * Issue #553: two writers (the `pull_request.opened` promotion webhook and an
 * explicit `uploads put --pr`) can both hunt, both miss, and both create,
 * seconds apart. The post-create verification pass below is what makes that
 * race converge instead of leaving a permanent stale orphan.
 */
describe("upsertBotComment post-create race reconciliation (issue #553)", () => {
  /**
   * A thread whose comment list changes between the pre-create hunt and the
   * post-create verification — `listings` supplies one response body per list
   * call, the last entry repeating. Records every PATCH/DELETE for assertions.
   */
  function racingFetch(
    listings: { id: number; body: string }[][],
    createdId: number,
    opts: { patchStatus?: number } = {},
  ) {
    const patched: string[] = [];
    const deleted: string[] = [];
    let listCall = 0;
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      if (url.includes(`/issues/12/comments`) && init.method === "POST") {
        return new Response(
          JSON.stringify({
            id: createdId,
            html_url: `https://github.com/acme/web/pull/12#c${createdId}`,
          }),
          { status: 201 },
        );
      }
      if (url.includes("/issues/12/comments")) {
        const page = listings[Math.min(listCall++, listings.length - 1)];
        return new Response(JSON.stringify(page), { status: 200 });
      }
      if (init.method === "DELETE") {
        deleted.push(url);
        return new Response(null, { status: 204 });
      }
      if (init.method === "PATCH") {
        patched.push(url);
        const id = url.slice(url.lastIndexOf("/") + 1);
        return new Response(
          JSON.stringify({
            id: Number(id),
            html_url: `https://github.com/acme/web/pull/12#c${id}`,
          }),
          { status: opts.patchStatus ?? 200 },
        );
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;
    return { fetchImpl, patched, deleted };
  }

  const MARKER = attachmentsMarker("acme");

  it("folds into the older comment and deletes its own when it lost the create race", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    // Pre-create hunt sees nothing; by the verification pass the other writer's
    // (older) comment 100 is there alongside our fresh 200.
    const { fetchImpl, patched, deleted } = racingFetch(
      [
        [],
        [
          { id: 100, body: `${MARKER}\nthe other writer's` },
          { id: 200, body: `${MARKER}\nours` },
        ],
      ],
      200,
    );
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "updated",
      commentUrl: "https://github.com/acme/web/pull/12#c100",
    });
    expect(patched).toEqual(["https://api.github.com/repos/acme/web/issues/comments/100"]);
    expect(deleted).toEqual(["https://api.github.com/repos/acme/web/issues/comments/200"]);
    // Both racers must converge on the same surviving comment id.
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBe("100");
  });

  it("keeps its own comment and deletes the newer duplicate when it won the race", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const { fetchImpl, patched, deleted } = racingFetch(
      [
        [],
        [
          { id: 100, body: `${MARKER}\nours` },
          { id: 200, body: `${MARKER}\nthe other writer's` },
        ],
      ],
      100,
    );
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "created",
      commentUrl: "https://github.com/acme/web/pull/12#c100",
    });
    expect(patched).toEqual([]); // ours is already the body we wrote.
    expect(deleted).toEqual(["https://api.github.com/repos/acme/web/issues/comments/200"]);
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBe("100");
  });

  it("keeps its own comment when the verification listing shows no duplicate", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const { fetchImpl, patched, deleted } = racingFetch(
      [[], [{ id: 100, body: `${MARKER}\nours` }]],
      100,
    );
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "created",
      commentUrl: "https://github.com/acme/web/pull/12#c100",
    });
    expect(patched).toEqual([]);
    expect(deleted).toEqual([]);
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBe("100");
  });

  it("leaves both comments alone when folding into the older one fails", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const { fetchImpl, deleted } = racingFetch(
      [
        [],
        [
          { id: 100, body: `${MARKER}\nthe other writer's` },
          { id: 200, body: `${MARKER}\nours` },
        ],
      ],
      200,
      { patchStatus: 500 },
    );
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    // Our comment carries the correct body, so a failed fold must not delete it.
    expect(res).toEqual({
      action: "created",
      commentUrl: "https://github.com/acme/web/pull/12#c200",
    });
    expect(deleted).toEqual([]);
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBeNull();
  });

  it("never deletes another workspace's legacy comment after a create", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    // A legacy (unnamespaced) comment is ambiguous — it may belong to another
    // workspace, so the adopt-only contract holds here as it does in the hunt.
    const { fetchImpl, patched, deleted } = racingFetch(
      [
        [],
        [
          { id: 100, body: `${ATTACHMENTS_MARKER}\nsomeone else's legacy comment` },
          { id: 200, body: `${MARKER}\nours` },
        ],
      ],
      200,
    );
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    expect(res).toEqual({
      action: "created",
      commentUrl: "https://github.com/acme/web/pull/12#c200",
    });
    expect(patched).toEqual([]);
    expect(deleted).toEqual([]);
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBe("200");
  });

  it("keeps its own comment when the verification listing degrades", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    let listCall = 0;
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/access_tokens")) {
        return new Response(JSON.stringify({ token: "t" }), { status: 201 });
      }
      if (url.includes("/issues/12/comments") && init.method === "POST") {
        return new Response(
          JSON.stringify({ id: 100, html_url: "https://github.com/acme/web/pull/12#c100" }),
          { status: 201 },
        );
      }
      if (url.includes("/issues/12/comments")) {
        // First listing (the pre-create hunt) succeeds; the verification fails.
        return listCall++ === 0
          ? new Response(JSON.stringify([]), { status: 200 })
          : new Response("boom", { status: 500 });
      }
      throw new Error(`unexpected ${init.method} ${url}`);
    }) as unknown as typeof fetch;
    const res = await upsertBotComment(
      env,
      cfg,
      42,
      { repo: "acme/web", num: 12 },
      "BODY",
      "acme",
      fetchImpl,
    );
    // A failed verification must never turn a successful create into a degrade.
    expect(res).toEqual({
      action: "created",
      commentUrl: "https://github.com/acme/web/pull/12#c100",
    });
    // ...but the id is NOT cached: we never confirmed ours is the thread's only
    // managed comment, so the next sync must miss the fast path and hunt.
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBeNull();
  });

  it("does not cache the id when folding into the older comment fails", async () => {
    const { env, kv } = makeTestEnv();
    const cfg = { appId: "1", privateKey: await testPem(), homeInstallationId: "9" };
    const { fetchImpl } = racingFetch(
      [
        [],
        [
          { id: 100, body: `${MARKER}\nthe other writer's` },
          { id: 200, body: `${MARKER}\nours` },
        ],
      ],
      200,
      { patchStatus: 500 },
    );
    await upsertBotComment(env, cfg, 42, { repo: "acme/web", num: 12 }, "BODY", "acme", fetchImpl);
    // Two comments survive, so the next sync must hunt rather than trust an id.
    expect(await kv.get("ghcomment:acme:acme/web#12")).toBeNull();
  });
});
