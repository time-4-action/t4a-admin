// The one-time copy, from a real MongoDB (MONGO_TEST_URI, README: Tests) to a real
// Postgres. The documents are written with the driver, in the shapes production has
// had: before several preorders per customer, after it, and odd ones.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Decimal128, Long, MongoClient, ObjectId, type Db } from "mongodb";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, getSql, migrate, noteRunning } from "@/lib/db";
import { findPreset } from "@/models/builder-preset";
import { findSubmission } from "@/lib/preorder";
import { getVatSettings } from "@/lib/vat-settings";
import { campaigns } from "@/models/preorder-campaign";
import { submissions, updateSubmission } from "@/models/preorder-submission";
import { COLLECTIONS, copyFromMongo, report } from "@/scripts/copy-from-mongo/copy";
import { clearDb, count, get, startDb, stopDb } from "./helpers/db";

const URI = process.env.MONGO_TEST_URI;
const at = (s: string) => new Date(`${s}T08:00:00.123Z`);

describe.skipIf(!URI)("copy from MongoDB", () => {
  let client: MongoClient;
  let mongo: Db;
  let sql: postgres.Sql;

  beforeAll(async () => {
    await startDb();
    client = await new MongoClient(URI!).connect();
    mongo = client.db(`t4a7_copy_${randomBytes(4).toString("hex")}`);
    sql = connect(process.env.DATABASE_URL!, { max: 1 });
  });
  afterAll(async () => {
    await mongo.dropDatabase();
    await client.close();
    await sql.end();
    await stopDb();
  });
  beforeEach(async () => {
    await clearDb();
    await mongo.dropDatabase();
  });

  const campaignId = new ObjectId();
  const stamps = { createdAt: at("2026-08-01"), updatedAt: at("2026-08-02"), __v: 3 };
  const row = { id: "r1", source: "catalogue", code: "SKU-1", name: "Board", order: 0, partnerPrice: 100.55, rrp: Decimal128.fromString("199.90") };
  // A campaign from before markets, rules, price books and share links.
  const oldCampaign = { _id: campaignId, title: "Preorder 2026 č", status: "open", tabs: [{ id: "t1", name: "Boards", order: 0, groups: [{ id: "g1", name: "G", order: 0, rows: [row] }] }], ...stamps };
  const newCampaign = {
    _id: new ObjectId(), title: "Preorder 2027", status: "draft", season: "2027", currency: "EUR", shareToken: "tok", tabs: [],
    markets: [{ id: "m1", name: "DACH", color: "blue", countries: ["DE", "AT"], config: { note: null, hiddenIds: [], minOrderAmount: 500 } }],
    customerRules: [{ partnerMkId: "p1", partnerName: "P", config: {}, updatedAt: at("2026-08-03") }],
    priceBooks: [{ pricelist: "VIP", entries: [{ code: "SKU-1", net: 90.5, taxCode: null }], missing: 0, syncedAt: at("2026-08-03") }],
    ...stamps,
  };
  const line = { rowId: "r1", code: "SKU-1", qty: 3 };
  // One preorder per customer: no seq, no sync state, no revision.
  const oldSubmission = { _id: new ObjectId(), campaignId, partnerMkId: "p1", partnerName: "Surf Shop", status: "submitted", lines: [line], totals: { qty: 3, amount: 301.65 }, submittedAt: at("2026-08-02"), ...stamps };
  const newSubmission = {
    _id: new ObjectId(), campaignId, partnerMkId: "p1", partnerName: "Surf Shop", seq: 2, status: "submitted", submitRevision: 2,
    lines: [{ ...line, qty: Long.fromNumber(7), confirmedQty: null, lineStatus: "pending" }],
    mkOrder: { state: "created", buyerOrder: "T4A-x-2", attempts: 1, lastError: null, lockedAt: null, lastAttemptAt: at("2026-08-02"), lastSeen: null },
    mkSalesOrder: { mkId: "77", countCode: "PP-77", totalPrice: "301.65", createdAt: at("2026-08-02"), createdBy: "customer" },
    ...stamps,
  };
  const preset = { _id: new ObjectId(), userId: "auth0|1", builder: "layout", name: "Mine", config: { z: 1, a: { nested: [1, 2] } }, notes: [], versions: [], ...stamps };

  const seedAll = async () => {
    await mongo.collection("preordercampaigns").insertMany([oldCampaign, newCampaign]);
    await mongo.collection("preordersubmissions").insertMany([oldSubmission, newSubmission]);
    await mongo.collection("preorderaccesses").insertOne({ _id: new ObjectId(), campaignId, partnerMkId: "p1", partnerName: "Surf Shop", ...stamps });
    await mongo.collection("mkcustomers").insertOne({ _id: new ObjectId(), partnerMkId: "p1", name: "Surf Shop", emails: ["shop@example.com"], address: { city: "Koper" }, mkSyncedAt: at("2026-08-01"), lastSeenInMk: at("2026-08-01"), ...stamps });
    await mongo.collection<{ _id: string }>("mkcustomersyncstates").insertOne({ _id: "mk-customers", running: false, count: 1, ...stamps } as never);
    await mongo.collection("portalagents").insertOne({ _id: new ObjectId(), partnerMkId: "a1", partnerName: "Agent", clients: [{ partnerMkId: "p1", partnerName: "Surf Shop" }], ...stamps });
    await mongo.collection("builderpresets").insertOne(preset);
    await mongo.collection("vatsettings").insertOne({ _id: new ObjectId(), key: "vat", rates: [{ iso: "SI", rate: 22 }], fallbackRate: null, taxCodes: [{ rate: 22, code: "EX4" }], ...stamps });
    await mongo.collection("conversations").insertMany([{ userId: "auth0|1" }, { userId: "auth0|2" }]);
  };
  const rowsIn = async () => Object.fromEntries(await Promise.all(COLLECTIONS.map(async ([, t]) => [t.name, (await sql`SELECT * FROM ${sql(t.name)} ORDER BY id`).map((x) => ({ ...x }))])));

  it("copies old- and new-shaped documents, with ids, dates and numbers as they were", async () => {
    await seedAll();
    const r = await copyFromMongo(mongo, sql, { dryRun: false });
    expect(r.ok, report(r, { dryRun: false })).toBe(true);
    expect(r.collections.map((c) => [c.collection, c.documents, c.rows])).toEqual([
      ["preordercampaigns", 2, 2], ["preordersubmissions", 2, 2], ["preorderaccesses", 1, 1], ["mkcustomers", 1, 1],
      ["mkcustomersyncstates", 1, 1], ["portalagents", 1, 1], ["builderpresets", 1, 1], ["vatsettings", 1, 1],
    ]);
    expect(r.otherCollections).toEqual([{ name: "conversations", documents: 2, chat: true }]);

    // The preorder of the one-per-customer time is the customer's first one.
    const first = (await findSubmission(String(oldSubmission._id)))!;
    expect(first).toMatchObject({ seq: 1, campaignId: String(campaignId), status: "submitted", mkOrder: null, mkSalesOrder: null, totals: { qty: 3, amount: 301.65 } });
    expect([first.createdAt, first.updatedAt, first.submittedAt]).toEqual([stamps.createdAt, stamps.updatedAt, at("2026-08-02")]);
    const second = (await findSubmission(String(newSubmission._id)))!;
    expect(second).toMatchObject({ seq: 2, submitRevision: 2, mkOrder: { state: "created", buyerOrder: "T4A-x-2" }, mkSalesOrder: { mkId: "77", totalPrice: "301.65" } });
    expect(second.lines[0].qty).toBe(7);

    const old = await get(campaigns, String(campaignId));
    expect(old).toMatchObject({ title: "Preorder 2026 č", markets: [], customerRules: [], priceBooks: [], currency: "EUR" });
    expect(old.tabs[0].groups[0].rows[0]).toMatchObject({ partnerPrice: 100.55, rrp: 199.9 });
    // Dates nobody recorded are the document's own, never the time of the copy.
    expect((await sql`SELECT granted_at FROM preorder_access`)[0].grantedAt).toEqual(stamps.createdAt);
    expect((await sql`SELECT clients FROM portal_agents`)[0].clients[0].addedAt).toBe(stamps.createdAt.toISOString());
    // Absent means inherit, null and [] are overrides: none of them may change.
    expect((await get(campaigns, String(newCampaign._id))).markets[0].config).toEqual({ note: null, hiddenIds: [], minOrderAmount: 500 });
    expect(JSON.stringify((await findPreset(String(preset._id)))!.config)).toBe('{"z":1,"a":{"nested":[1,2]}}');
    expect((await getVatSettings()).rates).toEqual({ SI: 22 });
  });

  it("a dry run does every check and writes nothing", async () => {
    await seedAll();
    const r = await copyFromMongo(mongo, sql, { dryRun: true });
    expect(r.ok).toBe(true);
    expect(r.collections[0].rows).toBe(2);
    expect(await count(campaigns)).toBe(0);
    expect(report(r, { dryRun: true })).toContain("nothing was written");
  });

  it("run again: Postgres is equal to MongoDB once more, whatever changed there", async () => {
    await seedAll();
    await copyFromMongo(mongo, sql, { dryRun: false });
    const before = await rowsIn();
    expect((await copyFromMongo(mongo, sql, { dryRun: false })).ok).toBe(true);
    expect(await rowsIn()).toEqual(before);

    // Between the first copy and the last: changed, a field removed, deleted, and a grant taken
    // away and given again, which is a new document for the same customer.
    await mongo.collection("preordersubmissions").updateOne({ _id: newSubmission._id }, { $set: { status: "confirmed", updatedAt: at("2026-08-09") }, $unset: { mkOrder: 1 } });
    await mongo.collection("builderpresets").deleteOne({ _id: preset._id });
    await mongo.collection("preorderaccesses").deleteMany({});
    await mongo.collection("preorderaccesses").insertOne({ _id: new ObjectId(), campaignId, partnerMkId: "p1", partnerName: "Surf Shop 2", ...stamps });
    const r = await copyFromMongo(mongo, sql, { dryRun: false });
    expect(r.ok, report(r, { dryRun: false })).toBe(true);
    expect(await get(submissions, String(newSubmission._id))).toMatchObject({ status: "confirmed", mkOrder: null });
    expect((await sql`SELECT 1 FROM builder_presets`).length).toBe(0);
    expect(await sql`SELECT partner_name FROM preorder_access`).toMatchObject([{ partnerName: "Surf Shop 2" }]);
  });

  it("a copy that fails leaves the last good one", async () => {
    await seedAll();
    await copyFromMongo(mongo, sql, { dryRun: false });
    const before = await rowsIn();
    await mongo.collection("preordersubmissions").insertOne({ ...oldSubmission, _id: new ObjectId() });
    expect((await copyFromMongo(mongo, sql, { dryRun: false })).ok).toBe(false);
    expect(await rowsIn()).toEqual(before);
    await mongo.collection("preordersubmissions").deleteOne({ partnerMkId: "p1", seq: { $exists: false }, _id: { $ne: oldSubmission._id } });
    expect((await copyFromMongo(mongo, sql, { dryRun: false })).ok).toBe(true);
  });

  it("refuses once the app has started on this Postgres, unless told to overwrite", async () => {
    await seedAll();
    await copyFromMongo(mongo, sql, { dryRun: false });
    await migrate(); // what the app does at start
    await updateSubmission(String(oldSubmission._id), { status: "confirmed" });
    for (const dryRun of [true, false]) await expect(copyFromMongo(mongo, sql, { dryRun })).rejects.toThrow("already started");
    // Not even an overwrite while it runs: its last sign of life is less than 3 minutes old.
    for (const dryRun of [true, false]) await expect(copyFromMongo(mongo, sql, { dryRun, overwrite: true })).rejects.toThrow(/ran on this database \d+ s ago/);
    await sql`UPDATE data_move SET at = now() - interval '4 minutes' WHERE event = 'seen'`;
    await expect(copyFromMongo(mongo, sql, { dryRun: false })).rejects.toThrow("already started");
    await noteRunning();
    await expect(copyFromMongo(mongo, sql, { dryRun: false, overwrite: true })).rejects.toThrow("Stop it and try again");
    await sql`UPDATE data_move SET at = now() - interval '4 minutes' WHERE event = 'seen'`;
    expect((await get(submissions, String(oldSubmission._id))).status).toBe("confirmed");
    expect((await copyFromMongo(mongo, sql, { dryRun: false, overwrite: true })).ok).toBe(true);
    expect((await get(submissions, String(oldSubmission._id))).status).toBe("submitted");
    expect((await copyFromMongo(mongo, sql, { dryRun: false })).ok).toBe(true);
  });

  it("refuses when there are rows it did not copy", async () => {
    await getSql()`INSERT INTO vat_settings (id, key, created_at, updated_at) VALUES ('x', 'vat', now(), now())`;
    await expect(copyFromMongo(mongo, sql, { dryRun: false })).rejects.toThrow("vat_settings has rows this script did not copy");
    expect((await sql`SELECT id FROM vat_settings`).length).toBe(1);
  });

  it("odd fields are listed with their documents, and the document still arrives", async () => {
    const odd = {
      _id: new ObjectId(), campaignId, partnerMkId: "p9", status: "draft", colour: "red", // no name, a field nobody knows
      lines: [{ rowId: "r1", code: "C", qty: "4" }, { rowId: "r2", code: "D", qty: "many" }],
    };
    await mongo.collection("preordersubmissions").insertOne(odd);
    await mongo.collection("preordercampaigns").insertOne({ ...oldCampaign, priceBooks: [{ pricelist: "A", entries: [{ code: "x", net: 1, gross: 1.22 }] }] });
    const r = await copyFromMongo(mongo, sql, { dryRun: false });
    expect(r.ok, report(r, { dryRun: false })).toBe(true);
    const sub = r.collections[1];
    expect([...sub.notes.keys()].sort()).toEqual([
      "colour: not a field of the app, left out",
      "createdAt: missing, taken from the id",
      "lines[].qty: a string the app cannot read, replaced by the default",
      "partnerName: missing",
      "updatedAt: missing, taken from createdAt",
    ]);
    expect(sub.notes.get("partnerName: missing")).toEqual([String(odd._id)]);
    expect([...r.collections[0].notes.keys()]).toContain("priceBooks[].entries[].gross: not a field of the app, left out");
    expect(report(r, { dryRun: false })).toContain(`partnerName: missing (1: ${odd._id})`);
    const doc = (await findSubmission(String(odd._id)))!;
    expect(doc).toMatchObject({ partnerName: "", status: "draft", createdAt: odd._id.getTimestamp() });
    expect(doc.lines[0].qty).toBe(4);
  });

  it("a document that cannot be stored fails the run, is named, and nothing is written", async () => {
    const twin = { ...oldSubmission, _id: new ObjectId() }; // two first preorders of one customer
    const unknown = { ...newSubmission, _id: new ObjectId(), seq: 6, status: "archived" };
    const nameless = { _id: new ObjectId(), campaignId, status: "draft", lines: [], seq: 5, ...stamps }; // whose?
    await mongo.collection("preordercampaigns").insertOne(oldCampaign);
    await mongo.collection("preordersubmissions").insertMany([oldSubmission, twin, nameless, unknown, newSubmission]);
    const r = await copyFromMongo(mongo, sql, { dryRun: false });
    expect(r.ok).toBe(false);
    expect(r.collections[1]).toMatchObject({ documents: 5, rows: 2 });
    expect(r.collections[1].rejected.map((x) => x.id).sort()).toEqual([twin, nameless, unknown].map((d) => String(d._id)).sort());
    expect(report(r, { dryRun: false })).toMatch(/MISMATCH[\s\S]*NOT STORED[\s\S]*nothing was written/);
    expect(await count(campaigns)).toBe(0);
    expect(await count(submissions)).toBe(0);
  });

  it("writes in batches: many documents hold few locks, and a bad one is left out alone", async () => {
    const customer = (i: number, over = {}) => ({ _id: new ObjectId(), partnerMkId: `p${i}`, name: `Shop ${i}`, emails: [], mkSyncedAt: at("2026-08-01"), lastSeenInMk: at("2026-08-01"), ...stamps, ...over });
    const docs = Array.from({ length: 1050 }, (_, i) => customer(i));
    const bad = [40, 41, 730].map((i) => (docs[i] = customer(i, { partnerMkId: "p0" }))); // p0 is taken
    await mongo.collection("mkcustomers").insertMany(docs);
    let most = 0;
    let running = true;
    const watch = (async () => {
      while (running) {
        const [{ n }] = await getSql()`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE l.locktype = 'transactionid' AND a.datname = current_database()`;
        most = Math.max(most, n);
      }
    })();
    const r = await copyFromMongo(mongo, sql, { dryRun: true }).finally(() => (running = false));
    await watch;
    const c = r.collections.find((x) => x.collection === "mkcustomers")!;
    expect(c).toMatchObject({ documents: 1050, rows: 1047, different: [] });
    expect(c.rejected.map((x) => x.id)).toEqual(bad.map((d) => String(d._id)));
    expect(c.rejected[0].reason).toMatch(/^23505: /);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThan(20);
  });

  it("a null where a text belongs is copied like a missing one", async () => {
    await mongo.collection("preordersubmissions").insertOne({ ...oldSubmission, partnerEmail: null });
    await mongo.collection("preorderaccesses").insertOne({ _id: new ObjectId(), campaignId, partnerMkId: "p1", partnerName: "Surf Shop", partnerEmail: null, ...stamps });
    const r = await copyFromMongo(mongo, sql, { dryRun: false });
    expect(r.ok, report(r, { dryRun: false })).toBe(true);
    expect((await get(submissions, String(oldSubmission._id))).partnerEmail).toBeUndefined();
  });

  it("a preorder without the published field stays without it, and reads as not published", async () => {
    await mongo.collection("preordersubmissions").insertMany([
      oldSubmission,
      { ...newSubmission, resultPublishedToCustomer: false },
      { ...newSubmission, _id: new ObjectId(), seq: 3, resultPublishedToCustomer: null },
    ]);
    const r = await copyFromMongo(mongo, sql, { dryRun: false });
    expect(r.ok, report(r, { dryRun: false })).toBe(true);
    expect(await sql`SELECT result_published_to_customer AS v FROM preorder_submissions ORDER BY seq`).toMatchObject([{ v: null }, { v: false }, { v: null }]);
    expect((await get(submissions, String(oldSubmission._id))).resultPublishedToCustomer).toBe(false);
  });

  it("starts on an empty database: the copy creates the tables itself", async () => {
    await getSql().unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await seedAll();
    expect((await copyFromMongo(mongo, sql, { dryRun: true })).ok).toBe(true);
    expect((await sql`SELECT 1 FROM pg_tables WHERE schemaname = 'public'`).length).toBe(0);
    expect((await copyFromMongo(mongo, sql, { dryRun: false })).ok).toBe(true);
    expect((await get(submissions, String(oldSubmission._id))).seq).toBe(1);
    await getSql().unsafe(readFileSync(path.resolve(__dirname, "fixtures/chat-tables.sql"), "utf8"));
  });
});

it("the copy contains no code that could send a message or place an order", () => {
  const dir = path.resolve(__dirname, "..");
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/^import (?!type)[^;]*?from "([^"]+)"/gm)) {
      if (m[1].startsWith("@/")) visit(path.join(dir, `${m[1].slice(2)}.ts`));
      else if (m[1].startsWith(".")) visit(path.resolve(path.dirname(file), `${m[1]}.ts`));
      else seen.add(m[1]);
    }
  };
  visit(path.join(dir, "scripts/copy-from-mongo/index.ts"));
  const files = [...seen].map((f) => f.replace(`${dir}/`, "")).sort();
  expect(files.filter((f) => !f.startsWith("models/"))).toEqual(["lib/db.ts", "lib/schema.ts", "lib/table.ts", "mongodb", "node:crypto", "node:net", "node:util", "postgres", "scripts/copy-from-mongo/copy.ts", "scripts/copy-from-mongo/index.ts"]);
});
