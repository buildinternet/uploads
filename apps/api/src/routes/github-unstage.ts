/**
 * POST /v1/workspaces/:workspace/github/unstage (issue #1124). Clears a
 * branch's staged files, or the listed keys, by setting `gh.status=unstaged`;
 * the objects and their URLs stay. The logic is `unstageGithubFiles`
 * (`../github-unstage`), which the hosted MCP `unstage` tool calls through
 * this route.
 */
import { ValidationError } from "@uploads/errors";
import type { Context } from "hono";
import { unstageGithubFiles } from "../github-unstage";
import type { WorkspaceVars } from "../workspace";
import { validateBranch, validateRepo } from "./github-target-validation";
import { jsonBody } from "./json-body";

export async function githubUnstageHandler(c: Context<WorkspaceVars>) {
  const body = await jsonBody(c);
  const repo = body.repo === undefined ? undefined : validateRepo(body.repo);
  const branch = body.branch === undefined ? undefined : validateBranch(body.branch);
  let keys: string[] | undefined;
  if (body.keys !== undefined) {
    if (!Array.isArray(body.keys) || body.keys.some((key) => typeof key !== "string")) {
      throw new ValidationError("keys must be an array of strings.", { code: "invalid_body" });
    }
    keys = body.keys as string[];
  }
  if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
    throw new ValidationError("dryRun must be a boolean.", { code: "invalid_body" });
  }
  return c.json(
    await unstageGithubFiles(c.env, c.get("workspace"), c.get("workspaceName"), {
      repo,
      branch,
      keys,
      dryRun: body.dryRun === true,
    }),
  );
}
