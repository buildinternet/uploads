/**
 * "Does this workspace already have the GitHub App?" — the session-authenticated
 * install signal the workspace rail's `install github app` CTA needs to
 * self-suppress (issue #492).
 *
 * Why this exists at all: `/v1/:workspace/github/health` answers a different
 * question (is the *App* configured and subscribed to the right events) and is
 * workspace-token auth, while the repo-links listing is admin-only. The web app
 * holds a Better Auth session, so neither is reachable from it.
 *
 * The answer is derived, not stored: a workspace's bound repos come from
 * `github_repo_links` (D1), and each repo's installation is the existing App-JWT
 * lookup, KV-cached under `ghinst:` — so the steady state for a workspace that
 * has installed (and for one that hasn't) is a D1 read plus KV hits, no GitHub
 * traffic.
 *
 * Every failure degrades to `installed: false`, which shows the CTA. Nagging a
 * workspace that already installed is a small cost; hiding the CTA from one
 * that hasn't is the failure that actually matters.
 */

import {
  githubAppConfig,
  installationForRepo,
  installationInfo,
  installationSettingsUrl,
  missingAppPermissions,
  type OptionalAppPermission,
} from "./github-app";
import { listRepoLinksForWorkspace } from "./github-repo-links";
import { dbFor } from "./db-session";

export interface GithubInstallStatus {
  /** false when the App env isn't configured on this worker — the integration is off entirely. */
  configured: boolean;
  /** true only when at least one repo bound to this workspace has the App installed. */
  installed: boolean;
  /** How many bound repos were probed (0 means the workspace has claimed no repos yet). */
  checkedRepos: number;
  /**
   * Only with `{ permissions: true }`: installations behind this workspace's
   * repos that still have to approve newer App permissions.
   */
  pendingPermissions?: PendingPermissions[];
}

export interface PendingPermissions {
  /** GitHub account (org or user) that owns the installation. */
  account: string;
  missing: OptionalAppPermission[];
  /** The installation's settings page on GitHub, where its owner approves. */
  url: string;
}

/**
 * Most bound repos probed per request. A workspace with dozens of claimed
 * repos still answers in a bounded number of subrequests, and the answer is a
 * single boolean — the first installed repo settles it, so the cap only ever
 * matters for a workspace whose *newest* repos are all uninstalled.
 */
export const GITHUB_STATUS_REPO_CAP = 10;

/**
 * Install status for `workspaceName`. Never throws: a D1 outage, a missing
 * App config, or a failed installation lookup all report "not installed".
 */
export async function githubInstallStatus(
  env: Env,
  workspaceName: string,
  fetchImpl: typeof fetch = fetch,
  opts: { permissions?: boolean } = {},
): Promise<GithubInstallStatus> {
  const cfg = githubAppConfig(env);
  if (!cfg) return { configured: false, installed: false, checkedRepos: 0 };

  let repos: string[];
  try {
    const links = await listRepoLinksForWorkspace(dbFor(env), workspaceName);
    repos = links.slice(0, GITHUB_STATUS_REPO_CAP).map((link) => link.repo);
  } catch (err) {
    console.error(
      JSON.stringify({
        message: "github install status link lookup failed",
        workspace: workspaceName,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return { configured: true, installed: false, checkedRepos: 0 };
  }

  if (opts.permissions) return withPendingPermissions(env, cfg, repos, fetchImpl);

  // Sequential with an early exit: the common case is one or two bound repos,
  // and the first hit ends the walk before any further KV/GitHub work.
  for (const repo of repos) {
    const installationId = await installationForRepo(env, cfg, repo, fetchImpl);
    if (installationId !== null) {
      return { configured: true, installed: true, checkedRepos: repos.length };
    }
  }
  return { configured: true, installed: false, checkedRepos: repos.length };
}

/**
 * The full walk for the settings page: every probed repo's installation, and
 * which of them still have newer permissions to approve. Installation lookups
 * and permissions are KV-cached, so this is mostly KV reads.
 */
async function withPendingPermissions(
  env: Env,
  cfg: NonNullable<ReturnType<typeof githubAppConfig>>,
  repos: string[],
  fetchImpl: typeof fetch,
): Promise<GithubInstallStatus> {
  const installationIds = new Set<number>();
  for (const repo of repos) {
    const id = await installationForRepo(env, cfg, repo, fetchImpl);
    if (id !== null) installationIds.add(id);
  }
  const pendingPermissions: PendingPermissions[] = [];
  for (const id of installationIds) {
    const info = await installationInfo(env, cfg, id, fetchImpl);
    if (!info) continue;
    const missing = missingAppPermissions(info.permissions);
    if (missing.length === 0) continue;
    pendingPermissions.push({
      account: info.account,
      missing,
      url: installationSettingsUrl(info, id),
    });
  }
  return {
    configured: true,
    installed: installationIds.size > 0,
    checkedRepos: repos.length,
    pendingPermissions,
  };
}
