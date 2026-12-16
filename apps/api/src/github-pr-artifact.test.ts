import { describe, expect, it } from "vitest";
import { githubAppConfig } from "./github-app";
import {
  prArtifactBody,
  prArtifactCacheKey,
  PR_MEDIA_ARTIFACT_NAME,
  syncPrArtifact,
} from "./github-pr-artifact";
import type { GhTarget } from "./github-comment-render";
import { FakeKv } from "../test/fake-kv";
import { GITHUB_APP_CFG_ENV } from "../test/github-app-env";

const PR: GhTarget = { repo: "acme/app", kind: "pull", num: 7 };
const ARTIFACT_URL = `https://api.github.com/repos/acme/app/pulls/7/artifacts/${encodeURIComponent(PR_MEDIA_ARTIFACT_NAME)}`;

function setup() {
  const kv = new FakeKv();
  kv.store.set("ghtok:42", { value: "ghs_test" });
  const env = { GITHUB_CACHE: kv, ...GITHUB_APP_CFG_ENV } as unknown as Env;
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body as string });
    return new Response(init.method === "DELETE" ? null : "{}", {
      status: init.method === "DELETE" ? 204 : 201,
    });
  }) as unknown as typeof fetch;
  const sync = (gathered: Parameters<typeof syncPrArtifact>[4], target: GhTarget = PR) =>
    syncPrArtifact(env, githubAppConfig(env)!, 42, target, gathered, "acme", fetchImpl);
  return { kv, calls, sync };
}

const SHOWN = {
  body: "<!-- m -->\n![a](https://embed.uploads.sh/x.png)",
  count: 1,
  noUploads: false,
};

describe("syncPrArtifact", () => {
  it("does nothing, with no GitHub call, when the repo hasn't opted in", async () => {
    const { calls, sync } = setup();
    expect(await sync({ ...SHOWN, prArtifacts: false })).toBe("skipped");
    expect(calls).toHaveLength(0);
  });

  it("leaves issues alone", async () => {
    const { calls, sync } = setup();
    expect(await sync({ ...SHOWN, prArtifacts: true }, { ...PR, kind: "issues" })).toBe("skipped");
    expect(calls).toHaveLength(0);
  });

  it("writes the comment as our artifact, then skips an unchanged body", async () => {
    const { calls, sync } = setup();
    expect(await sync({ ...SHOWN, prArtifacts: true })).toBe("written");
    expect(calls).toEqual([
      { url: ARTIFACT_URL, method: "PUT", body: JSON.stringify({ body: SHOWN.body }) },
    ]);
    expect(await sync({ ...SHOWN, prArtifacts: true })).toBe("unchanged");
    expect(calls).toHaveLength(1);
  });

  it("deletes our artifact once the PR has no files, or the setting turns off", async () => {
    const { kv, calls, sync } = setup();
    await sync({ ...SHOWN, prArtifacts: true });
    expect(await sync({ ...SHOWN, count: 0, prArtifacts: true })).toBe("deleted");
    expect(calls.at(-1)).toMatchObject({ url: ARTIFACT_URL, method: "DELETE" });
    expect(kv.store.has(prArtifactCacheKey("acme", PR))).toBe(false);

    await sync({ ...SHOWN, prArtifacts: true });
    expect(await sync({ ...SHOWN, prArtifacts: false })).toBe("deleted");
  });

  it("never throws on a GitHub failure", async () => {
    const kv = new FakeKv();
    kv.store.set("ghtok:42", { value: "ghs_test" });
    const env = { GITHUB_CACHE: kv, ...GITHUB_APP_CFG_ENV } as unknown as Env;
    const failing = (async () =>
      new Response("slow down", { status: 429 })) as unknown as typeof fetch;
    const outcome = await syncPrArtifact(
      env,
      githubAppConfig(env)!,
      42,
      PR,
      { ...SHOWN, prArtifacts: true },
      "acme",
      failing,
    );
    expect(outcome).toBe("failed");
    expect(kv.store.has(prArtifactCacheKey("acme", PR))).toBe(false);
  });
});

describe("prArtifactBody", () => {
  it("turns a video into a link and leaves images alone", () => {
    const body =
      '<video src="https://embed.uploads.sh/a.mp4" controls></video>\n<img src="https://embed.uploads.sh/b.png">';
    expect(prArtifactBody(body)).toBe(
      '[video](https://embed.uploads.sh/a.mp4)\n<img src="https://embed.uploads.sh/b.png">',
    );
  });
});
