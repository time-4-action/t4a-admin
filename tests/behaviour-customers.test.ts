// The Metakocka customer directory: search, filters, order, counts and the full sync.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ list: [] as Record<string, unknown>[], fail: false }));
vi.mock("@/lib/metakocka", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/metakocka")>()),
  callMetakocka: async () => (h.fail ? { ok: false, status: 502, error: "MK is down" } : { ok: true, data: { partner_list: h.list } }),
  mapPartnerRaw: (raw: unknown) => raw,
  getPartnerById: async (id: string) => h.list.find((p) => p.mkId === id) ?? null,
}));

import { startMongo, stopMongo, clearMongo } from "./helpers/mongo";
import { seedCustomer } from "./helpers/seed";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import {
  countMkCustomers, countMkCustomersByCountry, getMkCustomer, getSyncState, listMkCustomers, reResolveCountries, startMkCustomerSync, toMkCustomerView, updateMkCustomerManual, upsertMkCustomer,
  type CustomerListQuery,
} from "@/lib/mk-customers";

const cust = (partnerMkId: string, name: string, over: Record<string, unknown> = {}) => seedCustomer({ partnerMkId, name, ...over });
const ids = async (q: CustomerListQuery) => (await listMkCustomers(q)).items.map((c) => c.partnerMkId);
async function synced() {
  for (let i = 0; i < 400; i++) {
    const s = await getSyncState();
    if (!s.running) return s;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("sync did not finish");
}

beforeAll(startMongo);
afterAll(stopMongo);
beforeEach(async () => {
  await clearMongo();
  invalidateAuth0Cache();
  h.list = [];
  h.fail = false;
  global._mkCountryHeal = { version: (await import("@/lib/countries")).COUNTRY_RESOLVER_VERSION, promise: Promise.resolve() };
});

describe("directory search", () => {
  beforeEach(async () => {
    await cust("1", "alpha", { taxId: "SI1", countCode: "257/2025", emails: ["a@example.com", "Boss@Example.com"], countryIso: "SI", address: { city: "Koper" } });
    await cust("2", "Beta", { taxId: "  ", countryIso: "SI", countryIsoManual: "AT" });
    await cust("3", "Čolnarna", { countryIso: "SI", countryIsoManual: "", taxId: null });
    await cust("4", "100% Surf_Shop (a.b)", { countryIso: null });
    await cust("5", "Beta", { countryIso: "DE", stale: true });
  });

  it("orders by name in byte order (capitals first) and pages", async () => {
    expect(await ids({})).toEqual(["4", "2", "1", "3"]);
    expect(await ids({ includeStale: true })).toEqual(["4", "2", "5", "1", "3"]);
    expect(await listMkCustomers({ page: 2, pageSize: 3 })).toMatchObject({ total: 4, page: 2, pageSize: 3, items: [{ partnerMkId: "3" }] });
    expect(await ids({ skip: 1, pageSize: 2 })).toEqual(["2", "1"]);
  });

  it("searches name, any email, city, code and tax id, ignoring case, taking the text literally", async () => {
    expect(await ids({ q: "ALPH" })).toEqual(["1"]);
    expect(await ids({ q: "boss@" })).toEqual(["1"]);
    expect(await ids({ q: "koper" })).toEqual(["1"]);
    expect(await ids({ q: "257/" })).toEqual(["1"]);
    expect(await ids({ q: "si1" })).toEqual(["1"]);
    expect(await ids({ q: "čOLN" })).toEqual(["3"]);
    expect(await ids({ q: "100%" })).toEqual(["4"]);
    expect(await ids({ q: "f_s" })).toEqual(["4"]);
    expect(await ids({ q: "(a.b)" })).toEqual(["4"]);
    expect(await ids({ q: "a%a" })).toEqual([]);
    expect(await ids({ q: "a\\" })).toEqual([]);
    expect(await ids({ q: "2" })).toEqual(["2", "1"]); // an exact partner id, or part of a code
  });

  it("filters by effective country and by kind", async () => {
    expect(await ids({ countryIso: "si" })).toEqual(["1", "3"]);
    expect(await ids({ countryIso: "AT" })).toEqual(["2"]);
    expect(await ids({ countryIso: "none" })).toEqual(["4"]);
    expect(await ids({ kind: "business" })).toEqual(["1"]);
    expect(await ids({ kind: "person" })).toEqual(["4", "2", "3"]);
    expect(await ids({ partnerMkIds: ["1", "5"] })).toEqual(["1"]);
    expect(await ids({ partnerMkIds: [] })).toEqual([]);
  });

  it("counts customers per effective country without stale ones", async () => {
    expect(await countMkCustomers()).toBe(4);
    expect(await countMkCustomersByCountry()).toEqual({
      SI: { customers: 2, business: 1, person: 1 },
      AT: { customers: 1, business: 0, person: 1 },
      none: { customers: 1, business: 0, person: 1 },
    });
  });
});

describe("directory writes", () => {
  it("re-resolves rows stamped by an older resolver, keeping the manual country", async () => {
    await seedCustomer({ partnerMkId: "1", name: "A", address: { countryRaw: "Nemčija" }, countryIsoManual: "FR", countryResolverVersion: null });
    await cust("2", "B", { countryIso: "XX" });
    expect(await reResolveCountries()).toBe(1);
    expect(await getMkCustomer("1")).toMatchObject({ countryIso: "DE", countrySource: "mk", countryIsoManual: "FR", countryResolverVersion: null });
    expect(await getMkCustomer("2")).toMatchObject({ countryIso: "XX" });
    expect(await reResolveCountries()).toBe(0);
  });

  it("the full sync adds, updates and marks the missing ones stale; admin fields survive", async () => {
    const old = new Date(Date.now() - 60_000);
    await cust("1", "Old name", { countryIsoManual: "AT", lastSeenInMk: old });
    await cust("2", "Gone", { lastSeenInMk: old });
    h.list = [{ mkId: "1", name: "New name", emails: ["n@example.com"], taxId: "SI1", address: { city: "Piran", country: "Slovenija" } }, { mkId: "3", name: "Fresh", emails: [], address: {}, foreignCountry: false }];
    expect(await startMkCustomerSync()).toBe(true);
    expect(await startMkCustomerSync()).toBe(false);
    expect(await synced()).toMatchObject({ running: false, ok: true, count: 2, error: null, startedAt: expect.any(String), finishedAt: expect.any(String) });
    expect(toMkCustomerView((await getMkCustomer("1"))!)).toMatchObject({ name: "New name", countryIso: "AT", countrySource: "manual", city: "Piran", kind: "business", stale: false, email: "n@example.com" });
    expect((await getMkCustomer("2"))!.stale).toBe(true);
    expect((await getMkCustomer("3"))!).toMatchObject({ name: "Fresh", countryIso: "SI", countrySource: "home-fallback" });
  });

  it("a failed sync says so and leaves the directory alone", async () => {
    await cust("1", "A");
    h.fail = true;
    await startMkCustomerSync();
    expect(await synced()).toMatchObject({ ok: false, error: "MK is down" });
    expect(await countMkCustomers()).toBe(1);
  });

  it("manual fields: set, clear, unknown customer", async () => {
    await cust("1", "A");
    expect(await updateMkCustomerManual("1", { countryIsoManual: "de", manualGeo: { lat: 1.5, lng: -2 } }, "x@example.com")).toMatchObject({ countryIsoManual: "DE", manualGeo: { lat: 1.5, lng: -2, setBy: "x@example.com" } });
    expect(await updateMkCustomerManual("1", { manualGeo: null }, null)).toMatchObject({ countryIsoManual: "DE", manualGeo: null });
    expect(await updateMkCustomerManual("1", {}, null)).toMatchObject({ countryIsoManual: "DE" });
    expect(await updateMkCustomerManual("9", { countryIsoManual: "de" }, null)).toBeNull();
  });

  it("concurrent first sightings of one partner leave one record", async () => {
    const p = { mkId: "7", name: "Seven", emails: [], address: {} };
    await Promise.allSettled(Array.from({ length: 10 }, () => upsertMkCustomer(p)));
    expect(await ids({})).toEqual(["7"]);
  });
});
