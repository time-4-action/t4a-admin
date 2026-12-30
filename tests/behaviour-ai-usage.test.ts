// AI usage, limits and conversations of the chat app, as the admin routes show them.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ deleted: [] as string[] }));
vi.mock("@/lib/auth0-mgmt", () => ({
  listAllRolesNow: async () => [{ id: "r-admin", name: "admin" }],
  listAllUsers: async () => [
    { user_id: "auth0|1", email: "ana@example.com", name: "Ana", picture: "p1" },
    { user_id: "auth0|2", email: "bor@example.com", name: "Bor", picture: "p2" },
    { user_id: "auth0|dev", email: "dev@example.com", name: "Dev", picture: "p3" },
  ],
  getRolesByUserId: async () => ({ rolesByUser: new Map([["auth0|1", ["AI User"]], ["auth0|dev", ["dev"]]]) }),
}));
vi.mock("@/lib/current-user", () => ({ getCurrentRoles: async () => ["admin"], getCurrentUserId: async () => "auth0|me" }));
vi.mock("@/lib/dev-users", () => ({ getDevUserIds: async () => new Set(["auth0|dev"]) }));
vi.mock("@/lib/mgmt", () => ({ getMgmtClient: () => ({ roles: { users: { list: async () => [{ user_id: "auth0|me" }] } }, users: { delete: async (id: string) => void h.deleted.push(id) } }) }));

import { NextRequest } from "next/server";
import { startDb, stopDb, clearDb } from "./helpers/db";
import { seedConversation, seedLimit, seedUsage } from "./helpers/seed";
import * as stats from "@/app/api/admin/stats/route";
import * as usage from "@/app/api/admin/usage/route";
import * as users from "@/app/api/admin/users/route";
import * as user from "@/app/api/admin/users/[id]/route";
import * as limit from "@/app/api/admin/users/[id]/limit/route";
import * as conversations from "@/app/api/admin/users/[id]/conversations/route";

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const putLimit = (id: string, body: unknown) =>
  limit.PUT(new NextRequest("http://admin.test/x", { method: "PUT", body: JSON.stringify(body) }), ctx(encodeURIComponent(id)));
const limitOf = async (id: string) => (await (await users.GET()).json()).find((u: { id: string }) => u.id === id).limit;

beforeAll(startDb);
afterAll(stopDb);
beforeEach(async () => {
  await clearDb();
  h.deleted.length = 0;
});

async function seedAll() {
  await seedUsage([
    { userId: "auth0|1", modelId: "m-a", inputTokens: 100, outputTokens: 10, cacheReadTokens: 7, cacheCreationTokens: 3, conversationCount: 2, totalCostUsd: 1.5 },
    { userId: "auth0|1", modelId: "m-b", inputTokens: 5_000_000_000, outputTokens: 5, conversationCount: 1, totalCostUsd: 0.25 },
    { userId: "auth0|2", modelId: "m-a", inputTokens: 1, outputTokens: 1, conversationCount: 1, totalCostUsd: 2 },
    { userId: "auth0|gone", modelId: "m-c", inputTokens: 1, outputTokens: 1, conversationCount: 1, totalCostUsd: 0.125 },
    { userId: "auth0|dev", modelId: "m-a", inputTokens: 9, outputTokens: 9, conversationCount: 9, totalCostUsd: 99 },
  ]);
}

