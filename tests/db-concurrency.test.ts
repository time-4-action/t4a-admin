// What must hold when several people, or the app and Metakocka, write at the same time.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, getSql, migrate, newId } from "@/lib/db";
import { getMkCustomer } from "@/lib/mk-customers";
import { saveAgent, updateAgentClients, getAgent } from "@/lib/portal-agents";
import { genShareToken, ensureShareToken, findCampaign, findSubmission } from "@/lib/preorder";
import { patchSubmission } from "@/lib/preorder-admin";
import { applyTerms } from "@/lib/agent-preorder-terms";
import { deleteCustomerRule, upsertCustomerRule, upsertMarket } from "@/lib/preorder-markets";
import { publishResult, readSubmissionOrder, registerSalesOrder, unlockUnregistered } from "@/lib/preorder-mk";
import { mkCustomers } from "@/models/mk-customer";
import { campaigns, deleteCampaign, editCampaign, savePriceBooks } from "@/models/preorder-campaign";
import { grantAccess, accessGrants } from "@/models/preorder-access";
import { submissions, updateSubmission } from "@/models/preorder-submission";
import { builderPresets } from "@/models/builder-preset";
import { clearDb, count, create, createDatabase, dropDatabase, get, patchRow, startDb, stopDb } from "./helpers/db";
import { MkFake } from "./helpers/mk-fake";
import { baseCampaign } from "./helpers/fixtures";

const ADMIN = { source: "admin", email: "admin@example.com" } as const;

beforeAll(startDb);
afterAll(stopDb);
beforeEach(clearDb);

const makeCampaign = () => create(campaigns, { title: "C", status: "open", tabs: baseCampaign().tabs, markets: [{ id: "m1", name: "One" }, { id: "m2", name: "Two" }] });
// What a request holds: the campaign as it was when the request began.
const stale = async (id: string) => (await findCampaign(id))!;

describe("one campaign, several editors", () => {
  it("keeps every customer rule saved at the same time from stale reads", async () => {
    const { _id } = await makeCampaign();
    const docs = await Promise.all(Array.from({ length: 12 }, () => stale(_id)));
    await Promise.all(docs.map((doc, i) => upsertCustomerRule(doc, `p${i}`, { partnerName: `P${i}`, note: `n${i}` }, null)));
    const after = await stale(_id);
    expect(after.customerRules.map((r) => r.partnerMkId).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `p${i}`).sort());
  });

  it("the sheet autosave, a market edit, a rule removal and new price books do not undo each other", async () => {
    const { _id } = await makeCampaign();
    await upsertCustomerRule(await stale(_id), "gone", { partnerName: "Gone" }, null);
    const [a, b, c, d, e] = await Promise.all(Array.from({ length: 5 }, () => stale(_id)));
    await Promise.all([
      editCampaign(a, (doc) => void (doc.tabs = [{ ...doc.tabs[0], name: "Renamed" }])),
      upsertMarket(b, { name: "Uno" }, "m1"),
      upsertMarket(c, { countries: ["SI"] }, "m2"),
      deleteCustomerRule(d, "gone"),
      savePriceBooks(e, [{ pricelist: "VIP", entries: [{ code: "x", net: 1.5 }], missing: 0 }]),
    ]);
    const after = await stale(_id);
    expect(after.tabs.map((t) => t.name)).toEqual(["Renamed"]);
    expect(after.markets.map((m) => [m.name, m.countries])).toEqual([["Uno", []], ["Two", ["SI"]]]);
    expect(after.customerRules).toEqual([]);
    expect(after.priceBooks[0]).toMatchObject({ pricelist: "VIP", entries: [{ code: "x", net: 1.5, taxCode: null }] });
  });

  it("two changes of terms on one market both stay", async () => {
    const { _id } = await makeCampaign();
    const [a, b] = [await stale(_id), await stale(_id)];
    await Promise.all([
      applyTerms(a, { layer: "market", marketId: "m1", set: { note: "Hello" } }, "x"),
      applyTerms(b, { layer: "market", marketId: "m1", set: { minOrderAmount: 100 } }, "y"),
    ]);
    expect((await stale(_id)).markets[0].config).toEqual({ note: "Hello", minOrderAmount: 100 });
  });

  it("everyone who opens the invite dialog first gets the same link", async () => {
    const { _id } = await makeCampaign();
    const docs = await Promise.all(Array.from({ length: 8 }, () => stale(_id)));
    const tokens = await Promise.all(docs.map(ensureShareToken));
    expect(new Set(tokens).size).toBe(1);
    expect((await stale(_id)).shareToken).toBe(tokens[0]);
    expect(genShareToken()).not.toBe(tokens[0]);
  });

  it("an edit of a campaign deleted meanwhile fails and does not bring it back", async () => {
    const { _id } = await makeCampaign();
    const doc = await stale(_id);
    expect(await deleteCampaign(_id)).toBe(true);
    await expect(upsertMarket(doc, { name: "x" })).rejects.toThrow("no longer exists");
    expect(await count(campaigns)).toBe(0);
  });

  it("a refused edit changes nothing, and the next one works", async () => {
    const { _id } = await makeCampaign();
    await expect(editCampaign(await stale(_id), (d) => { d.title = "New"; d.tabs[0].groups[0].rows[0].name = ""; })).rejects.toThrow("Validation failed");
    expect((await stale(_id)).title).toBe("C");
    await editCampaign(await stale(_id), (d) => void (d.title = "New"));
    expect((await stale(_id)).title).toBe("New");
  });
});

