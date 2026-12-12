/**
 * Dual-auth guards for `/v1/workspaces/:workspace/*`: accept either a bearer
 * token or a session and set the same `WorkspaceVars`, so handlers and
 * `requireScope` never need to know which one arrived.
 */
import { ForbiddenError, NotFoundError, UnauthorizedError } from "@uploads/errors";
import { setIssueContext } from "@uploads/observability/issues";
import type { Context, MiddlewareHandler } from "hono";
import { type WorkspaceScope } from "./auth-db";
import { FILE_SCOPES } from "./auth-db";
import { adminWorkspaceOr403, memberWorkspaceOr404, membershipsForUser } from "./org-workspaces";
import {
  requireSessionUser,
  sessionAuth,
  type SessionUser,
  type SessionVars,
} from "./session-auth";
import { userClientPrincipal } from "./client-activity";
import { MCP_OAUTH_AUDIENCES, isJwtShaped, jwksFetcherFor, verifyOAuthJwt } from "./oauth-jwt";
import { INTERNAL_API_HOST } from "./routes/internal-slack";
import { verifyUploadTicket } from "./upload-ticket";
import { userUploaderIdentity } from "./uploader-identity";
import { COLLABORATOR_SCOPES, isRepoCollaboratorRequest } from "./repo-collaborator";
import {
  loadWorkspaceRecord,
  type WorkspaceRecord,
  workspaceAuth,
  workspaceGovernanceAuth,
  type GovernanceVars,
  type WorkspaceVars,
  isWorkspaceTokenShaped,
} from "./workspace";

/** Combined context vars for routes reachable by either auth path. */
export type DualAuthVars = {
  Variables: WorkspaceVars["Variables"] &
    SessionVars["Variables"] & {
      /**
       * Session `userId`, set only when `authSource === "session"`. Lets
       * `requireSessionAdmin` skip a second `get-session` round trip.
       */
      sessionUserId?: string;
    };
  Bindings: Env;
};

/**
 * In-process handoff for a session `userId` already resolved upstream,
 * keyed on the exact `Request`. Only `presetResolvedSessionUser` writes it,
 * so an external request can never carry a forged identity. That is why
 * this is a WeakMap and not a header.
 */
const PRERESOLVED_USER = new WeakMap<Request, string>();

/**
 * Records that `request`'s session was already verified in-process (e.g.
 * `me.ts`'s `forwardToWorkspaceFiles`). Call it on the exact `Request` that
 * will reach `dualWorkspaceAuth`.
 */
export function presetResolvedSessionUser(request: Request, userId: string): void {
  PRERESOLVED_USER.set(request, userId);
}

/**
 * A preset takes priority over any `Authorization` header still riding on a
 * forwarded `/me` request, so an already-validated bearer-session caller is
 * never sent down the token path and rejected a second time.
 */
export function hasPreresolvedSession(request: Request): boolean {
  return PRERESOLVED_USER.has(request);
}

/**
 * Resolves the session `userId` once per request: the preset handoff if
 * present, otherwise a real `sessionAuth` round trip. Throws on no session.
 */
export async function resolveSessionUserId(c: Context<SessionVars>): Promise<string> {
  const preresolvedUserId = PRERESOLVED_USER.get(c.req.raw);
  if (preresolvedUserId !== undefined) return preresolvedUserId;
  await sessionAuth(c, async () => {});
  await requireSessionUser(c, async () => {});
  return (c.get("sessionUser") as SessionUser).id;
}

/**
 * Guards a workspace route with either a bearer token (as `workspaceAuth`)
 * or a session (member check as `memberWorkspaceOr404`).
 *
 * A presented bearer is authoritative and never falls back to a cookie.
 * A session caller gets every `FILE_SCOPES`: membership is all-or-nothing on
 * the file plane. A preset session always wins over the bearer check. The
 * bearer branch can't be narrowed to `up_`-shaped tokens (unlike
 * `dualGovernanceAuth`) because it still accepts legacy hash tokens.
 */
export function dualWorkspaceAuth(): MiddlewareHandler<DualAuthVars> {
  return async (c, next) => {
    const authorization = c.req.header("Authorization");
    if (authorization?.startsWith("Ticket ")) {
      // Upload tickets are honored only from uploads-mcp's service binding.
      if (!ticketRoute(c.req.method, new URL(c.req.url))) throw new UnauthorizedError();
      await relayedTicketAuth(c, authorization.slice("Ticket ".length));
      return next();
    }
    if (!hasPreresolvedSession(c.req.raw) && authorization?.startsWith("Bearer ")) {
      const token = authorization.slice("Bearer ".length);
      if (isJwtShaped(token) && new URL(c.req.url).hostname === INTERNAL_API_HOST) {
        await relayedOAuthAuth(c, token);
        return next();
      }
      return workspaceAuth(c as unknown as Parameters<typeof workspaceAuth>[0], next);
    }

    const userId = await resolveSessionUserId(c as unknown as Context<SessionVars>);

    const name = c.req.param("workspace");
    if (!name) throw new UnauthorizedError();
    // Independent reads: run the membership check and the KV record together.
    const recordPromise = loadWorkspaceRecord(c.env, name);
    recordPromise.catch(() => undefined);
    await memberWorkspaceOr404(c.env, userId, name);
    const record = await recordPromise;
    if (!record) throw new NotFoundError("workspace not found", { code: "workspace_not_found" });

    c.set("workspace", record);
    c.set("workspaceName", name);
    c.set("authScopes", [...FILE_SCOPES]);
    c.set("authSource", "session");
    c.set("authPrincipal", `session-user:${userId}`);
    // `isEntitledToClaimRepo` treats a null minting user as not entitled, so a
    // session caller must carry their own identity or repo claims fail.
    c.set("uploaderIdentity", userUploaderIdentity(userId));
    c.set("sessionUserId", userId);
    setIssueContext({ userId, workspace: name });
    await next();
  };
}

