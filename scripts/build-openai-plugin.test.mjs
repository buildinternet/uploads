import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stageOpenAIPlugin, writePluginArchive } from "./build-openai-plugin.mjs";

const repository = join(dirname(fileURLToPath(import.meta.url)), "..");

function fixture(t) {
  const temporary = mkdtempSync(join(tmpdir(), "uploads-plugin-test-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const source = join(temporary, "source");
  for (const path of [
    "plugin.json",
    ".codex-plugin/plugin.json",
    ".mcp.json",
    "packages/plugin/package.json",
    "plugins/codex/review-cases.json",
    "plugins/codex/directory-interface.json",
    "assets/logo.png",
    "skills",
  ]) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    cpSync(join(repository, path), join(source, path), { recursive: true });
  }
  return { source, destination: join(temporary, "package") };
}

await test("directory package excludes local hooks, credentials, and repository contents", (t) => {
  const { source, destination } = fixture(t);
  writeFileSync(join(source, "private-credentials.txt"), "TOKEN=do-not-package");
  mkdirSync(join(source, "hooks"));
  writeFileSync(join(source, "hooks/hooks.json"), "{}");
  const manifest = stageOpenAIPlugin(source, destination);
  assert.deepEqual(readdirSync(destination).sort(), [
    "assets",
    "mcp.json",
    "plugin.json",
    "skills",
  ]);
  assert.equal(manifest.extensions["com.openai"].hooks, undefined);
  assert.equal(manifest.extensions["com.openai"].apps, undefined);
  assert.equal(manifest.extensions["com.openai"].interface.displayName, "Uploads");
  assert.doesNotMatch(manifest.extensions["com.openai"].interface.longDescription, /hooks?/i);
  assert.equal(manifest.extensions["com.openai"].review, undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(destination, "mcp.json"), "utf8")).mcpServers, {
    uploads: {
      type: "streamable-http",
      url: "https://agents.uploads.sh/mcp",
      extensions: {
        "com.openai": {
          auth: {
            type: "oauth",
            authorizationUrl: "https://uploads.sh/api/auth/oauth2/authorize",
            tokenUrl: "https://auth.uploads.sh/api/auth/oauth2/token",
            client: { mode: "cimd" },
          },
        },
      },
    },
  });
});

await test("rejects a subtitle that would fail final directory review", (t) => {
  const { source, destination } = fixture(t);
  const path = join(source, "plugins/codex/directory-interface.json");
  const listing = JSON.parse(readFileSync(path, "utf8"));
  listing.shortDescription = "Screenshots beside your conversation";
  writeFileSync(path, JSON.stringify(listing));
  assert.throws(() => stageOpenAIPlugin(source, destination), /shortDescription/);
});

await test("skill symlinks cannot pull private files into the ZIP", (t) => {
  const { source, destination } = fixture(t);
  writeFileSync(join(source, "private-credentials.txt"), "TOKEN=do-not-package");
  symlinkSync(
    join(source, "private-credentials.txt"),
    join(source, "skills/uploads-cli/private.txt"),
  );
  assert.throws(() => stageOpenAIPlugin(source, destination), /cannot be symlinks/);
});

await test("the public ZIP excludes private inputs and is reproducible", (t) => {
  const { source, destination } = fixture(t);
  writeFileSync(join(source, "private-credentials.txt"), "not-public");
  stageOpenAIPlugin(source, destination);
  const first = join(dirname(destination), "first.zip");
  const second = join(dirname(destination), "second.zip");
  writePluginArchive(destination, first);
  utimesSync(join(destination, "plugin.json"), new Date(), new Date());
  writePluginArchive(destination, second);
  assert.deepEqual(readFileSync(first), readFileSync(second));
  const entries = execFileSync("unzip", ["-Z1", first], { encoding: "utf8" }).trim().split("\n");
  assert.ok(
    entries.every(
      (path) =>
        ["plugin.json", "mcp.json", "assets/logo.png"].includes(path) || path.startsWith("skills/"),
    ),
  );
  assert.ok(entries.includes("plugin.json"));
  assert.ok(entries.includes("mcp.json"));
});

await test("the archive refuses a contaminated staging directory", (t) => {
  const { source, destination } = fixture(t);
  stageOpenAIPlugin(source, destination);
  writeFileSync(join(destination, "private-credentials.txt"), "not-public");
  assert.throws(
    () => writePluginArchive(destination, join(dirname(destination), "unsafe.zip")),
    /Unexpected public archive contents/,
  );
});

await test("review cases use the configured fixture and reject credential fields", (t) => {
  const { source, destination } = fixture(t);
  const config = {
    beforePngUrl: "https://example.com/before.png",
    afterPngUrl: "https://example.com/after.png",
    repo: "example/review-fixtures",
    pullRequest: 12,
    branch: "openai-review",
    demoRecordingUrl: "https://example.com/walkthrough",
  };
  const manifest = stageOpenAIPlugin(source, destination, config);
  const review = manifest.extensions["com.openai"].review;
  assert.equal(review.test_cases.positive.length, 5);
  assert.equal(review.test_cases.negative.length, 3);
  assert.deepEqual(review.test_cases.positive[2].file_attachment_urls, [
    config.beforePngUrl,
    config.afterPngUrl,
  ]);
  assert.match(review.test_cases.positive[1].prompt, /pull request 12 in example\/review-fixtures/);
  assert.doesNotMatch(JSON.stringify(review), /\{\{/);
  assert.throws(
    () =>
      stageOpenAIPlugin(source, join(dirname(destination), "invalid"), {
        ...config,
        password: "private",
      }),
    /credentials in the portal/,
  );
});

await test("package refuses MCP credentials and a stale plugin version", (t) => {
  const { source, destination } = fixture(t);
  const remote = JSON.parse(readFileSync(join(source, ".mcp.json"), "utf8"));
  remote.uploads.headers = { Authorization: "Bearer private" };
  writeFileSync(join(source, ".mcp.json"), JSON.stringify(remote));
  assert.throws(() => stageOpenAIPlugin(source, destination), /headers or credentials/);
  const manifest = JSON.parse(readFileSync(join(source, "plugin.json"), "utf8"));
  manifest.version = "0.0.0";
  writeFileSync(join(source, "plugin.json"), JSON.stringify(manifest));
  assert.throws(() => stageOpenAIPlugin(source, destination), /version must match/);
});
