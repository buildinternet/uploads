/**
 * `uploads hook pre-pr-screenshot` — agent PreToolUse / beforeShellExecution
 * handler, triggered on `gh pr create`. Stay quiet when the GitHub App will
 * attach fresh staged files automatically.
 *
 * Always fail-open. Disable with UPLOADS_HOOK_DISABLE=1.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createUploadsClient } from "../client.js";
import { resolveConfig } from "../config.js";
import { fileExpiredTokenStore } from "../expired-tokens.js";
import { writeCommandHelp } from "../cli-style.js";
import { resolveRepo } from "../github-gh.js";
import { resolveStagedBinding, type StagedBinding } from "../commands.js";

const HOOK_CMD = "pre-pr-screenshot";
const VISUAL_EXT = /\.(astro|tsx|jsx|vue|svelte|html|css|scss|less)$/i;
const EMAIL_PATH = /(?:^|\/)email\//i;
const FIND_TIMEOUT_MS = 5_000;

const HOOK_HELP = `uploads hook <name> — agent harness hook handlers (stdin JSON → stdout JSON)

Usage:
  uploads hook pre-pr-screenshot

Invoked by Claude Code / Codex / Grok / Cursor hooks. Never blocks.
Harness manifests no-op (exit 0, no output) when this binary is not on PATH.

  pre-pr-screenshot
    If the shell command is \`gh pr create\`:
      - flag stale files or a manual attachment step for this branch
      - suggest a screenshot for UI changes if none are staged

Disable with UPLOADS_HOOK_DISABLE=1.
`;

const STALE_STAGED_MS = 30 * 24 * 60 * 60 * 1000;

export type StagedInspect = {
  /** Still-staged files for this branch, or null when the lookup failed. */
  count: number | null;
  /** Every matching file is older than 30 days. */
  allStale: boolean;
  repo?: string;
};

export type HookDeps = {
  stdin: string;
  testFiles?: string;
  cwd?: string;
  /**
   * Tests pass this and skip the richer inspect. Production uses
   * `defaultInspectStaged` when both are omitted.
   */
  countStaged?: (branch: string) => Promise<number | null>;
  inspectStaged?: (branch: string) => Promise<StagedInspect | null>;
  isFork?: () => boolean | null;
  /** Repo binding for the cwd's repo; null/throw → unknown (keeps the promote advice). */
  binding?: () => Promise<StagedBinding | null>;
  git?: {
    isRepo: () => boolean;
    branch: () => string | null;
    changedFiles: () => string[];
  };
};

/** Claude/Codex: tool_input.command · Grok: toolInput.command · Cursor: command */
export function shellCommandFromHookInput(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const o = raw as Record<string, unknown>;
  const toolInput = (o.tool_input ?? o.toolInput) as Record<string, unknown> | undefined;
  if (toolInput && typeof toolInput.command === "string") return toolInput.command;
  if (typeof o.command === "string") return o.command;
  return "";
}

export function isCursorHookInput(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const o = raw as Record<string, unknown>;
  return "conversation_id" in o || "workspace_roots" in o || "cursor_version" in o;
}

/**
 * Working directory the harness says the command runs in. Claude/Codex/Grok
 * send a top-level `cwd`; Cursor sends `workspace_roots`. The hook process's
 * own cwd can be a different checkout (Claude desktop worktree sessions run
 * hooks from the main checkout), so this wins over `process.cwd()`.
 */
export function cwdFromHookInput(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.cwd === "string" && o.cwd) return o.cwd;
  const roots = o.workspace_roots;
  if (Array.isArray(roots) && typeof roots[0] === "string" && roots[0]) return roots[0];
  return null;
}