describe("one preorder, several writers", () => {
  const lines = [{ rowId: "s1", code: "SKU-s1", qty: 2 }, { rowId: "s2", code: "SKU-s2", qty: 3 }];
  const makeSub = async (over: object = {}) =>
    create(submissions, { campaignId: (await makeCampaign())._id, partnerMkId: "p1", partnerName: "P", status: "submitted", lines, ...over });
  const created = { mkOrder: { state: "created", attempts: 1, buyerOrder: "k" }, mkSalesOrder: { mkId: "mk-1", countCode: "PP-1" } };

  it("line edits of two admins and a status change all stay", async () => {
    const s = await makeSub();
    await Promise.all([
      patchSubmission(s._id, { lines: [{ rowId: "s1", confirmedQty: 1 }] }, ADMIN),
      patchSubmission(s._id, { lines: [{ rowId: "s2", lineStatus: "backorder" }] }, ADMIN),
      patchSubmission(s._id, { status: "confirmed" }, ADMIN),
    ]);
    const after = await get(submissions, s._id);
    expect(after.status).toBe("confirmed");
    expect(after.lines.map((l) => [l.confirmedQty, l.lineStatus])).toEqual([[1, "pending"], [null, "backorder"]]);
  });

  it("dismissing an unlock request does not touch the order being registered meanwhile", async () => {
    const s = await makeSub({ mkOrder: { state: "failed", attempts: 1 }, unlockRequestNote: "x", unlockRequestedAt: new Date() });
    const mk = new MkFake();
    await Promise.all([registerSalesOrder(s._id, ADMIN, { port: mk }), patchSubmission(s._id, { dismissUnlockRequest: true }, ADMIN)]);
    const after = await get(submissions, s._id);
    expect(after.unlockRequestedAt).toBeNull();
    expect(after.mkOrder).toMatchObject({ state: "failed", attempts: 2, lastError: expect.stringContaining("snapshot"), lockedAt: null });
  });

  it("only one of many retries gets to register", async () => {
    const s = await makeSub({ mkOrder: { state: "failed", attempts: 3 } });
    const mk = new MkFake();
    const states = (await Promise.all(Array.from({ length: 8 }, () => registerSalesOrder(s._id, ADMIN, { port: mk })))).map((r) => r.state);
    const { mkOrder } = await get(submissions, s._id);
    // Each attempt that ran was counted; the others were told one is running.
    expect(mkOrder!.attempts).toBe(3 + states.filter((x) => x === "failed").length);
    expect(states.filter((x) => x !== "failed").every((x) => x === "pending")).toBe(true);
  });

  it("remembering what the live order looked like never overwrites a newer state", async () => {
    const s = await makeSub(created);
    const doc = (await findSubmission(s._id))!;
    const order = { mkId: "mk-1", kind: "order", lines: [], sumAll: "10" };
    const port = Object.assign(new MkFake(), { get: async () => order as never });
    // The order is detached while a page that read it earlier is still loading.
    await patchSubmission(s._id, { status: "draft", detachOrder: { deleteInMk: false } }, ADMIN);
    await readSubmissionOrder(doc, { port, fresh: true });
    await new Promise((r) => setTimeout(r, 100));
    const after = await get(submissions, s._id);
    expect([after.mkOrder, after.mkSalesOrder, after.mkSalesOrderHistory.length]).toEqual([null, null, 1]);
  });

  it("an order registered for a preorder that was unlocked meanwhile is not attached to the draft", async () => {
    const s = await makeSub({ mkOrder: { state: "pending", attempts: 1, lockedAt: new Date(Date.now() - 10 * 60_000) } });
    const port = new MkFake();
    // Metakocka answers the abandoned attempt's lookup only after the admin unlocked, when
    // it did not have the order yet.
    port.getByBuyerOrder = async () => {
      expect(await unlockUnregistered(await get(submissions, s._id), ADMIN, { port: new MkFake() })).toEqual({ ok: true });
      return { status: "ok", order: { mkId: "mk-9", countCode: "PP-9" } as never };
    };
    await expect(registerSalesOrder(s._id, ADMIN, { port, lockHeld: true })).rejects.toThrow("was unlocked");
    const after = await get(submissions, s._id);
    expect([after.status, after.mkSalesOrder, after.mkOrder]).toEqual(["draft", null, null]);
  });

  it("'draft' sent for a draft does not reopen a preorder submitted at that moment", async () => {
    const s = await makeSub({ status: "draft" });
    // Submitted between the admin's read and write: the edit locks the row and sees it.
    const sql = getSql();
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const submitting = sql.begin(async (tx) => {
      await tx`UPDATE preorder_submissions SET status = 'submitted' WHERE id = ${s._id}`;
      await held;
    });
    const patching = patchSubmission(s._id, { status: "draft" }, ADMIN);
    await new Promise((r) => setTimeout(r, 200));
    release();
    await Promise.all([submitting, patching]);
    expect((await get(submissions, s._id)).status).toBe("submitted");
  });

  it("publishing and hiding write only their own fields", async () => {
    const s = await makeSub(created);
    const doc = (await findSubmission(s._id))!;
    await updateSubmission(s._id, { unlockRequestNote: "later", unlockRequestedAt: new Date() });
    expect(await publishResult(doc, false, ADMIN)).toEqual({ ok: true });
    expect(await get(submissions, s._id)).toMatchObject({ unlockRequestNote: "later", mkOrder: { state: "created" }, resultPublishedToCustomer: false });
  });
});

