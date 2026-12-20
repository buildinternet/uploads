import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../src/github-gh.js";
import type { InstallSource } from "../src/install-source.js";
import { runUpdate } from "../src/commands/update.js";

const GLOBAL_SOURCE: InstallSource = {
  kind: "global",
  manager: "npm",
  upgradeCommand: ["npm", "install", "-g", "@buildinternet/uploads@latest"],
};

const WORKSPACE_SOURCE: InstallSource = {
  kind: "workspace",
  manager: "npm",
  upgradeCommand: ["npm", "install", "-g", "@buildinternet/uploads@latest"],
};

const GLOBALS = { apiUrl: "https://x.test", token: "up_acme_secret" };

function fakeRunner(fail?: { onCommand: string; message: string }) {
  const calls: string[][] = [];
  const run: CommandRunner = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (fail && cmd === fail.onCommand) throw new Error(fail.message);
    return "ok\n";
  };
  return { run, calls };
}

function captureStreams() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    err.push(String(chunk));
    return true;
  });
  return { out, err };
}

const outdated = async () => ({ current: "0.9.0", latest: "0.10.0", updateAvailable: true });
const current = async () => ({ current: "0.10.0", latest: "0.10.0", updateAvailable: false });

/** Temp HOME with an agent dir, so the in-process install refresh runs skills. */
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "uploads-update-home-"));
  fs.mkdirSync(path.join(home, ".claude"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("BUILDINTERNET_CONFIG", "/nonexistent/uploads-update-test-config");
  vi.stubEnv("UPLOADS_TOKEN", "");
  vi.stubEnv("UPLOADS_WORKSPACE", "");
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("uploads update", () => {
  it("upgrades, then refreshes by spawning the new binary", async () => {
    captureStreams();
    const { run, calls } = fakeRunner();
    const code = await runUpdate([], {
      globals: GLOBALS,
      runner: run,
      source: GLOBAL_SOURCE,
      check: outdated,
    });
    expect(code).toBe(0);
    expect(calls[0]).toEqual(["npm", "install", "-g", "@buildinternet/uploads@latest"]);
    expect(calls[1]).toEqual(["uploads", "install", "--yes"]);
  });

  it("skips the upgrade when already current, reports the version, and refreshes in process", async () => {
    fs.mkdirSync(path.join(home, ".codex"));
    const { out } = captureStreams();
    const { run, calls } = fakeRunner();
    const code = await runUpdate([], {
      globals: GLOBALS,
      runner: run,
      source: GLOBAL_SOURCE,
      check: current,
    });
    expect(code).toBe(0);
    expect(out.join("")).toMatch(/CLI already at 0\.10\.0/);
    expect(fs.existsSync(path.join(home, ".codex", "hooks.json"))).toBe(false);
    // Skill preflight may call `npm --version`; only the package upgrade is forbidden.
    expect(calls.some((c) => c[0] === "npm" && c.includes("install"))).toBe(false);
    expect(calls.some((c) => c[0] === "npx" && c.includes("skills"))).toBe(true);
    expect(calls).not.toContainEqual(["uploads", "install", "--yes"]);
  });

  it("forwards --verbose to the in-process refresh when already current", async () => {
    const { out } = captureStreams();
    const { run } = fakeRunner();
    const code = await runUpdate(["--verbose"], {
      globals: GLOBALS,
      runner: run,
      source: GLOBAL_SOURCE,
      check: current,
    });
    expect(code).toBe(0);
    // runInstall only prints per-step output when --verbose is forwarded; the
    // fake runner's "ok" output surfacing here is the observable effect of
    // --verbose reaching runInstall through the empty-args refresh call.
    expect(out.join("")).toMatch(/^ {2}ok$/m);
  });

  it("refuses the upgrade outside a global install but still refreshes", async () => {
    const { out } = captureStreams();
    const { run, calls } = fakeRunner();
    const code = await runUpdate([], {
      globals: GLOBALS,
      runner: run,
      source: WORKSPACE_SOURCE,
      check: outdated,
    });
    expect(code).toBe(0);
    // No package upgrade when the source isn't a global install.
    expect(calls.some((c) => c[0] === "npm" && c.includes("install"))).toBe(false);
    expect(out.join("")).toMatch(/workspace checkout/);
  });

  it("aborts before the refresh when the upgrade fails", async () => {
    const { err } = captureStreams();
    const { run, calls } = fakeRunner({ onCommand: "npm", message: "boom" });
    const code = await runUpdate([], {
      globals: GLOBALS,
      runner: run,
      source: GLOBAL_SOURCE,
      check: outdated,
    });
    expect(code).toBe(1);
    expect(calls).toEqual([["npm", "install", "-g", "@buildinternet/uploads@latest"]]);
    expect(err.join("")).toMatch(/npm install -g @buildinternet\/uploads@latest/);
  });

  it("explains a permissions failure", async () => {
    const { err } = captureStreams();
    const { run } = fakeRunner({ onCommand: "npm", message: "EACCES: permission denied" });
    const code = await runUpdate([], {
      globals: GLOBALS,
      runner: run,
      source: GLOBAL_SOURCE,
      check: outdated,
    });
    expect(code).toBe(1);
    expect(err.join("")).toMatch(/without sudo/);
  });

  it("--dry-run prints the plan and runs nothing", async () => {
    const { out } = captureStreams();
    const { run, calls } = fakeRunner();
    const code = await runUpdate(["--dry-run"], {
      globals: GLOBALS,
      runner: run,
      source: GLOBAL_SOURCE,
      check: outdated,
    });
    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(out.join("")).toMatch(/would run — npm install -g/);
    expect(out.join("")).toMatch(/would run — uploads install/);
  });

  it("--skip-install upgrades only", async () => {
    captureStreams();
    const { run, calls } = fakeRunner();
    const code = await runUpdate(["--skip-install"], {
      globals: GLOBALS,
      runner: run,
      source: GLOBAL_SOURCE,
      check: outdated,
    });
    expect(code).toBe(0);
    expect(calls).toEqual([["npm", "install", "-g", "@buildinternet/uploads@latest"]]);
  });

  it("rejects an unknown positional", async () => {
    captureStreams();
    const { run } = fakeRunner();
    await expect(
      runUpdate(["bogus"], {
        globals: GLOBALS,
        runner: run,
        source: GLOBAL_SOURCE,
        check: current,
      }),
    ).rejects.toThrow(/takes no arguments/);
  });
});
