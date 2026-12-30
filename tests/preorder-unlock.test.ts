// Unlocking a preorder whose Metakocka order was not registered: the order is looked up
// first, so the customer's next submit can never add a second one next to it. And while
// Metakocka may still be storing an order, nothing is created or unlocked.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const h = vi.hoisted(() => ({ fake: null as any }));
vi.mock("@/lib/metakocka", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/metakocka")>()),
  createSalesOrder: (i: never) => h.fake.create(i),
  getSalesOrderByBuyerOrder: (b: string) => h.fake.getByBuyerOrder(b),
  deleteSalesOrder: (id: string) => h.fake.delete(id),
  getPartnerById: (id: string) => h.fake.partner(id),
}));

import { startDb, stopDb, clearDb, create, get, patchRow } from "./helpers/db";
import { MkFake } from "./helpers/mk-fake";
import { baseCampaign, vatConfig } from "./helpers/fixtures";
import { patchSubmission, registerSubmissionOrder, type SubmissionPatch } from "@/lib/preorder-admin";
import { saveOrSubmitPreorder } from "@/lib/preorder-submit";
import { campaigns, type IPreorderCampaign } from "@/models/preorder-campaign";
import { submissions, type IPreorderSubmission } from "@/models/preorder-submission";
import { detachSalesOrder } from "@/lib/preorder-mk";
import { toPortalSubmissionView, toSubmissionSummary, toSubmissionView } from "@/lib/preorder";
import { buyerOrderKey, mkOrderReads } from "@/types/preorder";

const admin = { source: "admin" as const, email: "admin@example.com" };
let mk: MkFake;
let campaign: IPreorderCampaign;

beforeAll(startDb);
afterAll(stopDb);
beforeEach(async () => {
  await clearDb();
  mk = h.fake = new MkFake();
  const c = baseCampaign();
  campaign = await create(campaigns, { title: c.title, season: c.season, currency: c.currency, status: "open", tabs: c.tabs, markets: [], customerRules: [], priceBooks: [], vatOverrides: [] });
});

const submit = (now?: Date) =>
  saveOrSubmitPreorder({
    campaignDoc: campaign, partner: { mkId: "p1", name: "Shop", email: "shop@example.com", mk: mk.partnerById },
    quantities: { s1: 2 }, terms: {}, action: "submit", actor: { source: "customer" }, port: mk, vat: vatConfig, now,
  });
const saved = () => get(submissions, { partnerMkId: "p1" });

/** Metakocka stores the order, but neither its answer nor the lookup after it arrives. */
async function submittedWithLostAnswer() {
  const create = mk.create;
  mk.create = async (input) => {
    mk.mode = "commit-then-throw";
    const r = await create(input);
    mk.mode = "lookup-error";
    return r;
  };
  expect((await submit()).ok).toBe(true);
  mk.create = create;
  mk.mode = "ok";
  const doc = await saved();
  expect(doc).toMatchObject({ status: "submitted", mkOrder: { state: "pending", lastError: expect.stringContaining("did not answer") }, mkSalesOrder: null });
  expect(mk.orders.size).toBe(1);
  return doc;
}
const unlock = (id: string, body: SubmissionPatch = {}) => patchSubmission(id, { status: "draft", ...body }, admin);
const pendingSince = (id: string, minutes: number) =>
  patchRow(submissions, id, (d) => ({ mkOrder: { ...d.mkOrder!, state: "pending" as const, lockedAt: new Date(Date.now() - minutes * 60_000) } }));
const retry = (id: string) => registerSubmissionOrder(id, {}, admin);