/**
 * A hosted-MCP OAuth access token, relayed by uploads-mcp over its `API`
 * service binding so a tool call runs the same route code as the CLI and
 * web. Only host `api.internal` gets here, and only a service binding can
 * send that host (see routes/internal-slack.ts), so a JWT sent to the public
 * API is still refused by `workspaceAuth`.
 *
 * The token is verified here, not trusted from uploads-mcp: signature,
 * issuer, and an MCP audience, the same checks uploads-mcp ran
 * (apps/mcp/src/index.ts `oauthAuth`). The path workspace must be one the
 * token lists, or, for one repo's files and comment, a workspace that repo
 * is linked to where the token's user can write to it on GitHub
 * (repo-collaborator.ts). The collaborator case keeps only `files:read` and
 * `files:write`. Any other failure is a uniform 401.
 */
async function relayedOAuthAuth(c: Context<DualAuthVars>, token: string): Promise<void> {
  // The issuer is `${AUTH_ORIGIN}/api/auth` in uploads-mcp; it is served
  // same-origin on the web origin (#731), which is this worker's WEB_ORIGIN.
  const origin = (c.env.WEB_ORIGIN || "https://uploads.sh").replace(/\/+$/, "");
  const verified = await verifyOAuthJwt(token, {
    issuer: `${origin}/api/auth`,
    audience: MCP_OAUTH_AUDIENCES,
    jwksFetcher: jwksFetcherFor(c.env),
  });
  const name = c.req.param("workspace");
  if (!verified || !name) throw new UnauthorizedError();
  const sub = typeof verified.raw.sub === "string" ? verified.raw.sub : null;
  const listed = verified.workspaces.includes(name);
  // Only a user can be a collaborator; a token without `sub` stays in its list.
  if (!listed && !sub) throw new UnauthorizedError();
  const record = await loadWorkspaceRecord(c.env, name);
  if (!record) throw new UnauthorizedError();
  if (!listed && !(await isRepoCollaboratorRequest(c, sub!, name, record))) {
    throw new UnauthorizedError();
  }

  c.set("workspace", record);
  c.set("workspaceName", name);
  c.set("authScopes", listed ? verified.scopes : collaboratorScopes(verified.scopes));
  c.set("authSource", "oauth");
  c.set("authPrincipal", `oauth-user:${sub ?? "unknown"}`);
  c.set("uploaderIdentity", userUploaderIdentity(sub));
  if (sub) c.set("clientPrincipal", userClientPrincipal(sub));
  setIssueContext({ userId: sub, workspace: name });
}

/**
 * What a relayed upload ticket may call: the one upload (`PUT files/:key`)
 * and the GitHub steps `put` takes around it (key resolution, promote, the
 * managed comment). Anything else, or any host but `api.internal`, is
 * refused.
 */
function ticketRoute(method: string, url: URL): boolean {
  if (url.hostname !== INTERNAL_API_HOST) return false;
  const rest = url.pathname.split("/").slice(4).join("/");
  if (method === "PUT") return rest.startsWith("files/") || rest.startsWith("mcp/file-slots/");
  return (
    method === "POST" &&
    (rest === "github/private-prefix" || rest === "github/promote" || rest === "github/comment")
  );
}

/**
 * A `sign_upload_url` ticket, relayed by uploads-mcp when the PUT to its
 * upload URL arrives (`PUT /u/<ticket>`, which carries no bearer). Only
 * host `api.internal` gets here, as for `relayedOAuthAuth`.
 *
 * The ticket is verified here with the same derived key uploads-mcp signs
 * it with. It stands in for the credential that minted it: the uploader it
 * names, and the scopes that credential had (`files:write` when it lists
 * none). It never grants `files:delete`. Any failure is a uniform 401.
 */
