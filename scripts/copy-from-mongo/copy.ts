// The one-time copy of this app's data from MongoDB to Postgres (docs/deployment.md).
//
// It only reads the old database and writes the new one: it imports the record schemas
// and nothing else of the app, so it cannot send a message or reach Metakocka or Auth0.
//
//   • Everything happens in ONE Postgres transaction. A dry run does all of it, checks
//     included, and rolls back. A real run commits only when every document arrived.
//   • Every run makes Postgres equal to MongoDB: it empties the tables and fills them
//     again. So copy once while the old app runs, and again after stopping it.
//   • It refuses when that would undo work: once the app has started on this database, or
//     when there are rows it did not copy. `overwrite` runs it all the same, but never
//     while the app is running there.
//   • Records are read the way the app read them: old documents get the defaults of
//     fields added later (a preorder without `seq` is preorder 1). What that changes or
//     leaves out is listed by field, with the ids of the documents.
import { isDeepStrictEqual } from "node:util";
import type { Db, Document } from "mongodb";
import type postgres from "postgres";
import { applyMigrations, connectionLost, errorText } from "@/lib/db";
import { castFields, type Fields, type Issue } from "@/lib/schema";
import { builderPresets } from "@/models/builder-preset";
import { mkCustomers, mkCustomerSyncState } from "@/models/mk-customer";
import { portalAgents } from "@/models/portal-agent";
import { accessGrants } from "@/models/preorder-access";
import { campaigns } from "@/models/preorder-campaign";
import { submissions } from "@/models/preorder-submission";
import { vatSettings } from "@/models/vat-settings";

type Row = Record<string, unknown>;
type AnyTable = {
  name: string;
  fields: Fields;
  columns: (sql: postgres.TransactionSql, values: Row) => Row;
  fromRow: (row: Row) => object;
};

// Mongo collection → table.
export const COLLECTIONS: [string, AnyTable][] = (
  [
    ["preordercampaigns", campaigns],
    ["preordersubmissions", submissions],
    ["preorderaccesses", accessGrants],
    ["mkcustomers", mkCustomers],
    ["mkcustomersyncstates", mkCustomerSyncState],
    ["portalagents", portalAgents],
    ["builderpresets", builderPresets],
    ["vatsettings", vatSettings],
  ] as const
).map(([c, t]) => [c, t as unknown as AnyTable]);

// In the same Mongo database, but t4a-chat's to move.
const CHAT_COLLECTIONS = ["conversations", "userusages", "userlimits"];

// Columns that cannot be NULL and have no default: what a document without the field gets.
const EMPTY_TEXT = new Set(["title", "name", "partnerName", "builder", "userId", "currency"]);
const DATES_FROM_UPDATED = new Set(["mkSyncedAt", "lastSeenInMk"]);

// Read as false when missing, but stored as missing: showing or hiding the orders of a whole
// campaign takes the preorders where this is false or true, never one without the field.
// Its first edit in the app stores the false. A null counts as missing.
const STAYS_UNSET = ["resultPublishedToCustomer"];

export type CollectionResult = {
  collection: string;
  table: string;
  documents: number; // in Mongo
  rows: number; // of those, now in Postgres
  rejected: { id: string; reason: string }[]; // could not be stored
  different: string[]; // read back differently than sent
  notes: Map<string, string[]>; // "field: problem" → document ids
};
export type CopyResult = { ok: boolean; collections: CollectionResult[]; otherCollections: { name: string; documents: number; chat: boolean }[] };

class Rollback extends Error {}

