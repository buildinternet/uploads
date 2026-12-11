/**
 * The operator MCP server's resource (apps/ops): only platform admins get a
 * token for it, on issue and on refresh (isOpsTokenFor, called from
 * customAccessTokenClaims).
 */
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it } from "vitest";
import { isOpsTokenFor, OPS_RESOURCES } from "./auth";
import * as schema from "./schema";
import { createFakeD1 } from "./test/fake-d1";

const OPS = OPS_RESOURCES[0];

async function setup(role: string | null, banned: boolean | null = null) {
  const db = drizzle(createFakeD1(), { schema });
  const id = crypto.randomUUID();
  await db.insert(schema.user).values({
    id,
    name: "Op",
    email: `${id}@example.com`,
    emailVerified: true,
    image: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    role,
    banned,
    banReason: null,
    banExpires: null,
    cliOnboardedAt: null,
    stripeCustomerId: null,
    notifyMemberJoin: true,
    notifyUsageLimits: true,
    notifySlackHolds: true,
    notifyEmailHolds: false,
    notifyProductUpdates: true,
  });
  return { db, id };
}

describe("isOpsTokenFor", () => {
  it("ignores tokens for other resources without reading the user", async () => {
    const { db } = await setup("user");
    await expect(isOpsTokenFor(db, "nobody", ["https://agents.uploads.sh/mcp"])).resolves.toBe(
      false,
    );
    await expect(isOpsTokenFor(db, "nobody", undefined)).resolves.toBe(false);
  });

  it("allows an admin, including in a comma-separated role", async () => {
    const { db, id } = await setup("support,admin");
    await expect(isOpsTokenFor(db, id, [OPS])).resolves.toBe(true);
  });

  it("refuses a non-admin, a banned admin, and a missing user", async () => {
    const plain = await setup("user");
    await expect(isOpsTokenFor(plain.db, plain.id, [OPS])).rejects.toMatchObject({
      status: "FORBIDDEN",
    });
    const banned = await setup("admin", true);
    await expect(isOpsTokenFor(banned.db, banned.id, [OPS])).rejects.toMatchObject({
      status: "FORBIDDEN",
    });
    await expect(isOpsTokenFor(plain.db, undefined, [OPS])).rejects.toMatchObject({
      status: "FORBIDDEN",
    });
  });
});
