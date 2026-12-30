// The admin and portal preorder routes against a real database: what is stored, cast,
// defaulted, refused, ordered and answered. Metakocka and the session are faked; the
// portal's own account logic (lib/portal.ts) is the real one.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  email: "shop@example.com" as string | undefined,
  scope: undefined as string | undefined,
  partners: {} as Record<string, { mkId: string; name: string; emails: string[]; taxId?: string; address?: Record<string, string> }>,
}));
vi.mock("@/lib/auth", () => ({ auth0: { getSession: async () => (h.email ? { user: { email: h.email } } : null) } }));
vi.mock("@/lib/portal-impersonation", () => ({ readImpersonation: async () => null }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (h.scope ? { value: h.scope } : undefined) }) }));
vi.mock("@/lib/metakocka", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/metakocka")>()),
  resolvePartnerByEmail: async (email?: string) => Object.values(h.partners).find((p) => p.emails.includes(email ?? "")) ?? null,
  getPartnerById: async (id: string) => h.partners[id] ?? null,
  createSalesOrder: async () => ({ ok: false, status: 422, error: "MK refused it" }),
  getSalesOrderByBuyerOrder: async () => ({ status: "none" }),
  getSalesOrder: async () => ({ status: "error" }),
  deleteSalesOrder: async () => ({ ok: true }),
}));

import { NextRequest } from "next/server";
import { getSql } from "@/lib/db";
import { startDb, stopDb, clearDb } from "./helpers/db";
import { seedAccess, seedCampaign, seedCustomer, seedSubmission } from "./helpers/seed";
import { baseCampaign } from "./helpers/fixtures";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import { saveAgent } from "@/lib/portal-agents";
import { saveVatSettings } from "@/lib/vat-settings";
import * as campaigns from "@/app/api/admin/preorder/campaigns/route";
import * as campaign from "@/app/api/admin/preorder/campaigns/[id]/route";
import * as invite from "@/app/api/admin/preorder/campaigns/[id]/invite/route";
import * as campaignSubs from "@/app/api/admin/preorder/campaigns/[id]/submissions/route";
import * as campaignCustomers from "@/app/api/admin/preorder/campaigns/[id]/customers/route";
import * as geo from "@/app/api/admin/preorder/campaigns/[id]/customers/geo/route";
import * as publishAll from "@/app/api/admin/preorder/campaigns/[id]/submissions/publish/route";
import * as adminSub from "@/app/api/admin/preorder/submissions/[id]/route";
import * as portalCampaigns from "@/app/api/portal/preorder/campaigns/route";
import * as portalCampaign from "@/app/api/portal/preorder/campaigns/[id]/route";
import * as join from "@/app/api/portal/preorder/join/route";
import * as portalSubs from "@/app/api/portal/preorder/submissions/route";
import * as portalRegister from "@/app/api/portal/preorder/submissions/[id]/register/route";
import * as unlock from "@/app/api/portal/preorder/unlock-request/route";

const UNKNOWN = "64b000000000000000000001";
const HEX = /^[0-9a-f]{24}$/;
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (body: unknown, url = "http://admin.test/x") => new NextRequest(url, { method: "POST", body: JSON.stringify(body) });
const at = (qs = "") => new NextRequest(`http://admin.test/x${qs}`);
async function json(res: Response) {
  return { status: res.status, body: await res.json() };
}
const patch = async (id: string, body: unknown) => json(await campaign.PATCH(post(body), ctx(id)));
const read = async (id: string) => (await json(await campaign.GET(at(), ctx(id)))).body.campaign;
const tick = () => new Promise((r) => setTimeout(r, 5));

beforeAll(startDb);
afterAll(stopDb);
beforeEach(async () => {
  await clearDb();
  invalidateAuth0Cache();
  h.email = "shop@example.com";
  h.scope = undefined;
  h.partners = {
    p1: { mkId: "p1", name: "Shop One", emails: ["shop@example.com"], taxId: "SI1", address: { street: "Cesta 1", city: "Ljubljana", country: "Slovenija" } },
    c1: { mkId: "c1", name: "Client One", emails: ["client@example.com"], taxId: "SI2", address: { city: "Celje", country: "Slovenija" } },
  };
});

