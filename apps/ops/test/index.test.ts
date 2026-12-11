/// <reference types="node" />
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { resetOAuthJwksCacheForTests } from "@uploads/mcp/oauth";
import { SqliteD1, database } from "../../api/test/helpers/sqlite-d1";
import { createHandler } from "../src/server";

const MCP_URL = "https://agents.uploads.sh/ops";
const ISSUER = "https://uploads.sh/api/auth";

let keys: CryptoKeyPair;
let jwks: { keys: JWK[] };

beforeAll(async () => {
  resetOAuthJwksCacheForTests();
  keys = await generateKeyPair("RS256");
  jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" }] };
});

const handler = createHandler({ jwksFetcher: async () => jwks });

function sign(sub: string, audience = MCP_URL) {
  return new SignJWT({ scope: "files:read" })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setSubject(sub)
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
}

function setup() {
  const sqlite = new SqliteD1([
    "migrations/20260822120000_auth_tables.sql",
    "migrations/20260715120000_uploads_cli_observability.sql",
    "migrations/20261119120000_report_context.sql",
    "migrations/20261211120000_report_review_status.sql",
  ]);
  const addUser = sqlite.db.prepare(
    `INSERT INTO user (id, name, email, email_verified, created_at, updated_at, role, banned)
     VALUES (?, ?, ?, 1, 0, 0, ?, ?)`,
  );
  addUser.run("op", "Op", "op@example.com", "admin", null);
  addUser.run("plain", "Plain", "plain@example.com", "user", null);
  addUser.run("banned", "Banned", "banned@example.com", "admin", 1);
  const addReport = sqlite.db.prepare(
    `INSERT INTO uploads_cli_reports (id, created_at, message, type, surface, workspace, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  addReport.run("rpt_1", "2026-12-01T00:00:00.000Z", "put fails", "bug", "cli", "acme", "plain");
  addReport.run("rpt_2", "2026-12-02T00:00:00.000Z", "x".repeat(700), "idea", "mcp", null, null);
  const env = { DB: database(sqlite), MCP_URL, AUTH_ORIGIN: "https://uploads.sh" } as Env;
  return { sqlite, env };
}

async function rpc(env: Env, token: string | null, method: string, params: unknown = {}) {
  const res = await handler.fetch!(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }) as Request<unknown, IncomingRequestCfProperties>,
    env,
    {} as ExecutionContext,
  );
  return res;
}

async function callTool(env: Env, token: string, name: string, args: Record<string, unknown>) {
  const res = await rpc(env, token, "tools/call", { name, arguments: args });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  return { ...body.result, json: () => JSON.parse(body.result.content[0]!.text) };
}

describe("uploads-ops auth", () => {
  it("serves protected-resource metadata naming the auth server", async () => {
    const { env } = setup();
    const res = await handler.fetch!(
      new Request("https://agents.uploads.sh/.well-known/oauth-protected-resource/ops") as never,
      env,
      {} as ExecutionContext,
    );
    expect(await res.json()).toMatchObject({
      resource: MCP_URL,
      authorization_servers: [ISSUER],
    });
  });

  it("challenges a missing or wrong-audience token", async () => {
    const { env } = setup();
    const missing = await rpc(env, null, "tools/list");
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain(
      "/.well-known/oauth-protected-resource/ops",
    );
    // A token for the public server doesn't open this one.
    const publicToken = await sign("op", "https://agents.uploads.sh/mcp");
    expect((await rpc(env, publicToken, "tools/list")).status).toBe(401);
  });

  it("refuses non-admins and banned admins, checked on every call", async () => {
    const { env } = setup();
    expect((await rpc(env, await sign("plain"), "tools/list")).status).toBe(403);
    expect((await rpc(env, await sign("banned"), "tools/list")).status).toBe(403);
  });

  it("404s paths the zone route matches by prefix", async () => {
    const { env } = setup();
    const res = await handler.fetch!(
      new Request("https://agents.uploads.sh/opsfoo", { method: "POST" }) as never,
      env,
      {} as ExecutionContext,
    );
    expect(res.status).toBe(404);
  });
});

describe("feedback tools", () => {
  it("lists feedback newest first with the sender and review status", async () => {
    const { env } = setup();
    const token = await sign("op");
    const list = await callTool(env, token, "list_feedback", {});
    const { feedback } = list.json();
    expect(feedback.map((f: { id: string }) => f.id)).toEqual(["rpt_2", "rpt_1"]);
    expect(feedback[0].message).toHaveLength(601);
    expect(feedback[1]).toMatchObject({
      type: "bug",
      sender: { workspace: "acme", email: "plain@example.com" },
      review: { status: "open", note: null },
    });
  });

  it("sets status, filters on it, and clears the note when reopened", async () => {
    const { env, sqlite } = setup();
    const token = await sign("op");
    const set = await callTool(env, token, "set_feedback_status", {
      ids: ["rpt_1", "rpt_missing"],
      status: "addressed",
      note: "fixed in #1500",
    });
    expect(set.json()).toMatchObject({ updated: ["rpt_1"], notFound: ["rpt_missing"] });
    expect(
      sqlite.db
        .prepare(
          "SELECT status, status_note, status_updated_by FROM uploads_cli_reports WHERE id = ?",
        )
        .get("rpt_1"),
    ).toEqual({ status: "addressed", status_note: "fixed in #1500", status_updated_by: "op" });

    const open = (await callTool(env, token, "list_feedback", { status: "open" })).json();
    expect(open.feedback.map((f: { id: string }) => f.id)).toEqual(["rpt_2"]);

    await callTool(env, token, "set_feedback_status", {
      ids: ["rpt_1"],
      status: "open",
      note: "x",
    });
    expect(
      sqlite.db
        .prepare("SELECT status, status_note FROM uploads_cli_reports WHERE id = ?")
        .get("rpt_1"),
    ).toEqual({ status: "open", status_note: null });
  });

  it("rejects a malformed date", async () => {
    const { env } = setup();
    const res = await callTool(env, await sign("op"), "list_feedback", { since: "yesterday" });
    expect(res.isError).toBe(true);
  });
});