/** Directory of a leading `cd <dir> &&` (or `;`) in the command, resolved against `base`. */
export function leadingCdDir(command: string, base: string): string | null {
  const m = command.match(/^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)/);
  if (!m) return null;
  const dir = resolve(base, m[1].replace(/^["']|["']$/g, ""));
  return existsSync(dir) ? dir : null;
}

/**
 * True when the command actually invokes `gh pr create`: at the start of the
 * command or after a shell separator (`;` `&&` `||` `|` `(` newline), allowing
 * leading `VAR=value` assignments and extra whitespace. Pragmatic, not a shell
 * parser: quoted substrings are blanked first, so `grep "gh pr create" f` and
 * `echo 'gh pr create'` don't match, and a program argument such as
 * `rg gh pr create` doesn't either because the match must sit in command position.
 */
export function looksLikeGhPrCreate(command: string): boolean {
  const unquoted = command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""');
  const invocation = unquoted.match(
    /(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*gh\s+pr\s+create(?=\s|[;&|)]|$)([^;&|)\n]*)/,
  );
  if (!invocation) return false;
  // Explicit targets may not match the checkout we're inspecting.
  return !/(?:^|\s)(?:--(?:help|dry-run|head|repo|attach)(?:[=\s]|$)|-[hHR])/.test(invocation[1]);
}

export function isVisualPath(filePath: string): boolean {
  if (/\.(?:test|spec)\.[^/]+$/i.test(filePath)) return false;
  return VISUAL_EXT.test(filePath) || EMAIL_PATH.test(filePath);
}

export function anyVisual(files: string[]): boolean {
  return files.some(isVisualPath);
}

export function formatAdvisory(message: string, cursor: boolean): string {
  if (cursor) {
    return JSON.stringify({ additional_context: message, agentMessage: message });
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: message,
    },
    systemMessage: message,
  });
}

function runGit(args: string[], cwd: string, timeoutMs = 5_000): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function defaultGit(cwd: string): NonNullable<HookDeps["git"]> {
  return {
    isRepo: () => runGit(["rev-parse", "--is-inside-work-tree"], cwd) === "true",
    branch: () => {
      const b = runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
      return !b || b === "HEAD" ? null : b;
    },
    changedFiles: () => {
      const defaultBranch =
        runGit(["remote", "show", "origin"], cwd, 8_000)
          .split("\n")
          .map((l) => l.match(/HEAD branch:\s*(.+)/)?.[1]?.trim())
          .find(Boolean) || "main";
      const mergeBase =
        runGit(["merge-base", `origin/${defaultBranch}`, "HEAD"], cwd) ||
        runGit(["merge-base", defaultBranch, "HEAD"], cwd);
      const diff = mergeBase
        ? runGit(["diff", "--name-only", "--diff-filter=d", mergeBase, "HEAD"], cwd)
        : runGit(["diff", "--name-only", "--diff-filter=d", "HEAD"], cwd);
      return diff ? diff.split("\n").filter(Boolean) : [];
    },
  };
}