describe("Metakocka has the order, the preorder does not say so", () => {
  it.each([
    ["it reads as failed", "failed", {}],
    ["it is pending for more than 3 minutes", "pending", {}],
    ["the caller would detach whatever is linked", "pending", { detachOrder: { deleteInMk: true } }],
  ])("%s: it is linked, and unlocked only when asked again", async (_, state, body) => {
    const { _id } = await submittedWithLostAnswer();
    await pendingSince(_id, 4);
    if (state === "failed") await patchRow(submissions, _id, (d) => ({ mkOrder: { ...d.mkOrder!, state: "failed" as const, lockedAt: null } }));
    expect(await unlock(_id, body)).toMatchObject({ ok: false, status: 409, body: { error: "order-attached", countCode: "PP-mk1", message: expect.stringContaining("PP-mk1") } });
    expect(await saved()).toMatchObject({ status: "submitted", mkOrder: { state: "created" }, mkSalesOrder: { mkId: "mk1" } });
    expect(mk.orders.size).toBe(1);

    expect((await unlock(_id, { detachOrder: { deleteInMk: false } })).ok).toBe(true);
    expect(await saved()).toMatchObject({ status: "draft", mkOrder: null, mkSalesOrder: null, mkSalesOrderHistory: [{ mkId: "mk1" }] });
    expect((await submit()).ok).toBe(true);
    expect(mk.creates.map((c) => c.buyerOrder)).toEqual([buyerOrderKey(_id, 1), buyerOrderKey(_id, 2)]);
  });

  it("without an answer from Metakocka it stays locked", async () => {
    const { _id } = await submittedWithLostAnswer();
    await pendingSince(_id, 4);
    mk.mode = "down";
    expect(await unlock(_id)).toMatchObject({ ok: false, status: 502, body: { error: "lookup-failed", message: expect.stringContaining("did not answer") } });
    expect(await saved()).toMatchObject({ status: "submitted", mkOrder: { state: "failed" }, mkSalesOrder: null });
  });

  it("while the registration runs it is refused without a lookup", async () => {
    const { _id } = await submittedWithLostAnswer();
    await pendingSince(_id, 1);
    expect(await unlock(_id)).toMatchObject({ ok: false, status: 409, body: { error: "registering", message: expect.stringContaining("try again in 2 minutes") } });
    expect((await saved()).mkOrder?.state).toBe("pending");
  });
});

describe("Metakocka does not answer the create", () => {
  /** Stores nothing it is asked to; returns what stores the order later. */
  async function submittedWithoutAnswer(status = 502) {
    const create = mk.create;
    let input: Parameters<typeof create>[0];
    mk.create = async (i) => {
      input = i;
      return { ok: false, status, error: "metakocka unreachable: This operation was aborted" };
    };
    expect((await submit()).ok).toBe(true);
    mk.create = create;
    return { ...(await saved()), storeLate: () => create(input) };
  }

  it.each([[502], [504], [200], [408]])("status %i: nobody creates or unlocks for 3 minutes, and an order stored meanwhile is linked", async (status) => {
    const { _id, storeLate } = await submittedWithoutAnswer(status);
    expect(toPortalSubmissionView(await saved()).registration).toEqual({ state: "pending", canRetry: false });
    expect(await retry(_id)).toMatchObject({ kind: "ran", status: 409, result: { state: "pending" } });
    expect(await registerSubmissionOrder(_id, { reprice: true }, admin)).toMatchObject({ status: 409, result: { state: "pending" } });
    expect(await unlock(_id)).toMatchObject({ ok: false, status: 409, body: { error: "registering", message: expect.stringContaining("3 minutes") } });
    expect(mk.creates).toHaveLength(0);

    await storeLate();
    await pendingSince(_id, 4);
    // Nobody is left waiting: the customer and the admin can both go on now.
    expect(toPortalSubmissionView(await saved())).toMatchObject({ registration: { state: "failed", canRetry: true }, stage: "registration-failed" });
    expect(await retry(_id)).toMatchObject({ status: 200, result: { state: "created", adopted: true, mkId: "mk1" } });
    expect(mk.creates).toHaveLength(1);
    expect(await saved()).toMatchObject({ mkOrder: { state: "created", lastError: null }, mkSalesOrder: { mkId: "mk1" } });
  });

  it("an order that never came is created by the retry, or the preorder is unlocked", async () => {
    const { _id } = await submittedWithoutAnswer();
    await pendingSince(_id, 4);
    expect(await retry(_id)).toMatchObject({ status: 200, result: { state: "created" } });
    expect(mk.orders.size).toBe(1);

    await clearDb();
    campaign = await create(campaigns, { ...campaign, _id: undefined } as never);
    mk = h.fake = new MkFake();
    const other = await submittedWithoutAnswer();
    await pendingSince(other._id, 4);
    expect((await unlock(other._id)).ok).toBe(true);
    expect(await saved()).toMatchObject({ status: "draft", mkOrder: null });
  });

  it("the 3 minutes count from the missing answer, not from the start of the attempt", async () => {
    const { _id } = await submittedWithoutAnswer();
    await pendingSince(_id, 4);
    mk.create = async () => {
      await pendingSince(_id, 2); // two minutes into the retry
      return { ok: false, status: 502, error: "aborted" };
    };
    expect((await retry(_id)).kind).toBe("ran");
    expect(Date.now() - (await saved()).mkOrder!.lockedAt!.getTime()).toBeLessThan(10_000);
  });
});