const open = (over: Record<string, unknown> = {}) => {
  const c = baseCampaign();
  return seedCampaign({ title: "Season 27", season: "SS27", currency: "EUR", status: "open", tabs: c.tabs, shareToken: "tok-1", ...over });
};

describe("admin campaigns", () => {
  it("creates a draft with every default filled in", async () => {
    h.email = "admin@example.com";
    const r = await json(await campaigns.POST(post({ title: " New " })));
    expect(r.status).toBe(201);
    expect(r.body.campaign).toEqual({
      id: expect.stringMatching(HEX), title: "New", season: null, currency: "EUR", status: "draft", deadline: null, rrpPricelist: null, partnerPricelist: null,
      allowMultiplePreorders: false, tabs: [], createdBy: "admin@example.com", createdAt: expect.any(String), updatedAt: expect.any(String),
      markets: [], customerRules: [], priceBooks: [], vatOverrides: [],
    });
    expect((await json(await campaigns.POST(post({ title: " " })))).status).toBe(400);
  });

  it("the sheet save casts values, fills defaults and drops unknown fields", async () => {
    const id = await open();
    const r = await patch(id, {
      tabs: [{ id: "t", name: "Tab", junk: 1, tiers: [{ minAmount: "500", discountPct: 200, name: "x" }], groups: [{ id: "g", name: "G", rows: [{ id: "r", source: "manual", code: 123, name: "R", rrp: "12.5", partnerPrice: "", order: "2", extra: { a: 1 }, restricted: "true" }] }] }],
    });
    expect(r.status).toBe(200);
    const tabs = [
      {
        id: "t", name: "Tab", order: 0, discountNote: null, tiersLocked: false, tiers: [{ id: expect.any(String), name: "x", minAmount: 500, discountPct: 100 }],
        groups: [
          {
            id: "g", name: "G", order: 0, parentCode: null, description: null,
            rows: [{ id: "r", source: "manual", code: "123", ean: null, name: "R", variantLabel: null, size: null, tag: null, tagColor: null, rrp: 12.5, partnerPrice: null, discountedPrice: null, image: null, order: 2, restricted: true, fixedPrice: false, taxCode: null }],
          },
        ],
      },
    ];
    expect(r.body.campaign.tabs).toEqual(tabs);
    expect((await read(id)).tabs).toEqual(tabs);
  });

  it("refuses an invalid sheet and stores nothing of it", async () => {
    const id = await open();
    const before = await read(id);
    const row = { id: "r", source: "manual", code: "c", name: "R" };
    const sheet = (r: object, g: object = {}) => ({ title: "Changed", tabs: [{ id: "t", name: "Tab", groups: [{ id: "g", name: "G", rows: [r], ...g }] }] });
    await expect(patch(id, sheet({ ...row, name: "" }))).rejects.toThrow();
    await expect(patch(id, sheet({ ...row, source: "other" }))).rejects.toThrow();
    await expect(patch(id, sheet({ ...row, rrp: "abc" }))).rejects.toThrow();
    await expect(patch(id, sheet(row, { name: undefined }))).rejects.toThrow();
    expect(await read(id)).toEqual(before);
  });

  it("a partial save leaves every other field alone", async () => {
    const id = await open({ deadline: new Date("2027-01-31"), vatOverrides: [{ iso: "SI", rate: 9.5 }], priceBooks: [{ pricelist: "VIP", currency: "EUR", fetchedAt: new Date("2026-12-01"), entries: [{ code: "SKU-s1", net: 77.5 }] }] });
    const before = await read(id);
    await tick();
    const r = await patch(id, { season: " ", allowMultiplePreorders: true, vatOverrides: [{ iso: "at", rate: "20" }, { iso: "", rate: 5 }] });
    expect(r.body.campaign).toEqual({ ...before, season: null, allowMultiplePreorders: true, vatOverrides: [{ iso: "AT", rate: 20 }], updatedAt: expect.any(String) });
    expect(r.body.campaign.updatedAt > before.updatedAt).toBe(true);
    expect(before.priceBooks).toEqual([{ pricelist: "VIP", currency: "EUR", fetchedAt: "2026-12-01T00:00:00.000Z", entries: [{ code: "SKU-s1", net: 77.5, taxCode: null }], missing: 0 }]);
    expect((await patch(id, { deadline: null, status: "bogus" })).body.campaign).toMatchObject({ deadline: null, status: "open" });
  });

  it("saving nothing new does not move updatedAt", async () => {
    const id = await open();
    const before = await read(id);
    await tick();
    expect((await patch(id, { title: "Season 27", currency: "EUR" })).body.campaign.updatedAt).toBe(before.updatedAt);
  });

  it("lists newest-edited first with counts", async () => {
    const a = await open({ title: "A" });
    await tick();
    await open({ title: "B", shareToken: null, markets: [{ id: "m", name: "M" }] });
    await seedSubmission({ campaignId: a, partnerMkId: "p1", partnerName: "P" });
    await tick();
    await patch(a, { title: "A2" });
    const list = (await json(await campaigns.GET())).body.campaigns;
    expect(list.map((c: { title: string }) => c.title)).toEqual(["A2", "B"]);
    expect(list[0]).toMatchObject({ id: a, tabCount: 2, rowCount: 4, submissionCount: 1, marketCount: 0 });
    expect(list[1]).toMatchObject({ submissionCount: 0, marketCount: 1 });
  });

  it("the invite link is stable and created on first use", async () => {
    const id = await open({ shareToken: undefined });
    const a = (await json(await invite.GET(at(), ctx(id)))).body;
    const b = (await json(await invite.GET(at(), ctx(id)))).body;
    expect(a.token).toMatch(/^[\w-]{24}$/);
    expect(b).toEqual(a);
  });

  it("404 for unknown and malformed ids; an upper-case id is the same campaign", async () => {
    expect((await json(await campaign.GET(at(), ctx("nope")))).status).toBe(404);
    expect((await json(await campaign.GET(at(), ctx("abcdefghijkl")))).status).toBe(404);
    expect((await patch(UNKNOWN, { title: "x" })).status).toBe(404);
    const id = await open();
    expect((await json(await campaign.GET(at(), ctx(id.toUpperCase())))).body.campaign.id).toBe(id);
  });

  it("deleting a campaign removes its preorders and grants, nobody else's", async () => {
    const a = await open();
    const b = await open({ title: "Other", shareToken: "tok-2" });
    for (const id of [a, b]) {
      await seedSubmission({ campaignId: id, partnerMkId: "p1", partnerName: "P" });
      await seedAccess({ campaignId: id, partnerMkId: "p2", partnerName: "Q" });
    }
    expect((await json(await campaign.DELETE(at(), ctx(a)))).body).toEqual({ ok: true });
    expect((await json(await campaignSubs.GET(at(), ctx(a)))).body).toEqual({ submissions: [], unlocked: [] });
    const other = (await json(await campaignSubs.GET(at(), ctx(b)))).body;
    expect([other.submissions.length, other.unlocked.length]).toEqual([1, 1]);
  });
});

