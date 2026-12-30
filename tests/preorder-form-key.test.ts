// The answer to a submit got lost and the customer sends it again from the same form: it is
// the same preorder and the same Metakocka order, also when a campaign allows several.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ partner: null as unknown }));
vi.mock("@/lib/portal", () => ({ resolvePortalAccount: async () => ({ partner: h.partner, account: { own: true }, access: {} }) }));

import { startDb, stopDb, clearDb, count, create, find, patchRow } from "./helpers/db";
import { MkFake } from "./helpers/mk-fake";
import { baseCampaign, vatConfig } from "./helpers/fixtures";
import { getSql } from "@/lib/db";
import { saveOrSubmitPreorder, type KnownState } from "@/lib/preorder-submit";
import { campaigns, type IPreorderCampaign } from "@/models/preorder-campaign";
import { submissions, type IPreorderSubmission } from "@/models/preorder-submission";
import * as campaignRoute from "@/app/api/portal/preorder/campaigns/[id]/route";
import * as submissionsRoute from "@/app/api/portal/preorder/submissions/route";
import type { PortalSubmission } from "@/types/preorder";
import { knownState, settleEntries, type Known } from "@/app/portal/preorders/[campaignId]/unsaved";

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

type SendOptions = { action?: "save" | "submit"; submissionId?: string; comment?: string; mkId?: string; known?: KnownState | null };
const send = (formKey: string | null, quantities: Record<string, number>, o: SendOptions = {}) =>
  saveOrSubmitPreorder({
    campaignDoc: campaign, partner: { mkId: o.mkId ?? "p1", name: "Shop", mk: mk.partnerById }, quantities, terms: { comment: o.comment, deliveryDate: "2027-02-01" },
    action: o.action ?? "submit", actor: { source: "customer" }, submissionId: o.submissionId, formKey, known: o.known, port: mk, vat: vatConfig,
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
    // Asked for by its id, it still says whose it is.
    const id = (await rows()).find((r) => r.status === "draft")!._id;
    expect(await open(`?submission=${id}&form=${B}`)).toMatchObject({ ofForm: true, submission: { id } });
    expect(await open(`?submission=${id}&form=${A}`)).toMatchObject({ ofForm: false, submission: { id } });
  });
});

describe("a page that knows an older state of the preorder", () => {
  const known = (d: IPreorderSubmission): KnownState => ({ updatedAt: d.updatedAt, submittedAt: d.submittedAt ?? null });
  const later = () => new Promise((r) => setTimeout(r, 5));
  const only = async () => (await rows())[0];
  const unlocked = (id: string) => patchRow(submissions, id, () => ({ status: "draft" as const, mkOrder: null, mkSalesOrder: null }));

  it.each(["save", "submit"] as const)("%s: a draft that another page saved since is not overwritten", async (action) => {
    await send(A, { s1: 1 }, { action: "save", known: null });
    const seen = known(await only());
    await later();
    await send(B, { s1: 9 }, { action: "save", known: seen });
    const submissionId = (await only())._id;
    for (const o of [{ known: seen, submissionId }, { known: seen }, { known: null }]) {
      expect(await send(A, { s1: 2 }, { action, ...o })).toMatchObject({ ok: false, status: 409, error: "outdated", doc: { status: "draft", lines: [{ qty: 9 }] } });
    }
    expect([(await only()).lines[0].qty, mk.creates.length]).toEqual([9, 0]);
    // The customer chose this page's entries after seeing the others.
    expect(await send(A, { s1: 2 }, { action, submissionId, known: known(await only()) })).toMatchObject({ ok: true, doc: { lines: [{ qty: 2 }] } });
  });

  it("the page's own save whose answer was lost does not stand in its way", async () => {
    await send(A, { s1: 1 }, { action: "save", known: null });
    await later();
    expect(await send(A, { s1: 2 }, { action: "save", known: null })).toMatchObject({ ok: true });
    expect(await send(A, { s1: 3 }, { known: null })).toMatchObject({ ok: true, doc: { status: "submitted", lines: [{ qty: 3 }] } });
  });

  it.each([["the customer saved something else", true], ["nobody changed it", false]])("a submit from before an unlock is not done again: %s", async (_, changed) => {
    await send(A, { s1: 2 }, { action: "save", known: null });
    const seen = known(await only());
    const submissionId = (await only())._id;
    await send(A, { s1: 2 }, { submissionId, known: seen }); // its answer was lost
    await unlocked(submissionId);
    if (changed) await send(B, { s1: 9 }, { action: "save", submissionId, known: known(await only()) });
    expect(await send(A, { s1: 2 }, { submissionId, known: seen })).toMatchObject({ ok: false, error: "outdated", doc: { status: "draft" } });
    expect([await only(), mk.creates.length]).toMatchObject([{ submitRevision: 1, lines: [{ qty: changed ? 9 : 2 }] }, 1]);
  });

  it.each(["save", "submit"] as const)("%s: times set by hand in SQL, with microseconds, do not block it", async (action) => {
    await send(A, { s1: 1 }, { action: "save", known: null });
    const { _id } = await only();
    await getSql()`UPDATE preorder_submissions SET updated_at = '2026-11-02 10:00:00.123456Z', submitted_at = '2026-11-01 10:00:00.654321Z' WHERE id = ${_id}`;
    expect(await send(B, { s1: 2 }, { action, submissionId: _id, known: known(await only()) })).toMatchObject({ ok: true, doc: { lines: [{ qty: 2 }] } });
  });

  it("two new forms at once: one draft, the other page is told", async () => {
    const both = await Promise.all([send(A, { s1: 2 }, { action: "save", known: null }), send(B, { s1: 9 }, { action: "save", known: null })]);
    expect(both.map((r) => (r.ok ? "ok" : r.error)).sort()).toEqual(["ok", "outdated"]);
    expect(await count(submissions)).toBe(1);
  });

  it("the route takes the state from the page and answers with the preorder as it is now", async () => {
    await send(A, { s1: 1 }, { action: "save" }); // someone without a preorder needs an invitation
    const known0 = known(await only());
    const post = async (body: object) => {
      const r = await submissionsRoute.POST(new Request("http://portal.test/x", { method: "POST", body: JSON.stringify({ campaignId: campaign._id, action: "save", terms: {}, ...body }) }));
      return { status: r.status, ...((await r.json()) as { error?: string; ofForm?: boolean; submission: PortalSubmission }) };
    };
    const first = await post({ formKey: A, known: known0, quantities: { s1: 1 } });
    const seen = knownState(first.submission);
    await later();
    const second = await post({ formKey: B, known: seen, submissionId: first.submission.id, quantities: { s1: 9 } });
    expect(second.status).toBe(200);
    expect(await post({ formKey: A, known: seen, submissionId: first.submission.id, quantities: { s1: 2 } })).toMatchObject({ status: 409, error: "outdated", ofForm: false, submission: { lines: [{ qty: 9 }] } });
    expect(await post({ formKey: A, known: "x", submissionId: first.submission.id, quantities: { s1: 2 } })).toMatchObject({ status: 409 });
    expect(await post({ formKey: A, known: knownState(second.submission), quantities: { s1: 2 } })).toMatchObject({ status: 200 });
  });
});

