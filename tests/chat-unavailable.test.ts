// The chat app's database is optional: unset, unreachable or not set up yet, the rest
// works and the AI routes say so instead of showing zeros.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ deleted: [] as string[] }));
vi.mock("@/lib/auth0-mgmt", () => ({
  listAllRolesNow: async () => [{ id: "r-admin", name: "admin" }],
  listAllUsers: async () => [{ user_id: "auth0|1", email: "ana@example.com", name: "Ana" }],
  getRolesByUserId: async () => ({ rolesByUser: new Map() }),
}));
vi.mock("@/lib/current-user", () => ({ getCurrentRoles: async () => ["admin"], getCurrentUserId: async () => "auth0|me" }));
vi.mock("@/lib/dev-users", () => ({ getDevUserIds: async () => new Set() }));
vi.mock("@/lib/mgmt", () => ({ getMgmtClient: () => ({ roles: { users: { list: async () => [{ user_id: "auth0|me" }] } }, users: { delete: async (id: string) => void h.deleted.push(id) } }) }));

import { NextRequest } from "next/server";
import { getSql } from "@/lib/db";
import { createDatabase, dropDatabase, startDb, stopDb } from "./helpers/db";
import { closeChatSql } from "@/lib/chat-db";
import * as stats from "@/app/api/admin/stats/route";
import * as usage from "@/app/api/admin/usage/route";
import * as users from "@/app/api/admin/users/route";
import * as user from "@/app/api/admin/users/[id]/route";
import * as limit from "@/app/api/admin/users/[id]/limit/route";
import * as conversations from "@/app/api/admin/users/[id]/conversations/route";
import * as agentUsage from "@/app/api/agent/ai-usage/route";

let empty = "";
beforeAll(async () => {
  await startDb();
  empty = await createDatabase();
  process.env.AGENT_READ_TOKEN = "test-read-key";
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(async () => {
  await closeChatSql();
  await dropDatabase(empty);
  await stopDb();
});
beforeEach(() => void (h.deleted.length = 0));

const ctx = { params: Promise.resolve({ id: "auth0%7C1" }) };
const req = (method: string, body?: unknown) => new NextRequest("http://admin.test/api/admin/users/auth0%7C1", { method, body: body ? JSON.stringify(body) : undefined });

describe.each([
  ["unset", () => undefined],
  ["unreachable", () => "postgres://nobody:nothing@127.0.0.1:1/none"],
  ["without its tables", () => empty],
])("chat database %s", (_name, url) => {
  beforeAll(() => {
    const value = url();
    if (value) process.env.CHAT_DATABASE_URL = value;
    else delete process.env.CHAT_DATABASE_URL;
  });

  it("the AI pages' routes answer 503", async () => {
    for (const res of [await stats.GET(), await usage.GET(), await conversations.GET(req("GET"), ctx), await limit.PUT(req("PUT", { limitUsd: 1, period: "daily" }), ctx)]) {
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "chat-unavailable" });
    }
  });

  it("the agent API answers 503, not zeros", async () => {
    const res = await agentUsage.GET(new Request("http://admin.test/x", { headers: { authorization: "Bearer test-read-key" } }), undefined as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "The chat app's data is not available right now." });
  });

  it("the user list still works, marked as without chat data", async () => {
    const res = await users.GET();
    expect(res.headers.get("x-chat-data")).toBe("unavailable");
    expect(await res.json()).toEqual([expect.objectContaining({ id: "auth0|1", totalCostUsd: 0, limit: null })]);
  });

  it("deleting a user with their data is refused before anything is deleted; without it, it works", async () => {
    expect((await user.DELETE(req("DELETE", { purge: true }))).status).toBe(503);
    expect(h.deleted).toEqual([]);
    expect((await user.DELETE(req("DELETE", { purge: false }))).status).toBe(200);
    expect(h.deleted).toEqual(["auth0|1"]);
  });

  it("the app's own database is not affected", async () => {
    expect(await getSql()`SELECT count(*)::int AS n FROM preorder_campaigns`).toMatchObject([{ n: 0 }]);
  });
});

describe("the chat database without the right to delete", () => {
  it("deleting a user with their data is refused before anything is deleted", async () => {
    const role = `t4a_read_${randomBytes(4).toString("hex")}`;
    const sql = getSql();
    const url = new URL(process.env.DATABASE_URL!);
    await sql.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'read'; GRANT USAGE ON SCHEMA public TO ${role};
      GRANT SELECT, DELETE ON conversations, user_usage TO ${role}; GRANT SELECT, INSERT, UPDATE ON user_limits TO ${role}`);
    url.username = role;
    url.password = "read";
    process.env.CHAT_DATABASE_URL = url.href;
    try {
      expect((await user.DELETE(req("DELETE", { purge: true }))).status).toBe(503);
      expect(h.deleted).toEqual([]);
      await sql.unsafe(`GRANT DELETE ON user_limits TO ${role}`);
      expect((await user.DELETE(req("DELETE", { purge: true }))).status).toBe(200);
      expect(h.deleted).toEqual(["auth0|1"]);
    } finally {
      await closeChatSql();
      await sql.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  });
});
