/**
 * uploads-mcp relays a caller's OAuth access token, or a `sign_upload_url`
 * ticket, to uploads-api over its `API` service binding (host
 * `api.internal`). `dualWorkspaceAuth` verifies either itself and refuses
 * both on any other host.
 */
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type DualAuthVars, dualWorkspaceAuth } from "../src/dual-workspace-auth";
import { respondError } from "../src/error-response";
import { MCP_OAUTH_AUDIENCES, resetOAuthJwksCacheForTests } from "../src/oauth-jwt";
import { signUploadTicket, type UploadTicketClaims } from "../src/upload-ticket";
import { type WorkspaceRecord } from "../src/workspace";
import { UsageFakeD1 } from "./usage-fake-d1";

const WS = "acme";
const SECRETS_KEY = "test-workspace-secrets-key";
const ISSUER = "https://uploads.sh/api/auth";

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let otherKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let publicJwk: JWK;

beforeAll(async () => {
  // workerd-only API used by the public token lane (workspace.ts).
  if (!(crypto.subtle as SubtleCrypto & { timingSafeEqual?: unknown }).timingSafeEqual) {
    Object.defineProperty(crypto.subtle, "timingSafeEqual", {
      value: (left: ArrayBufferView, right: ArrayBufferView) => {
        const a = new Uint8Array(left.buffer, left.byteOffset, left.byteLength);
        const b = new Uint8Array(right.buffer, right.byteOffset, right.byteLength);
        if (a.length !== b.length) return false;
        let difference = 0;
        for (let index = 0; index < a.length; index++) difference |= a[index] ^ b[index];
        return difference === 0;
      },
    });
  }
  keys = await generateKeyPair("RS256");
  otherKeys = await generateKeyPair("RS256");
  publicJwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
});
beforeEach(() => resetOAuthJwksCacheForTests());

const record: WorkspaceRecord = {
  provider: "r2",
  bucket: "b",
  binding: "UPLOADS_DEFAULT",
  prefix: "acme/",
  publicBaseUrl: "https://storage.uploads.sh",
  tokens: [],
};

function makeEnv(): Env {
  return {
    WEB_ORIGIN: "https://uploads.sh",
    WORKSPACE_SECRETS_KEY: SECRETS_KEY,
    DB: new UsageFakeD1(),
    REGISTRY: { get: async (key: string) => (key === `ws:${WS}` ? record : null) },
    AUTH: {
      fetch: async (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/api/auth/jwks") return Response.json({ keys: [publicJwk] });
        return new Response("not found", { status: 404 });
      },
    },
  } as unknown as Env;
}

async function token(
  claims: Record<string, unknown> = {},
  opts: { audience?: string; issuer?: string; key?: CryptoKey } = {},
): Promise<string> {
  return new SignJWT({
    sub: "user-1",
    workspace: WS,
    workspaces: [WS],
    scope: "files:read files:write",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(opts.issuer ?? ISSUER)
    .setAudience(opts.audience ?? MCP_OAUTH_AUDIENCES[0]!)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(opts.key ?? keys.privateKey);
}

const whoami = (c: import("hono").Context<DualAuthVars>) =>
  c.json({
    workspace: c.get("workspaceName"),
    scopes: c.get("authScopes"),
    source: c.get("authSource"),
    principal: c.get("authPrincipal"),
    identity: c.get("uploaderIdentity"),
  });

const app = new Hono<DualAuthVars>()
  .onError((err, c) => respondError(c, err))
  .get("/:workspace/whoami", dualWorkspaceAuth(), whoami)
  .on(["GET", "PUT"], "/v1/workspaces/:workspace/files/:key{.+}", dualWorkspaceAuth(), whoami);

function call(jwt: string, host = "api.internal", workspace = WS): Promise<Response> {
  return Promise.resolve(
    app.fetch(
      new Request(`https://${host}/${workspace}/whoami`, {
        headers: { Authorization: `Bearer ${jwt}` },
      }),
      makeEnv(),
    ),
  );
}

describe("dualWorkspaceAuth: relayed hosted-MCP OAuth tokens", () => {
  it("accepts a valid token on api.internal and carries its scopes and user", async () => {
    const res = await call(await token());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      workspace: WS,
      scopes: ["files:read", "files:write"],
      source: "oauth",
      principal: "oauth-user:user-1",
    });
  });

  it("refuses the same token on the public host", async () => {
    const res = await call(await token(), "api.uploads.sh");
    expect(res.status).toBe(401);
  });

  it("refuses a workspace the token does not list", async () => {
    const res = await call(await token({ workspaces: ["other"] }));
    expect(res.status).toBe(401);
  });

  it("refuses a token minted for another audience", async () => {
    const res = await call(await token({}, { audience: "https://uploads.sh" }));
    expect(res.status).toBe(401);
  });

  it("refuses a token from another issuer", async () => {
    const res = await call(await token({}, { issuer: "https://evil.example/api/auth" }));
    expect(res.status).toBe(401);
  });

  it("refuses a token signed by another key", async () => {
    const res = await call(await token({}, { key: otherKeys.privateKey }));
    expect(res.status).toBe(401);
  });
});

describe("dualWorkspaceAuth: relayed upload tickets", () => {
  async function ticket(claims: Partial<UploadTicketClaims> = {}, key = SECRETS_KEY) {
    const signed = await signUploadTicket(
      { WORKSPACE_SECRETS_KEY: key },
      {
        ws: WS,
        who: { kind: "user", userId: "user-1" },
        args: { filename: "shot.png" },
        maxBytes: 1024,
        ...claims,
      },
    );
    return signed.ticket;
  }

  function callTicket(
    value: string,
    host = "api.internal",
    workspace = WS,
    method = "PUT",
  ): Promise<Response> {
    return Promise.resolve(
      app.fetch(
        new Request(`https://${host}/v1/workspaces/${workspace}/files/shots/a.png`, {
          method,
          headers: { Authorization: `Ticket ${value}` },
        }),
        makeEnv(),
      ),
    );
  }

  it("acts as the minting credential, with files:write when the ticket lists no scopes", async () => {
    const res = await callTicket(await ticket());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      workspace: WS,
      scopes: ["files:write"],
      source: "ticket",
      principal: "ticket-user:user-1",
      identity: { kind: "user", userId: "user-1" },
    });
  });

  it("carries the ticket's scopes but never files:delete", async () => {
    const res = await callTicket(
      await ticket({ scopes: ["files:read", "files:write", "files:delete"] }),
    );
    expect(await res.json()).toMatchObject({ scopes: ["files:read", "files:write"] });
  });

  it("refuses a ticket on the public host", async () => {
    const res = await callTicket(await ticket(), "api.uploads.sh");
    expect(res.status).toBe(401);
  });

  it("refuses a ticket on a route other than the upload's", async () => {
    const res = await callTicket(await ticket(), "api.internal", WS, "GET");
    expect(res.status).toBe(401);
  });

  it("refuses a ticket for another workspace", async () => {
    const res = await callTicket(await ticket({ ws: "other" }));
    expect(res.status).toBe(401);
  });

  it("refuses a ticket signed with another key", async () => {
    const res = await callTicket(await ticket({}, "some-other-key"));
    expect(res.status).toBe(401);
  });
});