export async function copyFromMongo(mongo: Db, sql: postgres.Sql, o: { dryRun: boolean; overwrite?: boolean }): Promise<CopyResult> {
  let result: CopyResult | null = null;
  try {
    await sql.begin(async (tx) => {
      await applyMigrations(tx);
      const reason = o.overwrite ? null : await inUse(tx);
      if (reason) throw new Error(`${reason}. Copying would undo what was done there; see --overwrite`);
      await refuseWhileRunning(tx);
      const collections: CollectionResult[] = [];
      for (const [collection, table] of COLLECTIONS) collections.push(await copyCollection(mongo, tx, collection, table));
      const known = new Set(COLLECTIONS.map(([c]) => c));
      const others = (await mongo.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !known.has(n) && !n.startsWith("system."));
      result = {
        ok: collections.every((c) => c.rows === c.documents && !c.rejected.length && !c.different.length),
        collections,
        otherCollections: await Promise.all(
          others.sort().map(async (name) => ({ name, documents: await mongo.collection(name).countDocuments(), chat: CHAT_COLLECTIONS.includes(name) })),
        ),
      };
      if (o.dryRun || !result.ok) throw new Rollback();
      await tx`DELETE FROM data_move`;
      await tx`INSERT INTO data_move (event, at) VALUES ('copied', now())`;
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  return result!;
}

// The app gives a sign of life every minute (lib/db.ts).
async function refuseWhileRunning(tx: postgres.TransactionSql): Promise<void> {
  const [seen] = await tx<{ seconds: number }[]>`
    SELECT extract(epoch FROM now() - at)::int AS seconds FROM data_move WHERE event = 'seen' AND at > now() - interval '3 minutes'`;
  if (seen) throw new Error(`The app ran on this database ${seen.seconds} s ago. Stop it and try again 3 minutes later`);
}

async function inUse(tx: postgres.TransactionSql): Promise<string | null> {
  const events = (await tx<{ event: string }[]>`SELECT event FROM data_move`).map((x) => x.event);
  if (events.includes("in_use")) return "The app has already started on this database";
  if (events.includes("copied")) return null;
  for (const [, table] of COLLECTIONS) {
    if ((await tx`SELECT 1 FROM ${tx(table.name)} LIMIT 1`).length) return `${table.name} has rows this script did not copy`;
  }
  return null;
}

async function copyCollection(mongo: Db, tx: postgres.TransactionSql, collection: string, table: AnyTable): Promise<CollectionResult> {
  const r: CollectionResult = {
    collection, table: table.name, documents: 0, rows: 0, rejected: [], different: [], notes: new Map(),
  };
  const ids: string[] = [];
  await tx`DELETE FROM ${tx(table.name)}`;
  const batch: Item[] = [];
  for await (const doc of mongo.collection(collection).find({}).sort({ _id: 1 })) {
    r.documents++;
    const id = String(doc._id);
    ids.push(id);
    const { values, problems } = toValues(table.fields, doc);
    const unset = STAYS_UNSET.filter((k) => k in table.fields && doc[k] == null);
    for (const k of unset) values[k] = false;
    for (const p of problems) r.notes.set(p, [...(r.notes.get(p) ?? []), id]);
    batch.push({ id, values, unset });
    if (batch.length === BATCH) await writeBatch(tx, table, batch.splice(0), r);
  }
  await writeBatch(tx, table, batch, r);
  // Counted again on both sides, not taken from the loop.
  r.documents = await mongo.collection(collection).countDocuments();
  const [{ n }] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM ${tx(table.name)} WHERE id = ANY(${ids})`;
  r.rows = n;
  return r;
}

type Item = { id: string; values: Row; unset: string[] };
const BATCH = 100;

// One savepoint for the batch: each one holds a lock until the end of the transaction, and
// the lock table is shared by every database on the server. A document that cannot be
// stored must not end the run: the batch is rolled back and written again without it.
async function writeBatch(tx: postgres.TransactionSql, table: AnyTable, batch: Item[], r: CollectionResult): Promise<void> {
  let items = batch;
  while (items.length) {
    let current: Item | null = null;
    try {
      const different = await tx.savepoint(async (sp) => {
        const ids: string[] = [];
        for (current of items) if (!(await write(sp, table, current))) ids.push(current.id);
        return ids;
      });
      r.different.push(...different);
      return;
    } catch (err) {
      const failed = current as Item | null;
      if (!failed || connectionLost(err)) throw err;
      r.rejected.push({ id: failed.id, reason: errorText(err) });
      items = items.filter((x) => x !== failed);
    }
  }
}

/** False when the row reads back differently than it was sent. */
async function write(tx: postgres.TransactionSql, table: AnyTable, { id, values, unset }: Item): Promise<boolean> {
  const all = Object.fromEntries([...Object.keys(table.fields), "createdAt", "updatedAt"].map((k) => [k, unset.includes(k) ? null : (values[k] ?? null)]));
  const [row] = await tx`INSERT INTO ${tx(table.name)} ${tx({ id, ...table.columns(tx, all) } as never)} RETURNING *`;
  const { _id, ...stored } = table.fromRow(row) as { _id: string };
  void _id;
  // Key order does not matter, and a null in a column of its own is read as an absent field.
  const plain = (v: object) => Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(v))).filter(([, x]) => x !== null));
  return isDeepStrictEqual(plain(stored), plain(values));
}

/** A document as the app reads it, and what was odd about it. */
function toValues(fields: Fields, doc: Document): { values: Row; problems: string[] } {
  const { _id, __v, createdAt, updatedAt, ...raw } = doc;
  void __v;
  const issues: Issue[] = [];
  const values = castFields(fields, raw, "", issues);
  const problems = new Set(
    issues.map((i) => {
      const field = i.path.replace(/\[\d+\]/g, "[]");
      if (i.problem === "unknown field") return `${field}: not a field of the app, left out`;
      if (i.problem === "wrong type") return `${field}: a ${Array.isArray(i.value) ? "list" : typeof i.value} the app cannot read, replaced by the default`;
      return i.problem === "missing" ? `${field}: missing` : `${field}: value ${i.problem}, copied as it is`;
    }),
  );
  const date = (v: unknown) => (v instanceof Date && !Number.isNaN(v.getTime()) ? v : null);
  const born = typeof _id?.getTimestamp === "function" ? (_id.getTimestamp() as Date) : new Date(0);
  if (!date(createdAt)) problems.add("createdAt: missing, taken from the id");
  if (!date(updatedAt)) problems.add("updatedAt: missing, taken from createdAt");
  values.createdAt = date(createdAt) ?? born;
  values.updatedAt = date(updatedAt) ?? values.createdAt;
  datesOfTheDocument(values, raw, values.createdAt as Date, "", problems);
  for (const k of Object.keys(fields)) {
    if (values[k] != null) continue;
    if (EMPTY_TEXT.has(k)) values[k] = "";
    if (DATES_FROM_UPDATED.has(k)) values[k] = values.updatedAt;
  }
  return { values, problems: [...problems] };
}

// Some dates default to "now" (when access was granted, a client or note was added). For
// an old record that would be the time of the copy: use the document's own date.
function datesOfTheDocument(values: Row, raw: Row, created: Date, path: string, problems: Set<string>) {
  for (const [k, v] of Object.entries(values)) {
    const was = raw?.[k];
    const at = Array.isArray(values) ? `${path}[]` : path ? `${path}.${k}` : k;
    if (v instanceof Date) {
      if (was != null || at === "createdAt" || at === "updatedAt") continue;
      values[k] = created;
      problems.add(`${at}: missing, taken from createdAt`);
    } else if (v && typeof v === "object") datesOfTheDocument(v as Row, was as Row, created, at, problems);
  }
}

export function report(r: CopyResult, o: { dryRun: boolean }): string {
  const out: string[] = [];
  const some = (ids: string[]) => `${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ` and ${ids.length - 5} more` : ""}`;
  out.push(`${"collection".padEnd(22)}${"table".padEnd(26)}${"mongo".padStart(7)}${"postgres".padStart(10)}`);
  for (const c of r.collections) {
    out.push(`${c.collection.padEnd(22)}${c.table.padEnd(26)}${String(c.documents).padStart(7)}${String(c.rows).padStart(10)}${c.rows === c.documents ? "" : "   MISMATCH"}`);
    for (const x of c.rejected) out.push(`    NOT STORED ${x.id}: ${x.reason}`);
    if (c.different.length) out.push(`    READS BACK DIFFERENTLY: ${some(c.different)}`);
    for (const [problem, ids] of c.notes) out.push(`    ${problem} (${ids.length}: ${some(ids)})`);
  }
  for (const c of r.otherCollections) out.push(`${c.name.padEnd(22)}${(c.chat ? "not copied: t4a-chat moves it" : "not copied: not this app's").padEnd(26)}${String(c.documents).padStart(7)}`);
  out.push("");
  const odd = r.collections.reduce((n, c) => n + c.notes.size, 0);
  if (odd) out.push(`${odd} kinds of odd fields are listed above: read them before going live.`);
  if (!r.ok) out.push("FAILED: nothing was written. Fix what is listed above and run it again.");
  else out.push(o.dryRun ? "OK. Dry run: nothing was written." : "OK. Every document is in Postgres.");
  return out.join("\n");
}