describe("other shared records", () => {
  it("clients added to one portal agent at the same time are all kept", async () => {
    for (let i = 0; i < 8; i++) await create(mkCustomers, { partnerMkId: `c${i}`, name: `C${i}`, mkSyncedAt: new Date(), lastSeenInMk: new Date() });
    await saveAgent({ partnerMkId: "a1", partnerName: "A", clients: [], actor: null });
    await Promise.all(Array.from({ length: 8 }, (_, i) => updateAgentClients("a1", { add: [`c${i}`] }, "x")));
    expect((await getAgent("a1"))!.clients).toHaveLength(8);
  });

  it("the same invite opened many times is one grant", async () => {
    const id = newId();
    await Promise.all(Array.from({ length: 10 }, () => grantAccess(id, { mkId: "p1", name: "P" })));
    expect(await count(accessGrants)).toBe(1);
  });

  it("notes added to one saved build at the same time are all kept", async () => {
    const actor = { id: "u", name: "U", email: "u@example.com" };
    const p = await create(builderPresets, { userId: "u", builder: "layout", name: "n", config: { b: 1, a: 2 } });
    const docs = await Promise.all(Array.from({ length: 10 }, () => get(builderPresets, p._id)));
    await Promise.all(docs.map((d, i) => builderPresets.edit(d, (x) => void x.notes.push({ _id: newId(), author: actor, text: `t${i}`, createdAt: new Date() }))));
    const after = await get(builderPresets, p._id);
    expect(after.notes).toHaveLength(10);
    expect(JSON.stringify(after.config)).toBe('{"b":1,"a":2}');
  });
});

describe("text Postgres cannot store as it is", () => {
  it("NUL characters and broken surrogates are dropped, in columns, json and searches", async () => {
    const c = await create(campaigns, { title: "A\u0000B", tabs: [{ id: "t", name: "x\u0000y\ud800" }] });
    expect(c.title).toBe("AB");
    expect(c.tabs[0].name).toBe("xy\ufffd");
    expect(await getMkCustomer("a\u0000")).toBeNull();
    expect(await findSubmission("\u0000")).toBeNull();
  });

  it("text that looks like SQL is only text", async () => {
    const title = `'; DROP TABLE preorder_campaigns; -- $1 \\ "`;
    const c = await create(campaigns, { title, markets: [{ id: "m", name: title }] });
    await patchRow(campaigns, c._id, () => ({ season: title }));
    expect(await get(campaigns, { season: title })).toMatchObject({ title, markets: [{ name: title }] });
  });
});

describe("migrations", () => {
  it("several processes booting together leave one schema, and a later boot changes nothing", async () => {
    const url = await createDatabase();
    const applied = await Promise.all(Array.from({ length: 5 }, () => migrate(url)));
    expect(applied.filter((n) => n > 0)).toHaveLength(1);
    expect(await migrate(url)).toBe(0);
    const sql = connect(url, { max: 1 });
    const tables = await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`;
    // Not the chat app's tables: those are t4a-chat's.
    expect(tables.map((t) => t.tablename)).toEqual([
      "builder_presets", "data_move", "mk_customer_sync_state", "mk_customers", "portal_agents", "preorder_access", "preorder_campaigns", "preorder_submissions", "schema_migrations", "vat_settings",
    ]);
    await sql.end();
    await dropDatabase(url);
  });
});
