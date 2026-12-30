// Real Postgres for the integration tests. Every test file gets a database of its own on
// the server in TEST_DATABASE_URL (README: Tests), with the app's migrations applied and
// the chat app's tables from tests/fixtures/chat-tables.sql — t4a-chat owns those, so the
// app's own migrations must not create them.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { closeSql, getSql, migrate, type Sql } from "@/lib/db";
import { closeChatSql } from "@/lib/chat-db";
import type { defineTable } from "@/lib/table";

const SERVER = process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres";

let name = "";
let admin: postgres.Sql | null = null;

/** A new empty database; the returned URL points at it. */
export async function createDatabase(prefix = "t4a_admin_test"): Promise<string> {
  admin ??= postgres(SERVER, { max: 1, onnotice: () => {} });
  const db = `${prefix}_${randomBytes(6).toString("hex")}`;
  await admin.unsafe(`CREATE DATABASE ${db}`);
  const url = new URL(SERVER);
  url.pathname = `/${db}`;
  return url.href;
}

export async function dropDatabase(url: string): Promise<void> {
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
}

export async function startDb(): Promise<void> {
  const url = await createDatabase();
  name = url;
  process.env.DATABASE_URL = url;
  process.env.CHAT_DATABASE_URL = url;
  await migrate();
  await getSql().unsafe(readFileSync(path.resolve(__dirname, "../fixtures/chat-tables.sql"), "utf8"));
}

export async function stopDb(): Promise<void> {
  await closeChatSql();
  await closeSql();
  if (name) await dropDatabase(name);
  await admin?.end();
  admin = null;
}

export async function clearDb(): Promise<void> {
  const sql = getSql();
  const tables = await sql<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`;
  await sql.unsafe(`TRUNCATE ${tables.map((t) => t.tablename).join(", ")}`);
}

// ── rows, for seeding and checking ────────────────────────────────────────────

type Table<T extends { _id: string }> = Pick<ReturnType<typeof defineTable<T>>, "name" | "fromRow" | "insert" | "findById" | "columns" | "cast">;
type Where = Record<string, string | number | boolean>;

function match(sql: Sql, where: Where) {
  return Object.entries(where).reduce((a, [k, v]) => sql`${a} AND ${sql(k)} = ${v}`, sql`true`);
}

export async function create<T extends { _id: string }>(table: Table<T>, data: object): Promise<T> {
  return table.insert(data as Record<string, unknown>);
}

export async function find<T extends { _id: string }>(table: Table<T>, where: Where = {}): Promise<T[]> {
  const sql = getSql();
  return (await sql`SELECT * FROM ${sql(table.name)} WHERE ${match(sql, where)} ORDER BY created_at, id`).map(table.fromRow);
}

/** Exactly the row meant by the test: throws when it is not there. */
export async function get<T extends { _id: string }>(table: Table<T>, where: string | Where): Promise<T> {
  const [doc] = await find(table, typeof where === "string" ? { id: where } : where);
  if (!doc) throw new Error(`no row in ${table.name} for ${JSON.stringify(where)}`);
  return doc;
}

export async function count<T extends { _id: string }>(table: Table<T>, where: Where = {}): Promise<number> {
  return (await find(table, where)).length;
}

/** Put a row into a state the app would only reach through time or a failure. */
export async function patchRow<T extends { _id: string }>(table: Table<T>, id: string, change: (doc: NoInfer<T>) => Partial<NoInfer<T>>): Promise<void> {
  const sql = getSql();
  const set = table.columns(sql, table.cast(change(await get(table, id)) as Record<string, unknown>));
  await sql`UPDATE ${sql(table.name)} SET ${sql(set)} WHERE id = ${id}`;
}