async function withTimeout<T>(request: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<null>((finish) => {
        timer = setTimeout(() => finish(null), FIND_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function stagedFilters(repo: string, branch: string) {
  return {
    "gh.repo": repo.toLowerCase(),
    "gh.branch": branch.toLowerCase(),
    "gh.status": "staged",
  };
}

async function defaultInspectStaged(branch: string, cwd: string): Promise<StagedInspect | null> {
  try {
    const config = resolveConfig({ requireToken: false });
    if (!config.token) return null;
    const client = createUploadsClient(config, { expiredTokens: fileExpiredTokenStore() });
    // Never fall back to a workspace-wide scan. Resolve the repo in the same
    // worktree as the branch, even when the harness launched us elsewhere.
    const repo = resolveRepo(undefined, (cmd, args) =>
      execFileSync(cmd, args, {
        cwd,
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
    const result = await withTimeout(client.findFiles(stagedFilters(repo, branch), { limit: 20 }));
    if (!result) return null;
    const now = Date.now();
    const allStale =
      !result.cursor &&
      result.items.length > 0 &&
      result.items.every((item) => {
        const at = Date.parse(item.metadata?.["gh.staged-at"] ?? "");
        return Number.isFinite(at) && now - at > STALE_STAGED_MS;
      });
    return { count: result.items.length, allStale, repo };
  } catch {
    return null;
  }
}

async function defaultBinding(repo?: string): Promise<StagedBinding | null> {
  if (!repo) return null;
  const config = resolveConfig({ requireToken: false });
  if (!config.token) return null;
  const client = createUploadsClient(config, { expiredTokens: fileExpiredTokenStore() });
  return withTimeout(resolveStagedBinding(client, repo));
}

function defaultIsFork(cwd: string): boolean | null {
  try {
    const out = execFileSync("gh", ["repo", "view", "--json", "isFork", "-q", ".isFork"], {
      cwd,
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out === "true") return true;
    if (out === "false") return false;
    return null;
  } catch {
    return null;
  }
}

/** Returns advisory JSON, or null when silent. Never throws for product paths. */
export async function runPrePrScreenshot(deps: HookDeps): Promise<string | null> {
  if (process.env.UPLOADS_HOOK_DISABLE === "1") return null;

  let raw: unknown;
  try {
    raw = deps.stdin.trim() ? JSON.parse(deps.stdin) : null;
  } catch {
    return null;
  }

  const command = shellCommandFromHookInput(raw);
  if (!command || !looksLikeGhPrCreate(command)) return null;

  const baseCwd = cwdFromHookInput(raw) ?? deps.cwd ?? process.cwd();
  const cwd = leadingCdDir(command, baseCwd) ?? baseCwd;
  const git = deps.git ?? defaultGit(cwd);
  if (!git.isRepo()) return null;

  const branch = git.branch();
  if (!branch) return null;

  const inspected = await (deps.inspectStaged
    ? deps.inspectStaged(branch)
    : deps.countStaged
      ? deps
          .countStaged(branch)
          .then((count) => (count === null ? null : { count, allStale: false, repo: undefined }))
      : defaultInspectStaged(branch, cwd));
  if (inspected === null || inspected.count === null) return null; // error/unconfigured → fail open
  const staged = inspected.count;

  const advise = (message: string) => formatAdvisory(message, isCursorHookInput(raw));
  if (staged > 0) {
    if (inspected.allStale) {
      return advise(
        "Staged files are over 30 days old. Check `uploads staged` before opening this PR.",
      );
    }
    const binding = await (deps.binding ? deps.binding() : defaultBinding(inspected.repo)).catch(
      () => null,
    );
    if (binding?.state === "other") {
      return advise(
        "Staged files are in a different workspace from this repo. Check `uploads staged`.",
      );
    }
    if ((deps.isFork ?? (() => defaultIsFork(cwd)))()) {
      return advise(
        "Fork PRs need manual attachment. Check the PR for screenshots after opening it.",
      );
    }
    if (binding?.autoAttach) return null;
    return advise(
      "If staged files are missing after the PR opens, run `uploads attach --promote --pr <num>`.",
    );
  }

  // Skip the reminder when the command already embeds media.
  if (
    /github\.com\/user-attachments\/|https:\/\/(?:embed\.|storage\.)?uploads\.sh\/|!\[[^\]]*\]\(|<img\s/i.test(
      command,
    )
  )
    return null;

  const testFiles = deps.testFiles ?? process.env.UPLOADS_HOOK_TEST_FILES;
  const changed = testFiles ? testFiles.split("\n").filter(Boolean) : git.changedFiles();
  if (!anyVisual(changed)) return null;

  if ((deps.isFork ?? (() => defaultIsFork(cwd)))()) {
    return advise("If this fork changes the UI, attach a screenshot directly to the PR.");
  }
  return advise(
    `If this UI change needs a screenshot, stage it on ${branch} with \`uploads attach <shot.png> --branch\`.`,
  );
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runHook(args: string[], help = false): Promise<number> {
  const name = args[0];
  if (help || !name || name === "--help" || name === "-h") {
    writeCommandHelp(HOOK_HELP);
    return 0;
  }

  if (name !== HOOK_CMD) {
    process.stderr.write(`unknown hook: ${name} (expected ${HOOK_CMD})\n`);
    return 2;
  }

  try {
    const out = await runPrePrScreenshot({ stdin: await readStdin() });
    if (out) process.stdout.write(out);
  } catch {
    // fail-open
  }
  return 0;
}
