// The answer to a submit got lost and the customer sends it again from the same form: it is
// the same preorder and the same Metakocka order, also when a campaign allows several.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ partner: null as unknown }));
vi.mock("@/lib/portal", () => ({ resolvePortalAccount: async () => ({ partner: h.partner, account: { own: true }, access: {} }) }));

import { startDb, stopDb, clearDb, count, create, find, patchRow } from "./helpers/db";
import { MkFake } from "./helpers/mk-fake";
import { baseCampaign, vatConfig } from "./helpers/fixtures";
import { saveOrSubmitPreorder } from "@/lib/preorder-submit";
import { campaigns, type IPreorderCampaign } from "@/models/preorder-campaign";
import { submissions } from "@/models/preorder-submission";
import * as campaignRoute from "@/app/api/portal/preorder/campaigns/[id]/route";

const A = "a".repeat(32);
const B = "b".repeat(32);
let mk: MkFake;
let campaign: IPreorderCampaign;

beforeAll(startDb);
afterAll(stopDb);
beforeEach(async () => {
  await clearDb();
  mk = new MkFake();
  h.partner = mk.partnerById;
  const c = baseCampaign();
  campaign = await create(campaigns, { title: c.title, currency: c.currency, status: "open", tabs: c.tabs, allowMultiplePreorders: true });
});

const send = (formKey: string | null, quantities: Record<string, number>, o: { action?: "save" | "submit"; submissionId?: string; comment?: string; mkId?: string } = {}) =>
  saveOrSubmitPreorder({
    campaignDoc: campaign, partner: { mkId: o.mkId ?? "p1", name: "Shop", mk: mk.partnerById }, quantities, terms: { comment: o.comment, deliveryDate: "2027-02-01" },
    action: o.action ?? "submit", actor: { source: "customer" }, submissionId: o.submissionId, formKey, port: mk, vat: vatConfig,
  });
const rows = () => find(submissions);

describe("a submit that is sent again", () => {
  it.each([["as a new preorder", false], ["from its saved draft", true]])("%s: one preorder, one order, the same answer", async (_, draft) => {
    if (draft) await send(A, { s1: 1 }, { action: "save" });
    const first = await send(A, { s1: 2, m1: 1 }, { comment: "soon" });
    const again = await send(A, { m1: 1, s1: 2 }, { comment: "soon" });
    if (!first.ok || !again.ok) throw new Error("refused");
    expect(again.doc._id).toBe(first.doc._id);
    expect(again.doc).toMatchObject({ status: "submitted", submitRevision: 1, mkSalesOrder: { mkId: "mk1" } });
    // …and when the page knows the id.
    expect(await send(A, { s1: 2, m1: 1 }, { comment: "soon", submissionId: first.doc._id })).toMatchObject({ ok: true });
    expect([await count(submissions), mk.creates.length]).toEqual([1, 1]);
  });

  it("while the first one is still running, several times at once", async () => {
    const all = await Promise.all(Array.from({ length: 6 }, () => send(A, { s1: 2 })));
    expect(all.map((r) => r.ok)).toEqual(Array(6).fill(true));
    expect([await count(submissions), mk.creates.length]).toEqual([1, 1]);
  });

  it("with other content it is refused and shows what was submitted", async () => {
    await send(A, { s1: 2 });
    for (const r of [await send(A, { s1: 3 }), await send(A, { s1: 2 }, { comment: "new" }), await send(A, { s1: 3 }, { action: "save" })]) {
      expect(r).toMatchObject({ ok: false, status: 409, error: "locked", doc: { lines: [{ qty: 2 }] } });
    }
    expect(await count(submissions)).toBe(1);
  });

  it("another form starts the next preorder, also with the same content", async () => {
    await send(A, { s1: 2 });
    expect(await send(B, { s1: 2 })).toMatchObject({ ok: true, doc: { seq: 2 } });
    expect(await send(A, { s1: 2 })).toMatchObject({ ok: true, doc: { seq: 1 } });
    expect(await send(B, { s1: 2 })).toMatchObject({ ok: true, doc: { seq: 2 } });
    expect([await count(submissions), mk.creates.length]).toEqual([2, 2]);
  });

  it("a key means nothing to another customer", async () => {
    await send(A, { s1: 2 });
    expect(await send(A, { s1: 2 }, { mkId: "p2" })).toMatchObject({ ok: true, doc: { seq: 1, partnerMkId: "p2" } });
    expect(await count(submissions)).toBe(2);
  });

  it("the form's own preorder wins over an open draft, and the draft is left alone", async () => {
    await send(A, { s1: 2 });
    await send(B, { s1: 7 }, { action: "save" });
    expect(await send(A, { s1: 2 })).toMatchObject({ ok: true, doc: { seq: 1 } });
    // Even when the page names the draft: the key belongs to preorder 1.
    const draft = (await rows()).find((r) => r.status === "draft")!;
    expect(await send(A, { s1: 2 }, { submissionId: draft._id })).toMatchObject({ ok: true, doc: { seq: 1 } });
    expect((await rows()).map((r) => [r.seq, r.status, r.lines[0].qty])).toEqual([[1, "submitted", 2], [2, "draft", 7]]);
    expect(mk.creates).toHaveLength(1);
  });

  it("after an unlock the same form submits the same preorder once more", async () => {
    await send(A, { s1: 2 });
    const [{ _id }] = await rows();
    await patchRow(submissions, _id, () => ({ status: "draft" as const, mkOrder: null, mkSalesOrder: null }));
    expect(await send(A, { s1: 5 })).toMatchObject({ ok: true, doc: { _id, submitRevision: 2, lines: [{ qty: 5 }] } });
  });

  it("a page from before the key works as it did", async () => {
    await send(null, { s1: 2 });
    expect(await send(null, { s1: 2 })).toMatchObject({ ok: true, doc: { seq: 2 } });
  });
});

describe("the page is opened again", () => {
  const open = async (qs: string) =>
    (await (await campaignRoute.GET(new Request(`http://portal.test/x${qs}`), { params: Promise.resolve({ id: campaign._id }) })).json()) as {
      ofForm: boolean;
      submission: { id: string; status: string; seq: number };
    };

  it("the preorder its form wrote comes first, a draft or not; an unknown form changes nothing", async () => {
    await send(A, { s1: 2 });
    expect(await open(`?new=1&form=${A}`)).toMatchObject({ ofForm: true, submission: { status: "submitted", seq: 1 } });
    expect(await open("?new=1")).toMatchObject({ ofForm: false, submission: { id: "", status: "draft", seq: 2 } });
    expect(await open(`?new=1&form=${B}`)).toMatchObject({ ofForm: false, submission: { id: "" } });
    await send(B, { s1: 1 }, { action: "save" });
    expect(await open(`?form=${A}`)).toMatchObject({ ofForm: true, submission: { seq: 1 } });
    expect(await open(`?form=${B}`)).toMatchObject({ ofForm: true, submission: { status: "draft", seq: 2 } });
    expect(JSON.stringify(await open(`?form=${B}`))).not.toContain(B);
  });
});
