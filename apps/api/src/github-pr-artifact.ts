/**
 * Pull request artifacts (GitHub public preview): one Markdown artifact in
 * the PR's Artifacts tab that repeats the managed comment. Opt-in per repo
 * (`comment.prArtifacts` in `.uploads.yml`) or per workspace.
 *
 * Written as the GitHub App installation, which already has Pull requests
 * write. Images stay on uploads.sh URLs (GitHub's camo proxy loads them in
 * artifacts as it does in comments). A `<video>` tag does not render in an
 * artifact, so one becomes a link, the same as issue artifacts in the CLI.
 *
 * `PUT .../artifacts/{name}` creates or replaces our own artifact, and every
 * write adds a version. A KV hash of the last body written skips unchanged
 * syncs, so a PR event with nothing new does not pile up versions or spend
 * the preview API's write budget. Versions are left unassociated with a
 * commit: the list view hides an associated version once the PR moves past
 * its commit, and the comment only re-syncs on our own events.
 *
 * Never throws. A failure is logged and the comment and check carry on.
 */
import { githubFetch, githubHeaders, installationToken, type GithubAppConfig } from "./github-app";
import type { GhTarget } from "./github-comment-render";
import { sha256Hex } from "./workspace";

/** Same name as the CLI's issue artifact. GitHub rejects parentheses in names. */
export const PR_MEDIA_ARTIFACT_NAME = "uploads.sh media";

/** Long only to spare a rewrite of an unchanged body. A miss just writes again. */
const BODY_HASH_TTL = 60 * 60 * 24 * 30; // 30 days.

export function prArtifactCacheKey(
  workspaceName: string,
  target: Pick<GhTarget, "repo" | "num">,
): string {
  return `ghartifact:${workspaceName}:${target.repo.toLowerCase()}#${target.num}`;
}

/**
 * The comment body, with any `<video>` tag rewritten to a link. Artifact
 * Markdown drops `<video>`. `<img>` tags are left alone.
 */
export function prArtifactBody(commentBody: string): string {
  return commentBody.replace(/<video\b([^>]*)>[\s\S]*?<\/video>/gi, (full, attrs: string) => {
    const src = /src\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    return src ? `[video](${src})` : full;
  });
}

export type PrArtifactOutcome = "written" | "deleted" | "unchanged" | "skipped" | "failed";

/**
 * Bring the PR's artifact in step with the comment just synced. Writes when
 * the repo opts in and the comment shows files; deletes our artifact when it
 * no longer should exist (files gone, or the setting turned off).
 */
export async function syncPrArtifact(
  env: Env,
  cfg: GithubAppConfig,
  installationId: number,
  target: GhTarget,
  gathered: { body: string; count: number; noUploads: boolean; prArtifacts: boolean },
  workspaceName: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PrArtifactOutcome> {
  if (target.kind !== "pull") return "skipped";
  const cacheKey = prArtifactCacheKey(workspaceName, target);
  const want = gathered.prArtifacts && gathered.count > 0 && !gathered.noUploads;
  try {
    const cached = (await env.GITHUB_CACHE.get(cacheKey)) as string | null;
    // Nothing written before and nothing to write: no GitHub call at all, so
    // repos that never opt in pay one KV read.
    if (!want && cached === null) return "skipped";

    const token = await installationToken(env, cfg, installationId, fetchImpl);
    if (!token) return logFailure(target, "token_unavailable");
    const url = `https://api.github.com/repos/${target.repo}/pulls/${target.num}/artifacts/${encodeURIComponent(PR_MEDIA_ARTIFACT_NAME)}`;

    if (!want) {
      const res = await githubFetch(fetchImpl, url, {
        method: "DELETE",
        headers: githubHeaders(token),
      });
      // 404: already gone (deleted by hand, or never landed).
      if (!res.ok && res.status !== 404) return logFailure(target, `delete_${res.status}`);
      await env.GITHUB_CACHE.delete(cacheKey);
      return "deleted";
    }

    const body = prArtifactBody(gathered.body);
    const hash = await sha256Hex(body);
    if (cached === hash) return "unchanged";

    const res = await githubFetch(fetchImpl, url, {
      method: "PUT",
      headers: { ...githubHeaders(token), "content-type": "application/json" },
      body: JSON.stringify({ body }),
    });
    if (!res.ok) return logFailure(target, `put_${res.status}`);
    await env.GITHUB_CACHE.put(cacheKey, hash, { expirationTtl: BODY_HASH_TTL });
    return "written";
  } catch (err) {
    return logFailure(target, err instanceof Error ? err.message : String(err));
  }
}

function logFailure(target: GhTarget, reason: string): "failed" {
  console.warn(
    JSON.stringify({
      message: "pr artifact sync failed",
      repo: target.repo,
      num: target.num,
      reason,
    }),
  );
  return "failed";
}