async function relayedTicketAuth(c: Context<DualAuthVars>, ticket: string): Promise<void> {
  const claims = await verifyUploadTicket(c.env, ticket);
  const name = c.req.param("workspace");
  if (!claims || !name || claims.ws !== name) throw new UnauthorizedError();
  const record = await loadWorkspaceRecord(c.env, name);
  if (!record) throw new UnauthorizedError();

  const userId = claims.who.kind === "user" ? claims.who.userId : null;
  if (userId) await requireTicketAccess(c, userId, name, record);
  c.set("workspace", record);
  c.set("workspaceName", name);
  c.set(
    "authScopes",
    (claims.scopes ?? ["files:write"]).filter(
      (scope): scope is "files:read" | "files:write" =>
        scope === "files:read" || scope === "files:write",
    ),
  );
  c.set("authSource", "ticket");
  c.set(
    "authPrincipal",
    claims.who.kind === "user"
      ? `ticket-user:${claims.who.userId}`
      : claims.who.kind === "service"
        ? `ticket-service:${claims.who.tokenId}`
        : "ticket:unknown",
  );
  c.set("uploaderIdentity", claims.who);
  if (userId) c.set("clientPrincipal", userClientPrincipal(userId));
  setIssueContext({ userId, workspace: name });
}

/** `scopes` cut to what a repo-collaborator grant can carry. */
function collaboratorScopes<S extends string>(scopes: readonly S[]): S[] {
  return scopes.filter((s) => (COLLABORATOR_SCOPES as readonly string[]).includes(s));
}

/**
 * A user's ticket acts only where its user could act with a bearer: as a
 * member, or as a collaborator on one repo's files and comment. uploads-mcp
 * signs tickets after routing a call, so this re-checks the routing rather
 * than trusting it. Saving the `put` result to the ticket's own slot is
 * always allowed: `putSlotHandler` checks the ticket names that slot.
 */
async function requireTicketAccess(
  c: Context<DualAuthVars>,
  userId: string,
  name: string,
  record: WorkspaceRecord,
): Promise<void> {
  const rest = new URL(c.req.url).pathname.split("/").slice(4);
  if (c.req.method === "PUT" && rest[0] === "mcp" && rest[1] === "file-slots") return;
  try {
    await memberWorkspaceOr404(c.env, userId, name);
    return;
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
  }
  if (!(await isRepoCollaboratorRequest(c, userId, name, record))) throw new UnauthorizedError();
}

/**
 * Session-only admin/owner gate, layered after `dualWorkspaceAuth()`. A no-op
 * for bearer callers, whose gate stays the route's `requireScope`.
 *
 * Membership is already proven, so a non-admin member gets 403, not 404. The
 * role is looked up again here rather than carried in `WorkspaceVars`, to
 * keep a session-only concept out of the shared type.
 *
 * Reads `sessionUserId` rather than `sessionUser`, which is unset on the
 * preset fast path.
 */
export function requireSessionAdmin(): MiddlewareHandler<DualAuthVars> {
  return async (c, next) => {
    if (c.get("authSource") === "session") {
      const userId = c.get("sessionUserId");
      const name = c.get("workspaceName");
      if (!userId || !name) throw new UnauthorizedError();
      const [membership] = await membershipsForUser(c.env, userId, { slug: name });
      const role = membership?.role;
      if (role !== "admin" && role !== "owner") {
        throw new ForbiddenError("workspace admin or owner role required", {
          code: "workspace_admin_required",
        });
      }
    }
    await next();
  };
}

/** Combined context vars for a `dualGovernanceAuth`-guarded route. */
export type GovernanceSessionVars = {
  Variables: GovernanceVars["Variables"] & SessionVars["Variables"];
  Bindings: Env;
};

/**
 * Dual-auth guard for workspace governance scopes (`workspace:invite`,
 * `workspace:manage`, ...). Unlike `dualWorkspaceAuth`, a session caller is
 * not granted scopes; they must be an org admin/owner.
 *
 * A preset session wins over any bearer. Otherwise only an `up_`-shaped
 * bearer is treated as a governance token and delegated to
 * `workspaceGovernanceAuth`; any other bearer is a Better Auth session
 * bearer and goes through `resolveSessionUserId` like a cookie.
 *
 * The session path sets `governanceMintingUserId` to the session user, so
 * handlers written against `GovernanceVars` work from either path.
 */
export function dualGovernanceAuth(
  requiredScope: WorkspaceScope,
): MiddlewareHandler<GovernanceSessionVars> {
  return async (c, next) => {
    const authorization = c.req.header("Authorization");
    const rawToken = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    if (!hasPreresolvedSession(c.req.raw) && isWorkspaceTokenShaped(rawToken)) {
      return workspaceGovernanceAuth(requiredScope)(
        c as unknown as Parameters<ReturnType<typeof workspaceGovernanceAuth>>[0],
        next,
      );
    }

    const userId = await resolveSessionUserId(c as unknown as Context<SessionVars>);
    const name = c.req.param("name") ?? c.req.param("workspace");
    if (!name) throw new UnauthorizedError();

    await adminWorkspaceOr403(c.env, userId, name);

    c.set("governanceMintingUserId", userId);
    setIssueContext({ userId, workspace: name });
    await next();
  };
}