describe("two admins at the same preorder", () => {
  const detach = (doc: IPreorderSubmission) => detachSalesOrder(doc, { deleteInMk: false, actor: admin, port: mk });

  it("both unlock it: one does, the other is told", async () => {
    await submit();
    const doc = await saved();
    const r = await Promise.all([detach(doc), detach(doc)]);
    expect(r.map((x) => x.ok).sort()).toEqual([false, true]);
    expect(r.find((x) => !x.ok)).toMatchObject({ status: 409, error: "changed", message: expect.stringContaining("someone else") });
    expect((await saved()).mkSalesOrderHistory).toHaveLength(1);
  });

  it("the second one is late: the order of the new submit stays linked", async () => {
    await submit();
    const seen = await saved();
    expect((await detach(seen)).ok).toBe(true);
    await submit();
    expect(await detach(seen)).toMatchObject({ ok: false, status: 409, error: "changed" });
    expect(await saved()).toMatchObject({ status: "submitted", mkSalesOrder: { mkId: "mk2" }, mkOrder: { state: "created" }, mkSalesOrderHistory: [{ mkId: "mk1" }] });
  });

  it("a preorder without any registration is not unlocked while it is being registered", async () => {
    mk.mode = "fail";
    await submit();
    mk.mode = "ok";
    const { _id } = await saved();
    await patchRow(submissions, _id, () => ({ mkOrder: null }));
    let done: unknown;
    const create = mk.create;
    mk.create = async (i) => {
      done = await patchSubmission(_id, { status: "draft" }, admin);
      return create(i);
    };
    await retry(_id);
    expect(done).toMatchObject({ ok: false, status: 409 });
    expect(await saved()).toMatchObject({ status: "submitted", mkSalesOrder: { mkId: "mk1" } });
  });
});

describe("Metakocka does not have the order", () => {
  it.each([["submitted"], ["confirmed"]] as const)("a failed one that is %s is unlocked, and its unlock request is answered", async (status) => {
    mk.mode = "fail";
    await submit();
    mk.mode = "ok";
    const { _id } = await saved();
    await patchRow(submissions, _id, () => ({ status, unlockRequestNote: "typo", unlockRequestedAt: new Date() }));
    expect(await unlock(_id)).toMatchObject({ ok: true, doc: { status: "draft" } });
    expect(await saved()).toMatchObject({ status: "draft", mkOrder: null, mkSalesOrder: null, unlockRequestNote: null, unlockRequestedAt: null });
    expect((await submit()).ok).toBe(true);
    expect(mk.orders.size).toBe(1);
  });

  it("an unlock and a retry at the same time: one of them wins", async () => {
    for (let i = 0; i < 10; i++) {
      await clearDb();
      campaign = await create(campaigns, { ...campaign, _id: undefined } as never);
      mk = h.fake = new MkFake();
      mk.mode = "fail";
      await submit();
      mk.mode = "ok";
      const { _id } = await saved();
      await Promise.all([unlock(_id), registerSubmissionOrder(_id, {}, admin)]);
      const doc = await saved();
      if (doc.status === "draft") expect([mk.orders.size, doc.mkOrder]).toEqual([0, null]);
      else expect([mk.orders.size, doc.mkSalesOrder?.mkId]).toEqual([1, "mk1"]);
    }
  });
});

describe("everything before the create takes long", () => {
  /** By the time Metakocka says that it has no order, the attempt is this old. */
  const slowSubmit = (seconds: number) => submit(new Date(Date.now() - seconds * 1000));

  it("the order is not sent any more, and can be registered again at once", async () => {
    expect(await slowSubmit(110)).toMatchObject({ ok: true, register: { state: "failed" }, doc: { status: "submitted" } });
    expect([mk.creates.length, mk.orders.size]).toEqual([0, 0]);
    const doc = await saved();
    expect(doc.mkOrder).toMatchObject({ state: "failed", lastError: expect.stringContaining("no order was sent") });
    expect(await retry(doc._id)).toMatchObject({ status: 200, result: { state: "created" } });
    expect(mk.creates).toHaveLength(1);
  });

  it("when someone else may have taken over, nothing is sent and nothing is written", async () => {
    expect(await slowSubmit(200)).toMatchObject({ ok: true, register: { state: "pending" } });
    expect(mk.creates).toHaveLength(0);
    expect((await saved()).mkOrder).toMatchObject({ state: "pending", lastError: null });
  });

  it("within the time it is sent", async () => {
    expect(await slowSubmit(80)).toMatchObject({ ok: true, register: { state: "created" } });
  });
});

it("the admin sees one state: a registration without an answer reads as failed everywhere", async () => {
  await submit();
  const { _id } = await saved();
  for (const [minutes, state, stage] of [[1, "pending", "registering"], [4, "failed", "registration-failed"]] as const) {
    await patchRow(submissions, _id, () => ({ mkSalesOrder: null }));
    await pendingSince(_id, minutes);
    const doc = await saved();
    expect(mkOrderReads(toSubmissionView(doc))).toBe(state);
    expect(toSubmissionSummary(doc)).toMatchObject({ mkState: state, stage });
  }
});
