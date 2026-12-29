// Unlocking a preorder whose Metakocka order was not registered: the order is looked up
// first, so the customer's next submit can never add a second one next to it.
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
import { submissions } from "@/models/preorder-submission";
import { buyerOrderKey } from "@/types/preorder";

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

const submit = () =>
  saveOrSubmitPreorder({
    campaignDoc: campaign, partner: { mkId: "p1", name: "Shop", email: "shop@example.com", mk: mk.partnerById },
    quantities: { s1: 2 }, terms: {}, action: "submit", actor: { source: "customer" }, port: mk, vat: vatConfig,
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
  expect(doc).toMatchObject({ status: "submitted", mkOrder: { state: "failed" }, mkSalesOrder: null });
  expect(mk.orders.size).toBe(1);
  return doc;
}
const unlock = (id: string, body: SubmissionPatch = {}) => patchSubmission(id, { status: "draft", ...body }, admin);
const abandoned = (id: string, minutes: number) =>
  patchRow(submissions, id, (d) => ({ mkOrder: { ...d.mkOrder!, state: "pending" as const, lockedAt: new Date(Date.now() - minutes * 60_000) } }));

describe("Metakocka has the order, the preorder does not say so", () => {
  it.each([
    ["the registration failed", undefined, {}],
    ["the registration was abandoned", 4, {}],
    ["the caller would detach whatever is linked", undefined, { detachOrder: { deleteInMk: true } }],
  ])("%s: it is linked, and unlocked only when asked again", async (_, minutes, body) => {
    const { _id } = await submittedWithLostAnswer();
    if (minutes) await abandoned(_id, minutes);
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
    mk.mode = "down";
    expect(await unlock(_id)).toMatchObject({ ok: false, status: 502, body: { error: "lookup-failed", message: expect.stringContaining("did not answer") } });
    expect(await saved()).toMatchObject({ status: "submitted", mkOrder: { state: "failed" }, mkSalesOrder: null });
  });

  it("while the registration runs it is refused without a lookup", async () => {
    const { _id } = await submittedWithLostAnswer();
    await abandoned(_id, 1);
    expect(await unlock(_id)).toMatchObject({ ok: false, status: 409, body: { error: "registering" } });
    expect((await saved()).mkOrder?.state).toBe("pending");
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
