import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it } from "vitest";
import { createAuth, isCliSessionUserAgent, upsertGithubLogin, type AuthEnv } from "./auth";
import * as schema from "./schema";
import { createFakeD1 } from "./test/fake-d1";

describe("isCliSessionUserAgent", () => {
  it("matches the uploads CLI device-flow User-Agent", () => {
    expect(isCliSessionUserAgent("@buildinternet/uploads/1.2.3 (device-token)")).toBe(true);
    expect(isCliSessionUserAgent("@buildinternet/uploads")).toBe(true);
  });

  it("rejects browsers and empty values", () => {
    expect(isCliSessionUserAgent("Mozilla/5.0 (Macintosh) Chrome/120")).toBe(false);
    expect(isCliSessionUserAgent(null)).toBe(false);
    expect(isCliSessionUserAgent(undefined)).toBe(false);
  });
});

// Issue #580: captured via the github socialProvider's mapProfileToUser hook
// (see src/auth.ts), which runs on every completed GitHub OAuth callback —
// this exercises just the upsert itself, not the wiring through Better Auth.
describe("upsertGithubLogin", () => {
  function orm() {
    return drizzle(createFakeD1(), { schema });
  }

  it("inserts a new row for a first-time link", async () => {
    const db = orm();
    await upsertGithubLogin(db, "123", "octocat");
    const rows = await db.select().from(schema.githubIdentity);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ accountId: "123", login: "octocat" });
  });

  it("last-write-wins: a re-authentication with a renamed login overwrites the stored value", async () => {
    const db = orm();
    await upsertGithubLogin(db, "123", "octocat");
    await upsertGithubLogin(db, "123", "octocat-renamed");
    const rows = await db.select().from(schema.githubIdentity);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ accountId: "123", login: "octocat-renamed" });
  });

  it("never throws — swallows a write failure (e.g. blank inputs are no-ops)", async () => {
    const db = orm();
    await expect(upsertGithubLogin(db, "", "octocat")).resolves.toBeUndefined();
    await expect(upsertGithubLogin(db, "123", "")).resolves.toBeUndefined();
    expect(await db.select().from(schema.githubIdentity)).toHaveLength(0);
  });
});

// A pending `$context` created by one request can never settle for another
// once the first request ends (workerd cross-request promise rule), so
// createAuth only shares an instance after its init has settled.
describe("createAuth instance sharing", () => {
  function env(): AuthEnv {
    return {
      DB: createFakeD1(),
      BETTER_AUTH_SECRET: "x".repeat(32),
      BETTER_AUTH_URL: "https://uploads.sh",
      WEB_ORIGIN: "https://uploads.sh",
      ENVIRONMENT: "production",
      AUTH_RATE_LIMIT_DISABLED: "true",
    };
  }

  it("does not hand an instance that is still initializing to a concurrent caller", async () => {
    const e = env();
    const [first, second] = await Promise.all([createAuth(e), createAuth(e)]);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
  });

  it("reuses the instance once its init has settled", async () => {
    const e = env();
    const first = await createAuth(e);
    const second = await createAuth(e);
    expect(second).toBe(first);
  });
});

// Rate-limit storage selection (2026-08-23 incident follow-up). The point of
// these two: production must get the binding-backed customStorage, and every
// binding-less caller (tests, bare local envs) must still build without one.
describe("rateLimit storage selection", () => {
  function env(overrides: Partial<AuthEnv> = {}): AuthEnv {
    return {
      DB: createFakeD1(),
      BETTER_AUTH_SECRET: "x".repeat(32),
      BETTER_AUTH_URL: "https://uploads.sh",
      WEB_ORIGIN: "https://uploads.sh",
      ENVIRONMENT: "production",
      ...overrides,
    };
  }

  const allow = { limit: async () => ({ success: true }) };
  const limiters = { RL_SIGN_IN: allow, RL_EMAIL: allow, RL_OAUTH: allow, RL_DEFAULT: allow };

  it("uses the binding-backed customStorage when the rate limiters are bound", async () => {
    const auth = await createAuth(env(limiters));
    const rateLimit = auth?.options.rateLimit;
    expect(rateLimit?.enabled).toBe(true);
    expect(typeof rateLimit?.customStorage?.consume).toBe("function");
    expect(rateLimit?.storage).toBeUndefined();
  });

  it("falls back to Better Auth's memory storage when the binding is absent", async () => {
    const auth = await createAuth(env({ AUTH_RATE_LIMIT_DISABLED: "true" }));
    const rateLimit = auth?.options.rateLimit;
    expect(rateLimit?.customStorage).toBeUndefined();
    expect(rateLimit?.storage).toBe("memory");
  });
});

