// Connections that break inside a transaction, more often than the pool has places: each
// caller gets an error, nothing is half written, and everything works again afterwards.
// (An error outside of any promise would fail this file too.)
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatUnavailable, purgeChatUser, saveLimit } from "@/lib/chat-db";
import { connectionLost, getSql, transactOnce } from "@/lib/db";
import { getAgent, saveAgent } from "@/lib/portal-agents";
import { campaigns, deleteCampaign, editCampaign } from "@/models/preorder-campaign";
import { submissions } from "@/models/preorder-submission";
import { clearDb, count, create, find, get, startDb, stopDb } from "./helpers/db";
import { seedConversation, seedLimit } from "./helpers/seed";

let other: postgres.Sql; // not one of the app's connections
beforeAll(async () => {
  await startDb();
  other = postgres(process.env.DATABASE_URL!, { max: 2, onnotice: () => {}, connection: { application_name: "other" } });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(async () => {
  await other.end();
  await stopDb();
});
beforeEach(clearDb);

const killAll = () => other`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND application_name <> 'other' AND pid <> pg_backend_pid()`;
const waiting = async () => (await other<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].n;

/** Many calls, all held up by `lock` inside their transaction when their connections end. */
async function breakInside(lock: (tx: postgres.TransactionSql) => Promise<unknown>, call: () => Promise<unknown>, times: number) {
  for (let round = 0; round < 3; round++) {
    const errors: unknown[] = [];
    let ended = 0;
    await other.begin(async (tx) => {
      await lock(tx);
      const calls = Array.from({ length: times }, () => call().then(() => "worked", (e) => errors.push(e)).finally(() => ended++));
      await vi.waitFor(async () => expect(await waiting()).toBeGreaterThan(3), { timeout: 5000 });
      // Calls that waited for a place in the pool get in as others end: end those as well.
      while (ended < times) {
        await killAll();
        await new Promise((r) => setTimeout(r, 50));
      }
      await Promise.all(calls);
    });
    expect(errors).toHaveLength(times);
    for (const e of errors) expect(connectionLost(e) || e instanceof ChatUnavailable, String(e)).toBe(true);
  }
}

describe("connections that break inside a transaction", () => {
  it("editing and deleting a campaign", async () => {
    const c = await create(campaigns, { title: "before", tabs: [] });
    const lock = (tx: postgres.TransactionSql) => tx`SELECT 1 FROM preorder_campaigns WHERE id = ${c._id} FOR UPDATE`;
    await breakInside(lock, async () => editCampaign(await get(campaigns, c._id).catch(() => c), (d) => void (d.title = "half")), 12);
    await breakInside(lock, () => deleteCampaign(c._id), 12);
    expect((await get(campaigns, c._id)).title).toBe("before");
    await Promise.all(Array.from({ length: 12 }, async (_, i) => editCampaign(await get(campaigns, c._id), (d) => void (d.title = `after ${i}`))));
    expect((await get(campaigns, c._id)).title).toMatch(/^after/);
    expect(await deleteCampaign(c._id)).toBe(true);
  }, 60_000);

  it("saving an agent's clients", async () => {
    const save = (note: string) => saveAgent({ partnerMkId: "a1", partnerName: "A", clients: [], note, actor: null });
    await save("before");
    await breakInside((tx) => tx`SELECT pg_advisory_xact_lock(hashtext('portal-agent'), hashtext('a1'))`, () => save("half"), 12);
    expect((await getAgent("a1"))!.note).toBe("before");
    await Promise.all(Array.from({ length: 12 }, () => save("after")));
    expect((await getAgent("a1"))!.note).toBe("after");
  }, 60_000);

  it("deleting a user's chat data", async () => {
    await seedConversation({ userId: "auth0|1" });
    await seedLimit({ userId: "auth0|1", limitUsd: 5, period: "daily" });
    await breakInside((tx) => tx`SELECT 1 FROM user_limits WHERE user_id = 'auth0|1' FOR UPDATE`, () => purgeChatUser("auth0|1"), 8);
    expect(await other`SELECT 1 FROM conversations`).toHaveLength(1);
    await saveLimit("auth0|1", 9, "daily");
    await purgeChatUser("auth0|1");
    expect(await other`SELECT 1 FROM conversations`).toHaveLength(0);
  }, 60_000);
});

describe("a transaction that is done exactly once", () => {
  const add = (tx: postgres.TransactionSql, seq: number) => tx`INSERT INTO preorder_submissions ${tx(submissions.newRow(tx, { campaignId: "c", partnerMkId: "p", partnerName: "P", seq }))}`;

  it("runs again when the connection breaks before the commit", async () => {
    let runs = 0;
    const seq = await transactOnce(async (tx) => {
      runs++;
      await add(tx, 1);
      if (runs === 1) await killAll();
      await tx`SELECT 1`;
      return 1;
    });
    expect([seq, runs, await count(submissions)]).toEqual([1, 2, 1]);
  });

  it("does not repeat an error of its own", async () => {
    let runs = 0;
    await expect(transactOnce(async (tx) => { runs++; await add(tx, 1); throw new Error("no"); })).rejects.toThrow("no");
    expect([runs, await count(submissions)]).toEqual([1, 0]);
    expect((await getSql()`SELECT 1`).length).toBe(1);
    expect(await find(submissions)).toEqual([]);
  });
});
