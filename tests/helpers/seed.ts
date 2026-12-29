// Rows for the behaviour tests, written the way the app stores them. The tests only
// use these helpers and the app's own routes / services, so they do not depend on the
// database behind them (they ran unchanged on the MongoDB version first).
import { getSql, jsonParam, newId } from "@/lib/db";
import { COUNTRY_RESOLVER_VERSION } from "@/lib/countries";
import { mkCustomers } from "@/models/mk-customer";
import { accessGrants } from "@/models/preorder-access";
import { campaigns } from "@/models/preorder-campaign";
import { submissions } from "@/models/preorder-submission";
import { create } from "./db";

type Data = Record<string, unknown>;

export async function seedCampaign(data: Data): Promise<string> {
  return (await create(campaigns, data))._id;
}
export async function seedSubmission(data: Data): Promise<string> {
  return (await create(submissions, data))._id;
}
export async function seedAccess(data: Data): Promise<void> {
  await create(accessGrants, data);
}
export async function seedCustomer(data: Data): Promise<void> {
  await create(mkCustomers, { mkSyncedAt: new Date(), lastSeenInMk: new Date(), countryResolverVersion: COUNTRY_RESOLVER_VERSION, ...data });
}

type Usage = {
  userId: string; modelId: string; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number; conversationCount?: number; totalCostUsd?: number;
};
export async function seedUsage(rows: Usage[]): Promise<void> {
  const sql = getSql();
  for (const r of rows) {
    await sql`INSERT INTO user_usage ${sql({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, conversationCount: 0, totalCostUsd: 0, ...r })}`;
  }
}
export async function seedLimit(data: { userId: string; limitUsd: number; period: string; currentSpendUsd?: number; periodStart?: Date }): Promise<void> {
  const sql = getSql();
  await sql`INSERT INTO user_limits ${sql({ currentSpendUsd: 0, periodStart: new Date(), updatedAt: new Date(), ...data })}`;
}
export async function seedConversation(data: {
  userId: string; title?: string; model?: string; totalCostUsd?: number; messages?: unknown[]; createdAt?: Date; updatedAt?: Date;
}): Promise<string> {
  const sql = getSql();
  const id = newId();
  const d = { createdAt: new Date(), updatedAt: new Date(), ...data };
  await sql`
    INSERT INTO conversations (id, user_id, title, model, total_cost_usd, created_at, updated_at, messages)
    VALUES (${id}, ${d.userId}, ${d.title ?? null}, ${d.model ?? null}, ${d.totalCostUsd ?? null}, ${d.createdAt}, ${d.updatedAt}, ${jsonParam(sql, d.messages)})`;
  return id;
}