// End-to-end through Better Auth's own limiter, using a customStorage that
// denies EVERYTHING. Anything that still answers non-429 is genuinely exempt.
describe("rate limiting exemptions (live handler)", () => {
  const deny = { limit: async () => ({ success: false }) };
  function denyAllEnv(): AuthEnv {
    return {
      DB: createFakeD1(),
      BETTER_AUTH_SECRET: "x".repeat(32),
      BETTER_AUTH_URL: "https://uploads.sh",
      WEB_ORIGIN: "https://uploads.sh",
      ENVIRONMENT: "production",
      RL_SIGN_IN: deny,
      RL_EMAIL: deny,
      RL_OAUTH: deny,
      RL_DEFAULT: deny,
    };
  }

  it("never 429s a burst of /get-session — the path is exempt (customRules false)", async () => {
    const auth = await createAuth(denyAllEnv());
    expect(auth).toBeTruthy();
    for (let i = 0; i < 10; i++) {
      const res = await auth!.handler(
        new Request("https://uploads.sh/api/auth/get-session", {
          headers: { "cf-connecting-ip": "203.0.113.7" },
        }),
      );
      expect(res.status).not.toBe(429);
    }
  });

  it("never 429s public JWKS and discovery metadata", async () => {
    const auth = await createAuth(denyAllEnv());
    for (const path of ["/jwks", "/.well-known/oauth-authorization-server"]) {
      const res = await auth!.handler(
        new Request(`https://uploads.sh/api/auth${path}`, {
          headers: { "cf-connecting-ip": "203.0.113.7" },
        }),
      );
      expect(res.status).not.toBe(429);
    }
  });

  it("still 429s a limited path, proving the deny-all storage is wired in", async () => {
    const auth = await createAuth(denyAllEnv());
    const res = await auth!.handler(
      new Request("https://uploads.sh/api/auth/sign-in/magic-link", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
        body: JSON.stringify({ email: "someone@example.com" }),
      }),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("X-Retry-After")).toBe("60");
  });
});

// The sign-in pages' "Email me product updates" box (apps/web
// ProductUpdatesConsent.astro): unticked, it sets a cookie that the session
// hook turns into notify_product_updates = false.
describe("product updates opt-out at sign-up (live handler)", () => {
  async function signUpByMagicLink(cookie?: string) {
    const db = createFakeD1();
    const auth = await createAuth({
      DB: db,
      BETTER_AUTH_SECRET: "x".repeat(32),
      BETTER_AUTH_URL: "https://uploads.sh",
      WEB_ORIGIN: "https://uploads.sh",
      AUTH_RATE_LIMIT_DISABLED: "true",
    });
    const logged: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    try {
      const res = await auth!.handler(
        new Request("https://uploads.sh/api/auth/sign-in/magic-link", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://uploads.sh" },
          body: JSON.stringify({ email: "new@example.com", callbackURL: "/account" }),
        }),
      );
      expect(res.status).toBe(200);
    } finally {
      console.warn = warn;
    }
    const link = /Link: (\S+)/.exec(logged.join("\n"))?.[1];
    expect(link).toBeTruthy();
    await auth!.handler(new Request(link!, { headers: cookie ? { cookie } : {} }));
    const [user] = await drizzle(db, { schema })
      .select()
      .from(schema.user)
      .where(eq(schema.user.email, "new@example.com"));
    return user;
  }

  it("leaves product updates on by default", async () => {
    expect((await signUpByMagicLink())?.notifyProductUpdates).toBe(true);
  });

  it("turns them off when the opt-out cookie rides along", async () => {
    const user = await signUpByMagicLink("uploads_product_updates=off");
    expect(user?.notifyProductUpdates).toBe(false);
  });
});