describe("admin submissions", () => {
  it("the list: newest-edited first, then who unlocked without starting", async () => {
    const id = await open();
    await seedCustomer({ partnerMkId: "p1", name: "Shop One", countryIso: "SI", countryIsoManual: "AT" });
    const s = await seedSubmission({ campaignId: id, partnerMkId: "p1", partnerName: "Shop One", partnerEmail: "shop@example.com", status: "confirmed", totals: { qty: 2, amount: 200, discount: 20 }, lines: [{ rowId: "s1", code: "SKU-s1", qty: 2, confirmedQty: 1, lineStatus: "confirmed" }] });
    await tick();
    await seedSubmission({ campaignId: id, partnerMkId: "p2", partnerName: "Two" });
    await seedAccess({ campaignId: id, partnerMkId: "p1", partnerName: "Shop One", grantedAt: new Date("2026-12-03") });
    await seedAccess({ campaignId: id, partnerMkId: "p8", partnerName: "Early", grantedAt: new Date("2026-12-01") });
    await seedAccess({ campaignId: id, partnerMkId: "p9", partnerName: "Late", partnerEmail: "late@example.com", grantedAt: new Date("2026-12-02") });
    const r = (await json(await campaignSubs.GET(at(), ctx(id)))).body;
    expect(r.submissions.map((x: { partnerMkId: string }) => x.partnerMkId)).toEqual(["p2", "p1"]);
    expect(r.submissions[1]).toMatchObject({ id: s, seq: 1, status: "confirmed", totals: { qty: 2, amount: 200, discount: 20, net: 180 }, confirmedTotals: { qty: 1, amount: 100 }, countryIso: "AT", mkState: null, published: false });
    expect(r.unlocked).toEqual([
      { partnerMkId: "p9", partnerName: "Late", partnerEmail: "late@example.com", grantedAt: "2026-12-02T00:00:00.000Z", countryIso: null },
      { partnerMkId: "p8", partnerName: "Early", grantedAt: "2026-12-01T00:00:00.000Z", countryIso: null },
    ]);
  });

  it("an old preorder without the newer fields reads with their defaults", async () => {
    const id = await open();
    const s = await seedSubmission({ campaignId: id, partnerMkId: "p1", partnerName: "Shop One", status: "submitted", lines: [{ rowId: "s1", code: "SKU-s1", qty: 2 }], mkSalesOrder: { mkId: "mk-1", countCode: "PP-1" } });
    const r = (await json(await adminSub.GET(at(), ctx(s)))).body;
    expect(r.submission).toEqual({
      id: s, campaignId: id, partnerMkId: "p1", partnerName: "Shop One", status: "submitted", terms: { deliveryDate: null },
      lines: [{ rowId: "s1", code: "SKU-s1", qty: 2, confirmedQty: null, lineStatus: "pending" }],
      totals: { qty: 0, amount: 0, discount: 0, net: 0 }, confirmedTotals: { qty: 0, amount: 0, discount: 0, net: 0 },
      submittedAt: null, updatedAt: expect.any(String), unlockRequest: null, mkOrder: null,
      mkSalesOrder: { mkId: "mk-1", countCode: "PP-1", totalPrice: null, createdAt: null, createdBy: null }, mkSalesOrderHistory: [],
      resultPublishedToCustomer: false, resultPublishedAt: null, resultPublishedBy: null, publishedHash: null, snapshot: null,
      submitRevision: 0, seq: 1, firstSubmittedAt: null, submitSource: null, submittedBy: null, stage: "registered",
    });
    expect(r.allocation).toMatchObject({ state: "unavailable" });
  });

  it("admin PATCH: fulfilment per line, status, and unlock with an order needs detachOrder", async () => {
    h.email = "admin@example.com";
    const id = await open();
    const s = await seedSubmission({
      campaignId: id, partnerMkId: "p1", partnerName: "Shop One", status: "submitted", unlockRequestNote: "please", unlockRequestedAt: new Date(),
      lines: [{ rowId: "s1", code: "SKU-s1", qty: 2 }, { rowId: "m1", code: "SKU-m1", qty: 3 }],
      mkSalesOrder: { mkId: "mk-1", countCode: "PP-1" }, mkOrder: { state: "created", buyerOrder: "k", attempts: 1 },
    });
    const p = async (body: unknown) => json(await adminSub.PATCH(post(body), ctx(s)));
    const a = await p({ lines: [{ rowId: "s1", confirmedQty: "1", lineStatus: "confirmed" }, { rowId: "ghost", confirmedQty: 5 }, { rowId: "m1", lineStatus: "bogus" }] });
    expect(a.body.submission.lines).toEqual([
      { rowId: "s1", code: "SKU-s1", qty: 2, confirmedQty: 1, lineStatus: "confirmed" },
      { rowId: "m1", code: "SKU-m1", qty: 3, confirmedQty: null, lineStatus: "pending" },
    ]);
    expect(a.body.submission.confirmedTotals).toMatchObject({ qty: 1, amount: 100 });
    expect((await p({ status: "confirmed" })).body.submission).toMatchObject({ status: "confirmed", unlockRequest: { note: "please" } });
    expect(await p({ status: "draft" })).toMatchObject({ status: 409, body: { error: "order-attached", countCode: "PP-1" } });
    const un = (await p({ status: "draft", detachOrder: { reason: "typo" } })).body.submission;
    expect(un).toMatchObject({ status: "draft", mkSalesOrder: null, mkOrder: null, unlockRequest: null });
    expect(un.mkSalesOrderHistory).toEqual([{ mkId: "mk-1", countCode: "PP-1", buyerOrder: "k", detachedAt: expect.stringMatching(/Z$/), detachedBy: "admin:admin@example.com", deletedInMk: false, reason: "typo" }]);
    expect((await json(await adminSub.DELETE(at(), ctx(s)))).body).toEqual({ ok: true });
    expect((await json(await adminSub.DELETE(at(), ctx(s)))).status).toBe(404);
    expect((await p({ status: "draft" })).status).toBe(404);
  });
});

