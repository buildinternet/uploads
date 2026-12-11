/**
 * A `WorkspaceApi` backed by uploads-api's own route handlers, for unit
 * tests of tools that read through the API. Auth is skipped: the workspace
 * is set directly, as `dualWorkspaceAuth` would.
 */
import { Hono, type Context } from "hono";
import { respondError } from "../../api/src/error-response";
import {
  githubMediaHandler,
  githubPullContextHandler,
  githubStagedBranchesHandler,
  githubStagedScopesHandler,
} from "../../api/src/routes/github-media";
import type { WorkspaceRecord, WorkspaceVars } from "../../api/src/workspace";
import { workspaceApi, type WorkspaceApi } from "../src/api-client";

type Handler = (c: Context<WorkspaceVars>) => Promise<Response>;

const ROUTES: Record<string, Handler> = {
  "/github/media": githubMediaHandler,
  "/github/pull-context": githubPullContextHandler,
  "/github/staged-scopes": githubStagedScopesHandler,
  "/github/staged-branches": githubStagedBranchesHandler,
};

export function handlerApi(
  env: Env,
  workspace: WorkspaceRecord,
  workspaceName: string,
): WorkspaceApi {
  const app = new Hono<WorkspaceVars>().onError((err, c) => respondError(c, err));
  for (const [path, handler] of Object.entries(ROUTES)) {
    app.get(`/v1/workspaces/:workspace${path}`, async (c) => {
      c.set("workspace", workspace);
      c.set("workspaceName", workspaceName);
      return handler(c);
    });
  }
  return workspaceApi({
    api: {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        app.fetch(new Request(input, init), env),
    },
    authorization: "Bearer test",
    workspaceName,
  } as Parameters<typeof workspaceApi>[0]);
}
