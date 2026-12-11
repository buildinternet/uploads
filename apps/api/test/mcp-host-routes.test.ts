/**
 * The relay-host routes uploads-mcp calls instead of reading D1/KV itself
 * (routes/mcp-host.ts): session, file slots, and the events guard.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/index";
import { signUploadTicket } from "../src/upload-ticket";
import { sha256Hex, type WorkspaceRecord } from "../src/workspace";
import { FakeKv } from "./fake-kv";
import { SqliteD1 } from "./helpers/sqlite-d1";

const WS = "acme";
const TOKEN = "up_acme_secret-token";
const SECRETS_KEY = "test-workspace-secrets-key";
const MIGRATIONS = [
  "migrations/20260710120000_auth.sql",
  "migrations/20260712230000_token_minting_user.sql",
  "migrations/20260817180000_token_last_used.sql",
  "migrations/20260925120000_workspace_service_tokens.sql",
  "migrations/20261007120000_client_activity.sql",
];

beforeAll(() => {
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
});

let sqlite: SqliteD1;
let kv: FakeKv;
let env: Env;
let pending: Promise<unknown>[];

beforeEach(async () => {
  sqlite = new SqliteD1(MIGRATIONS);
  kv = new FakeKv();
  pending = [];
  const record: WorkspaceRecord = {
    provider: "r2",
    bucket: "shared",
    binding: "UPLOADS_DEFAULT",
    prefix: "acme/",
    publicBaseUrl: "https://storage.uploads.sh",
    tokenHash: await sha256Hex(TOKEN),
    maxKeyDepth: 4,
  };
  await kv.put(`ws:${WS}`, JSON.stringify(record));
  env = {
    DB: sqlite as unknown as D1Database,
    REGISTRY: kv,
    WEB_ORIGIN: "https://uploads.test",
    WORKSPACE_SECRETS_KEY: SECRETS_KEY,
  } as unknown as Env;
});
afterEach(() => sqlite?.close());

function request(path: string, init: RequestInit = {}, host = "api.internal") {
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
    passThroughOnException() {},
    props: {},
  };
  return app.request(`https://${host}${path}`, init, env, ctx as unknown as ExecutionContext);
}

const bearer = { Authorization: `Bearer ${TOKEN}` };

async function ticket(slot?: string) {
  const signed = await signUploadTicket(
    { WORKSPACE_SECRETS_KEY: SECRETS_KEY },
    {
      ws: WS,
      who: { kind: "user", userId: "user-1" },
      args: { filename: "a.png" },
      maxBytes: 1024,
      ...(slot ? { slot } : {}),
    },
  );
  return `Ticket ${signed.ticket}`;
}

describe("GET mcp/session", () => {
  it("answers the credential's workspace, scopes, and key policy, and records the client", async () => {
    const res = await request(
      `/v1/workspaces/${WS}/mcp/session?clientName=claude-ai&clientVersion=1.0`,
      { headers: bearer },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      workspace: WS,
      uploader: { kind: "none" },
      policy: { maxKeyDepth: 4 },
    });
    expect(body.scopes).toContain("files:write");
    await Promise.all(pending);
    const row = sqlite.db
      .prepare(`SELECT surface, client_name FROM client_activity WHERE workspace = ?`)
      .get(WS);
    expect(row).toEqual({ surface: "mcp-remote", client_name: "claude-ai" });
  });

  it("infers the workspace from the token on /v1/mcp/session", async () => {
    const res = await request("/v1/mcp/session", { headers: bearer });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ workspace: WS });
  });

  it("is not reachable on the public host", async () => {
    expect((await request("/v1/mcp/session", { headers: bearer }, "api.uploads.sh")).status).toBe(
      404,
    );
    expect(
      (await request(`/v1/workspaces/${WS}/mcp/session`, { headers: bearer }, "api.uploads.sh"))
        .status,
    ).toBe(404);
  });
});

describe("mcp/file-slots", () => {
  it("saves a result under the ticket's slot and reads it back with a bearer", async () => {
    const put = await request(`/v1/workspaces/${WS}/mcp/file-slots/s1`, {
      method: "PUT",
      headers: { Authorization: await ticket("s1"), "Content-Type": "application/json" },
      body: JSON.stringify({ ok: true, key: "a.png" }),
    });
    expect(put.status).toBe(204);
    expect(kv.store.get(`mcpfile:${WS}:s1`)?.expirationTtl).toBe(7200);
    const get = await request(`/v1/workspaces/${WS}/mcp/file-slots/s1`, { headers: bearer });
    expect(await get.json()).toEqual({ result: { ok: true, key: "a.png" } });
    const missing = await request(`/v1/workspaces/${WS}/mcp/file-slots/s2`, { headers: bearer });
    expect(await missing.json()).toEqual({ result: null });
  });

  it("refuses a ticket for another slot, a ticket with no slot, and a bearer write", async () => {
    for (const authorization of [await ticket("other"), await ticket(), `Bearer ${TOKEN}`]) {
      const res = await request(`/v1/workspaces/${WS}/mcp/file-slots/s1`, {
        method: "PUT",
        headers: { Authorization: authorization },
        body: "{}",
      });
      expect(res.status).toBe(404);
    }
    expect(kv.store.has(`mcpfile:${WS}:s1`)).toBe(false);
  });

  it("caps a slot result in bytes, not characters", async () => {
    const res = await request(`/v1/workspaces/${WS}/mcp/file-slots/s1`, {
      method: "PUT",
      headers: { Authorization: await ticket("s1") },
      body: JSON.stringify("中".repeat(100_000)),
    });
    expect(res.status).toBe(400);
  });
});

describe("POST mcp/events", () => {
  it("is only for a signed-in user", async () => {
    const res = await request(`/v1/workspaces/${WS}/mcp/events/subscribe`, {
      method: "POST",
      headers: { ...bearer, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(404);
  });
});