describe("showing or hiding the orders of a whole campaign", () => {
  it("takes the preorders in the other state, no drafts, and one from before the field only once it was edited", async () => {
    const id = await open();
    const sub = (partnerMkId: string, status: string, resultPublishedToCustomer: boolean) =>
      seedSubmission({ campaignId: id, partnerMkId, partnerName: partnerMkId, status, resultPublishedToCustomer } as never);
    await sub("hidden", "submitted", false);
    await sub("shown", "submitted", true);
    await sub("draft", "draft", false);
    const old = await sub("old", "submitted", false);
    await getSql()`UPDATE preorder_submissions SET result_published_to_customer = NULL WHERE id = ${old}`;
    const run = async (published: boolean) => (await json(await publishAll.POST(post({ published }), ctx(id)))).body;
    expect(await run(true)).toMatchObject({ total: 1, skipped: [{ partnerName: "hidden" }] });
    expect(await run(false)).toMatchObject({ total: 1, skipped: [{ partnerName: "shown" }] });
    expect((await adminSub.PATCH(post({ dismissUnlockRequest: true }), ctx(old))).status).toBe(200);
    expect(await run(true)).toMatchObject({ total: 2 });
  });
});

describe("campaign customers and countries", () => {
  it("joins the directory with grants, preorders and rules", async () => {
    const id = await open({ markets: [{ id: "m1", name: "SLO", color: "sky", countries: ["SI"] }], customerRules: [{ partnerMkId: "p2", partnerName: "Beta", note: "VIP", config: { note: "x" } }] });
    const cust = (partnerMkId: string, name: string, over: Record<string, unknown> = {}) => seedCustomer({ partnerMkId, name, countryIso: "SI", countrySource: "mk", ...over });
    await cust("p1", "Alpha", { taxId: "SI1" });
    await cust("p2", "Beta");
    await cust("p3", "Gamma", { countryIso: "DE" });
    await cust("p4", "Nowhere", { countryIso: null });
    await cust("p5", "Old", { stale: true });
    await seedAccess({ campaignId: id, partnerMkId: "p2", partnerName: "Beta", grantedAt: new Date("2026-12-01") });
    const s = await seedSubmission({ campaignId: id, partnerMkId: "p1", partnerName: "Alpha", status: "submitted", mkOrder: { state: "created", attempts: 1 }, mkSalesOrder: { mkId: "o", countCode: "PP" }, resultPublishedToCustomer: true });
    const names = async (qs: string) => (await json(await campaignCustomers.GET(at(qs), ctx(id)))).body.items.map((x: { name: string }) => x.name);
    expect(await names("")).toEqual(["Alpha", "Beta", "Gamma", "Nowhere"]);
    expect(await names("?access=unlocked")).toEqual(["Alpha", "Beta"]);
    expect(await names("?access=not-unlocked")).toEqual(["Gamma", "Nowhere"]);
    expect(await names("?stage=published")).toEqual(["Alpha"]);
    expect(await names("?override=yes")).toEqual(["Beta"]);
    expect(await names("?market=none")).toEqual(["Gamma", "Nowhere"]);
    expect(await names("?kind=business")).toEqual(["Alpha"]);
    expect(await names("?country=none")).toEqual(["Nowhere"]);
    const row = (await json(await campaignCustomers.GET(at("?q=alpha"), ctx(id)))).body;
    expect(row).toMatchObject({ total: 1, page: 1, items: [{ submissionId: s, stage: "published", published: true, access: true, market: { id: "m1", source: "country" }, kind: "business" }] });
    const g = (await json(await geo.GET(at(), ctx(id)))).body;
    expect(g).toMatchObject({ unresolved: 1, kinds: { business: 1, person: 3 }, totalCustomers: 4, sync: { running: false, count: 0, ok: null } });
    expect(g.byCountry.SI).toEqual({ customers: 2, business: 1, person: 1, unlocked: 2, submitted: 1, published: 1, overrides: 1, marketId: "m1" });
  });
});