describe("AI usage routes", () => {
  it("dashboard: totals, users and models without dev users", async () => {
    await seedAll();
    await seedConversation({ userId: "auth0|1" });
    await seedConversation({ userId: "auth0|dev" });
    await seedConversation({ userId: "auth0|1", createdAt: new Date(Date.now() - 3 * 86_400_000) });
    expect(await (await stats.GET()).json()).toEqual({
      totalCostUsd: 3.875,
      activeUsers: 3,
      convToday: 2,
      byUser: [
        { userId: "auth0|2", name: "bor@example.com", costUsd: 2 },
        { userId: "auth0|1", name: "ana@example.com", costUsd: 1.75 },
        { userId: "auth0|gone", name: "auth0|gone", costUsd: 0.125 },
      ],
      byModel: [
        { modelId: "m-a", costUsd: 3.5 },
        { modelId: "m-b", costUsd: 0.25 },
        { modelId: "m-c", costUsd: 0.125 },
      ],
    });
  });

  it("dashboard with no data is all zeros", async () => {
    expect(await (await stats.GET()).json()).toEqual({ totalCostUsd: 0, activeUsers: 0, convToday: 0, byUser: [], byModel: [] });
  });

  it("usage table: every token column as a number, most expensive first", async () => {
    await seedAll();
    const rows = await (await usage.GET()).json();
    expect(rows.map((r: { userId: string; modelId: string }) => [r.userId, r.modelId])).toEqual([["auth0|2", "m-a"], ["auth0|1", "m-a"], ["auth0|1", "m-b"], ["auth0|gone", "m-c"]]);
    expect(rows[1]).toEqual({
      userId: "auth0|1", email: "ana@example.com", modelId: "m-a", inputTokens: 100, outputTokens: 10, cacheReadTokens: 7, cacheCreationTokens: 3, conversationCount: 2, totalCostUsd: 1.5,
    });
    expect(rows[2].inputTokens).toBe(5_000_000_000);
    expect(rows[2].cacheReadTokens).toBe(0);
  });

  it("users: spend, limit and roles; dev users hidden", async () => {
    await seedAll();
    await seedLimit({ userId: "auth0|1", limitUsd: 20, period: "monthly", currentSpendUsd: 2.5, periodStart: new Date("2026-12-01") });
    const list = await (await users.GET()).json();
    expect(list.map((u: { id: string }) => u.id)).toEqual(["auth0|1", "auth0|2"]);
    expect(list[0]).toMatchObject({
      name: "Ana", email: "ana@example.com", picture: "p1", totalCostUsd: 1.75, roles: ["AI User"],
      limit: { userId: "auth0|1", limitUsd: 20, period: "monthly", currentSpendUsd: 2.5, periodStart: "2026-12-01T00:00:00.000Z", updatedAt: expect.any(String) },
    });
    expect(list[1]).toMatchObject({ totalCostUsd: 2, limit: null, roles: [] });
  });

  it("limit: the first save starts at zero spend, a later one never resets the spend", async () => {
    expect(await (await putLimit("auth0|1", { limitUsd: 10, period: "weekly" })).json()).toEqual({ ok: true });
    const first = await limitOf("auth0|1");
    expect(first).toMatchObject({ limitUsd: 10, period: "weekly", currentSpendUsd: 0 });
    expect(first.periodStart).toEqual(expect.any(String));
    await clearDb();
    await seedLimit({ userId: "auth0|1", limitUsd: 1, period: "daily", currentSpendUsd: 7.5, periodStart: new Date("2026-12-20") });
    await putLimit("auth0|1", { limitUsd: 12.5, period: "total" });
    expect(await limitOf("auth0|1")).toMatchObject({ limitUsd: 12.5, period: "total", currentSpendUsd: 7.5, periodStart: "2026-12-20T00:00:00.000Z" });
  });

  it("conversations: newest first, message content always text", async () => {
    await seedConversation({ userId: "auth0|1", title: "Old", createdAt: new Date("2026-12-01T10:00:00Z"), updatedAt: new Date("2026-12-28T10:00:00Z") });
    const id = await seedConversation({
      userId: "auth0|1", title: "New", model: "m-a", totalCostUsd: 0.5, createdAt: new Date("2026-12-02T10:00:00Z"), updatedAt: new Date("2026-12-02T11:00:00Z"),
      messages: [{ role: "user", content: "hi", createdAt: new Date("2026-12-02T10:00:00Z") }, { role: "assistant", content: [{ type: "text", text: "hello" }] }],
    });
    await seedConversation({ userId: "auth0|2", title: "Other" });
    const list = await (await conversations.GET(new Request("http://admin.test/x"), ctx("auth0|1"))).json();
    expect(list).toEqual([
      {
        id, title: "New", model: "m-a", totalCostUsd: 0.5, createdAt: "2026-12-02T10:00:00.000Z", updatedAt: "2026-12-02T11:00:00.000Z", messageCount: 2,
        messages: [
          { role: "user", content: "hi", createdAt: "2026-12-02T10:00:00.000Z" },
          { role: "assistant", content: '[{"text":"hello","type":"text"}]', createdAt: null },
        ],
      },
      expect.objectContaining({ title: "Old", model: "", totalCostUsd: 0, messageCount: 0, messages: [] }),
    ]);
  });

  it("deleting a user purges their AI data only when asked", async () => {
    await seedAll();
    await seedLimit({ userId: "auth0|1", limitUsd: 20, period: "monthly" });
    await seedConversation({ userId: "auth0|1" });
    await seedConversation({ userId: "auth0|2" });
    const del = (body: unknown) => user.DELETE(new NextRequest("http://admin.test/api/admin/users/auth0%7C1", { method: "DELETE", body: JSON.stringify(body) }));
    expect(await (await del({ purge: false })).json()).toEqual({ ok: true });
    expect(await (await usage.GET()).json()).toHaveLength(4);
    expect(await (await del({ purge: true })).json()).toEqual({ ok: true });
    expect(h.deleted).toEqual(["auth0|1", "auth0|1"]);
    expect((await (await usage.GET()).json()).map((r: { userId: string }) => r.userId)).toEqual(["auth0|2", "auth0|gone"]);
    expect(await limitOf("auth0|1")).toBeNull();
    expect((await (await stats.GET()).json()).convToday).toBe(1);
  });
});