describe("what becomes of the entries a page still has", () => {
  const T1 = "2026-11-01T10:00:00.000Z";
  const T2 = "2026-11-02T10:00:00.000Z";
  const server = (o: Partial<PortalSubmission>) => ({ id: "x", status: "draft", lines: [{ rowId: "s1", code: "S1", qty: 9 }], terms: {}, updatedAt: T2, submittedAt: null, ...o }) as PortalSubmission;
  const mine = (known: Known | undefined, submitting = false, qty = 2) => ({ known, submitting, quantities: { s1: qty }, terms: {} });
  const seen: Known = { updatedAt: T1, submittedAt: null };

  it.each([
    ["nothing changed since", mine({ ...seen, updatedAt: T2 }), server({}), false, "mine"],
    ["no preorder was saved yet", mine(null), server({ id: "", updatedAt: null, lines: [] }), false, "mine"],
    ["the save arrived, its answer did not", mine(seen), server({}), true, "mine"],
    ["the other version says the same", mine(seen, false, 9), server({}), false, "mine"],
    ["saved elsewhere since", mine(seen), server({}), false, "choose"],
    ["another page made the first draft", mine(null), server({}), false, "choose"],
    ["kept by a page that noted no state", mine(undefined), server({}), false, "choose"],
    ["only the comment differs", mine(seen, false, 9), server({ terms: { comment: "later" } }), false, "choose"],
    ["an open submit, saved elsewhere since", mine(seen, true), server({}), false, "choose"],
    ["an open submit that never arrived", mine({ ...seen, updatedAt: T2 }, true), server({}), false, "mine"],
    ["an open submit that arrived", mine(seen, true), server({ status: "submitted", submittedAt: T2 }), true, "arrived"],
    ["…and was unlocked", mine(seen, true), server({ submittedAt: T2 }), true, "arrived"],
    ["…and was unlocked and saved elsewhere", mine(seen, true), server({ submittedAt: T2 }), false, "arrived"],
    ["changes on top of what was submitted and unlocked", mine(seen), server({ submittedAt: T2 }), true, "choose"],
    ["another page submitted something else", mine(seen), server({ status: "submitted", submittedAt: T2 }), false, "submitted"],
    ["…while this page's submit never arrived", mine(seen, true), server({ status: "submitted", submittedAt: T2 }), false, "submitted"],
    ["another page submitted the same", mine(seen, false, 9), server({ status: "submitted", submittedAt: T2 }), false, "arrived"],
  ] as const)("%s", (_, entries, now, ofForm, verdict) => {
    expect(settleEntries(entries, now, ofForm)).toBe(verdict);
  });
});