describe("portal", () => {
  it("joining is idempotent: the first grant date stays, the name follows, a missing email keeps the old one", async () => {
    const id = await open();
    expect((await json(await join.POST(post({ token: "nope" })))).status).toBe(404);
    const first = await json(await join.POST(post({ token: "tok-1" })));
    expect(first.body).toEqual({ campaignId: id, title: "Season 27", account: { mkId: "p1", name: "Shop One", own: true } });
    const grant = async () => (await json(await campaignSubs.GET(at(), ctx(id)))).body.unlocked;
    // The country comes from the customer directory, which joining fills in the background.
    await vi.waitFor(async () => expect((await grant())[0].countryIso).toBe("SI"));
    const a = await grant();
    await tick();
    h.partners.p1 = { ...h.partners.p1, name: "Shop Renamed" };
    await join.POST(post({ token: "tok-1" }));
    expect(await grant()).toEqual([{ ...a[0], partnerName: "Shop Renamed" }]);
    expect(a[0].partnerEmail).toBe("shop@example.com");
  });

  it("a draft campaign cannot be joined and an uninvited customer sees nothing", async () => {
    const id = await open({ status: "draft" });
    expect((await json(await join.POST(post({ token: "tok-1" })))).status).toBe(404);
    const o = await open({ shareToken: "tok-2" });
    expect((await json(await portalCampaigns.GET(at()))).body).toEqual({ campaigns: [] });
    expect((await json(await portalCampaign.GET(at(), ctx(o)))).status).toBe(404);
    expect((await json(await portalCampaign.GET(at(), ctx(id)))).status).toBe(404);
    expect((await json(await portalSubs.POST(post({ campaignId: o, quantities: { s1: 1 }, action: "save" })))).status).toBe(403);
  });

  it("the list: no deadline first, then the nearest deadline, newest edit first among equals", async () => {
    const make = async (title: string, deadline: Date | null, over: Record<string, unknown> = {}) => {
      const id = await open({ title, deadline, shareToken: title, ...over });
      await seedAccess({ campaignId: id, partnerMkId: "p1", partnerName: "Shop One" });
      await tick();
    };
    await make("late", new Date("2027-03-01"));
    await make("none-old", null);
    await make("soon", new Date("2027-01-01"));
    await make("none-new", null);
    await make("hidden", null, { status: "draft" });
    const list = (await json(await portalCampaigns.GET(at()))).body.campaigns;
    expect(list.map((c: { title: string }) => c.title)).toEqual(["none-new", "none-old", "soon", "late"]);
    expect(list[0]).toMatchObject({ mySubmissionStatus: null, myStage: null, myItems: 0, myTotal: 0, mySeq: 1, myPreorderCount: 0 });
  });

  it("save, submit, a failed registration, retry and unlock request, all without Metakocka details", async () => {
    await saveVatSettings({ rates: { SI: 22 }, fallbackRate: null }, null);
    const id = await open();
    await seedAccess({ campaignId: id, partnerMkId: "p1", partnerName: "Shop One" });
    const send = async (body: object) => json(await portalSubs.POST(post({ campaignId: id, ...body })));
    const draft = await send({ quantities: { s1: 2, s3: 1, m1: "3.9" }, terms: { comment: "hello", deliveryDate: "2027-02-01" }, action: "save" });
    expect(draft.body.submission).toMatchObject({ status: "draft", seq: 1, lines: [{ rowId: "s1", code: "SKU-s1", qty: 2 }, { rowId: "m1", code: "SKU-m1", qty: 3 }], totals: { qty: 5, amount: 350, discount: 0, net: 350 }, terms: { comment: "hello", deliveryDate: expect.stringMatching(/^2027-02-01T/) } });
    expect(draft.body.dropped).toEqual(["s3"]);
    const sub = await send({ quantities: { s1: 2 }, action: "submit" });
    expect(sub.body.submission).toMatchObject({ id: draft.body.submission.id, status: "submitted", submitRevision: 1, registration: { state: "failed", canRetry: true }, published: false });
    expect(JSON.stringify(sub.body)).not.toContain("MK refused it");
    expect(await send({ quantities: { s1: 5 }, action: "save" })).toMatchObject({ status: 409, body: { error: "locked", submission: { id: draft.body.submission.id } } });
    const sid = draft.body.submission.id;
    expect((await json(await portalRegister.POST(at(), ctx(sid)))).body.submission.registration).toEqual({ state: "failed", canRetry: true });
    expect((await json(await adminSub.GET(at(), ctx(sid)))).body.submission.mkOrder).toMatchObject({ state: "failed", attempts: 2, buyerOrder: `T4A${sid}.1`, lastError: "MK refused it", lockedAt: null });
    const ask = await json(await unlock.POST(post({ campaignId: id, note: " typo " })));
    expect(ask.body.submission.unlockRequest).toEqual({ note: "typo", requestedAt: expect.stringMatching(/Z$/) });
    const view = (await json(await portalCampaign.GET(at(), ctx(id)))).body;
    expect(view.preorders).toEqual([expect.objectContaining({ id: sid, seq: 1, status: "submitted", stage: "registration-failed", items: 2, total: 200 })]);
    expect(view.frozen.tabs[0].groups[0].rows).toHaveLength(1);
    expect(view.campaign).not.toHaveProperty("markets");
  });

  it("another customer's preorder is not found, whatever id the browser sends", async () => {
    const id = await open();
    const theirs = await seedSubmission({ campaignId: id, partnerMkId: "p2", partnerName: "Two", status: "submitted", mkOrder: { state: "failed", attempts: 1 } });
    await seedAccess({ campaignId: id, partnerMkId: "p1", partnerName: "Shop One" });
    expect((await json(await portalCampaign.GET(at(`?submission=${theirs}`), ctx(id)))).status).toBe(404);
    expect((await json(await portalRegister.POST(at(), ctx(theirs)))).status).toBe(404);
    expect((await json(await unlock.POST(post({ campaignId: id, submissionId: theirs })))).status).toBe(404);
    expect((await json(await portalSubs.POST(post({ campaignId: id, submissionId: theirs, quantities: { s1: 1 }, action: "save" })))).status).toBe(404);
    expect((await json(await portalCampaign.GET(at("?account=p2"), ctx(id)))).status).toBe(404);
  });

  it("an agent sees and fills their client's preorder; the client's record names the agent", async () => {
    await saveVatSettings({ rates: { SI: 22 }, fallbackRate: null }, null);
    await saveAgent({ partnerMkId: "p1", partnerName: "Shop One", clients: [{ partnerMkId: "c1", partnerName: "Client One" }], actor: null });
    const id = await open();
    expect((await json(await join.POST(post({ token: "tok-1" })))).body).toMatchObject({ choose: true, accounts: [{ mkId: "p1" }, { mkId: "c1" }] });
    expect((await json(await join.POST(post({ token: "tok-1", account: "c1" })))).body.account.mkId).toBe("c1");
    const list = (await json(await portalCampaigns.GET(at("?account=all")))).body.campaigns;
    expect(list.map((c: { account: { mkId: string } }) => c.account.mkId)).toEqual(["c1"]);
    const r = await json(await portalSubs.POST(post({ account: "c1", campaignId: id, quantities: { s1: 1 }, action: "submit" })));
    expect(r.body.submission).toMatchObject({ partnerMkId: "c1", partnerName: "Client One", submittedBy: "Shop One <shop@example.com> (agent)", submitSource: "customer" });
    expect((await json(await portalSubs.POST(post({ account: "p2", campaignId: id, quantities: { s1: 1 }, action: "save" })))).status).toBe(404);
  });
});
