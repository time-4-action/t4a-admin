// lib/db.ts — the app's own Postgres database (DATABASE_URL): connection and schema.
import { randomBytes } from "node:crypto";
import net from "node:net";
import postgres from "postgres";
import { cleanText } from "@/lib/schema";

export type Sql = postgres.Sql | postgres.TransactionSql;

// One pool per process, cached on globalThis so dev HMR reuses it. The role allows 30
// connections on the shared server.
const globalForDb = globalThis as unknown as { _t4aSql?: postgres.Sql };

export function getSql(): postgres.Sql {
  if (globalForDb._t4aSql) return globalForDb._t4aSql;
  return (globalForDb._t4aSql = connect(databaseUrl(), { max: 10 }));
}

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return url;
}

export async function closeSql(): Promise<void> {
  const sql = globalForDb._t4aSql;
  globalForDb._t4aSql = undefined;
  await sql?.end({ timeout: 5 });
}

type ConnectOptions = postgres.Options<Record<string, postgres.PostgresType>> & {
  /** Postgres ends a statement that takes longer. */
  statementSeconds?: number;
};

// A request must fail in seconds, not hang, when the database does not answer: a new
// connection gets 5 s and a statement 10 s. A server that is frozen cannot end the
// statement itself, so a connection that stays silent 5 s longer is dropped here. Unused
// connections are closed before that (idle_timeout).
export function connect(url: string, { statementSeconds = 10, ...options }: ConnectOptions = {}): postgres.Sql {
  return postgres(url, {
    idle_timeout: statementSeconds,
    connect_timeout: 5,
    backoff: () => 1, // seconds before a lost connection is tried again
    connection: { TimeZone: "UTC", statement_timeout: statementSeconds * 1000 },
    socket: (o: { host: string[]; port: number[]; path: string | false }) => openSocket(o, statementSeconds + 5),
    onnotice: () => {},
    // Columns are snake_case, everything in the code is camelCase (keys inside jsonb
    // are stored as they are).
    transform: { column: { from: postgres.toCamel, to: postgres.fromCamel } },
    types: { text: { to: 25, from: [25], serialize: (v: unknown) => cleanText(String(v)), parse: (v: string) => v } },
    ...options,
  } as postgres.Options<Record<string, postgres.PostgresType>>) as postgres.Sql;
}

function openSocket(o: { host: string[]; port: number[]; path: string | false }, silentSeconds: number): net.Socket {
  const at = o.path ? { path: o.path } : { host: o.host[0], port: o.port[0] };
  const socket = net.connect(at);
  socket.setTimeout(silentSeconds * 1000, () => {
    socket.destroy(Object.assign(new Error(`The database did not answer for ${silentSeconds} s`), { code: "ETIMEDOUT" }));
  });
  return Object.assign(socket, at);
}

/** An error for the log: code and message only. The rest can hold the values of a query. */
export function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { code } = err as { code?: unknown };
  return code ? `${code}: ${err.message}` : err.message;
}

/**
 * The connection was lost or could not be made: whether the statement ran is unknown.
 * Codes of the driver, of Node's sockets, and of a server that is going down or starting.
 */
export function connectionLost(err: unknown): boolean {
  const code = String((err as { code?: unknown } | null)?.code ?? "");
  return /^(CONNECT|CONNECTION)_|^(ECONN\w+|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)$|^57P0[123]$|^08|^53300$/.test(code);
}

const RETRY_WAITS_MS = [250, 500, 1000, 2000, 4000];

/** Run again when the connection is lost, for about 8 seconds. Only for work that may run twice. */
export async function retryLost<T>(work: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await work();
    } catch (err) {
      if (!connectionLost(err) || i === RETRY_WAITS_MS.length) throw err;
      await new Promise((r) => setTimeout(r, RETRY_WAITS_MS[i]));
    }
  }
}

/**
 * A transaction that is done exactly once, also when the connection is lost. When that
 * happens during COMMIT nobody was told how it ended: Postgres is asked, and only a
 * transaction that was not committed runs again.
 */
export async function transactOnce<T>(work: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  let sent: { xid: string; result: T } | null = null;
  return retryLost(async () => {
    if (sent) {
      const [{ status }] = await getSql()<{ status: string }[]>`SELECT pg_xact_status(${sent.xid}::xid8) AS status`;
      if (status === "committed") return sent.result;
      // The server has not noticed yet that the connection is gone.
      if (status === "in progress") throw Object.assign(new Error("The transaction has not ended yet"), { code: "CONNECTION_LOST" });
      sent = null;
    }
    return (await getSql().begin(async (tx) => {
      const result = await work(tx);
      const [{ xid }] = await tx<{ xid: string }[]>`SELECT pg_current_xact_id()::text AS xid`;
      sent = { xid, result };
      return result;
    })) as T;
  });
}

/** A value for a json / jsonb column; null and undefined become SQL NULL. */
export function jsonParam(sql: Sql, value: unknown, type: "json" | "jsonb" = "jsonb") {
  if (value == null) return null;
  const s = JSON.stringify(value, (_k, v) => (typeof v === "string" ? cleanText(v) : v));
  return type === "json" ? sql`${s}::text::json` : sql`${s}::text::jsonb`;
}

/** A new id: 24 hex characters starting with the time, like every id already stored. */
export function newId(): string {
  return Math.floor(Date.now() / 1000).toString(16).padStart(8, "0") + randomBytes(8).toString("hex");
}

/** The id in its stored form, or null when it cannot be one. */
export function toId(id: unknown): string | null {
  return typeof id === "string" && /^[0-9a-f]{24}$/i.test(id) ? id.toLowerCase() : null;
}

/** An ILIKE pattern matching `q` anywhere, literally. */
export function containsPattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, "\\$&")}%`;
}

// Schema migrations, applied in order at boot (instrumentation.ts). Append new ones;
// never edit one that has shipped.
const MIGRATIONS: string[] = [
  /* 1: initial schema, moved from MongoDB */ `
  -- 'copied': the last copy from MongoDB. 'in_use': the app has started on this database,
  -- so the copy must not touch it any more.
  CREATE TABLE data_move (
    event text PRIMARY KEY,
    at    timestamptz NOT NULL
  );

  CREATE TABLE builder_presets (
    id            text PRIMARY KEY,
    user_id       text NOT NULL,
    user_email    text,
    user_name     text,
    builder       text NOT NULL,
    name          text NOT NULL,
    -- json, not jsonb: the builder compares the text of a saved config with the open
    -- one to show "unsaved changes", so the key order has to survive.
    config        json,
    version_label text,
    updated_by    jsonb,
    notes         jsonb NOT NULL DEFAULT '[]',
    versions      json NOT NULL DEFAULT '[]',
    created_at    timestamptz NOT NULL,
    updated_at    timestamptz NOT NULL
  );
  CREATE INDEX builder_presets_builder_idx ON builder_presets (builder, updated_at DESC);

  CREATE TABLE mk_customers (
    id                       text PRIMARY KEY,
    partner_mk_id            text NOT NULL UNIQUE,
    count_code               text,
    name                     text NOT NULL,
    emails                   text[] NOT NULL DEFAULT '{}',
    phone                    text,
    tax_id                   text,
    business_entity          boolean,
    foreign_country          boolean,
    address                  jsonb NOT NULL DEFAULT '{}',
    country_iso              text,
    country_source           text,
    country_resolver_version integer,
    country_iso_manual       text,
    manual_geo               jsonb,
    mk_synced_at             timestamptz NOT NULL,
    last_seen_in_mk          timestamptz NOT NULL,
    stale                    boolean NOT NULL DEFAULT false,
    created_at               timestamptz NOT NULL,
    updated_at               timestamptz NOT NULL
  );
  CREATE INDEX mk_customers_name_idx ON mk_customers (name COLLATE "C", partner_mk_id COLLATE "C");

  CREATE TABLE mk_customer_sync_state (
    id          text PRIMARY KEY,
    running     boolean NOT NULL DEFAULT false,
    started_at  timestamptz,
    finished_at timestamptz,
    ok          boolean,
    count       integer NOT NULL DEFAULT 0,
    error       text,
    created_at  timestamptz NOT NULL,
    updated_at  timestamptz NOT NULL
  );

  CREATE TABLE portal_agents (
    id            text PRIMARY KEY,
    partner_mk_id text NOT NULL UNIQUE,
    partner_name  text NOT NULL,
    clients       jsonb NOT NULL DEFAULT '[]',
    note          text,
    created_by    text,
    updated_by    text,
    created_at    timestamptz NOT NULL,
    updated_at    timestamptz NOT NULL
  );

  CREATE TABLE vat_settings (
    id            text PRIMARY KEY,
    key           text NOT NULL UNIQUE,
    rates         jsonb NOT NULL DEFAULT '[]',
    fallback_rate double precision,
    tax_codes     jsonb NOT NULL DEFAULT '[]',
    updated_by    text,
    created_at    timestamptz NOT NULL,
    updated_at    timestamptz NOT NULL
  );

  CREATE TABLE preorder_campaigns (
    id                       text PRIMARY KEY,
    title                    text NOT NULL,
    season                   text,
    currency                 text NOT NULL,
    status                   text NOT NULL CHECK (status IN ('draft', 'open', 'closed')),
    deadline                 timestamptz,
    rrp_pricelist            text,
    partner_pricelist        text,
    share_token              text,
    tabs                     jsonb NOT NULL DEFAULT '[]',
    markets                  jsonb NOT NULL DEFAULT '[]',
    customer_rules           jsonb NOT NULL DEFAULT '[]',
    price_books              jsonb NOT NULL DEFAULT '[]',
    vat_overrides            jsonb NOT NULL DEFAULT '[]',
    allow_multiple_preorders boolean NOT NULL DEFAULT false,
    created_by               text,
    created_at               timestamptz NOT NULL,
    updated_at               timestamptz NOT NULL
  );
  CREATE INDEX preorder_campaigns_share_token_idx ON preorder_campaigns (share_token);

  -- campaign_id has no foreign key: a preorder can outlive its campaign (the customer
  -- list shows "Deleted campaign").
  CREATE TABLE preorder_access (
    id            text PRIMARY KEY,
    campaign_id   text NOT NULL,
    partner_mk_id text NOT NULL,
    partner_name  text NOT NULL,
    partner_email text,
    granted_at    timestamptz,
    created_at    timestamptz NOT NULL,
    updated_at    timestamptz NOT NULL,
    UNIQUE (campaign_id, partner_mk_id)
  );
  CREATE INDEX preorder_access_partner_idx ON preorder_access (partner_mk_id);

  CREATE TABLE preorder_submissions (
    id                           text PRIMARY KEY,
    campaign_id                  text NOT NULL,
    partner_mk_id                text NOT NULL,
    seq                          integer NOT NULL DEFAULT 1,
    partner_name                 text NOT NULL,
    partner_email                text,
    status                       text NOT NULL CHECK (status IN ('draft', 'submitted', 'confirmed', 'closed')),
    terms                        jsonb NOT NULL DEFAULT '{}',
    lines                        jsonb NOT NULL DEFAULT '[]',
    totals                       jsonb NOT NULL DEFAULT '{}',
    confirmed_totals             jsonb NOT NULL DEFAULT '{}',
    submitted_at                 timestamptz,
    first_submitted_at           timestamptz,
    submit_revision              integer NOT NULL DEFAULT 0,
    submit_source                text,
    submitted_by                 text,
    unlock_request_note          text,
    unlock_requested_at          timestamptz,
    mk_sales_order               jsonb,
    mk_order                     jsonb,
    mk_sales_order_history       jsonb NOT NULL DEFAULT '[]',
    result_published_to_customer boolean DEFAULT false, -- NULL: from before the field existed
    result_published_at          timestamptz,
    result_published_by          text,
    published_hash               text,
    snapshot                     jsonb,
    created_at                   timestamptz NOT NULL,
    updated_at                   timestamptz NOT NULL,
    -- One row per preorder slot: two tabs submitting at once meet here.
    UNIQUE (campaign_id, partner_mk_id, seq)
  );
  CREATE INDEX preorder_submissions_partner_idx ON preorder_submissions (partner_mk_id);
  CREATE INDEX preorder_submissions_mk_order_idx ON preorder_submissions ((mk_sales_order->>'mkId'));
  `,

  /* 2: the fill form that last wrote a preorder (lib/preorder-submit.ts) */ `
  ALTER TABLE preorder_submissions ADD COLUMN form_key text;
  CREATE UNIQUE INDEX preorder_submissions_form_key_idx ON preorder_submissions (campaign_id, partner_mk_id, form_key);
  `,
];

// Bring the schema up to date. Safe when two processes boot at once: the second waits
// for the lock and finds nothing left to do.
export async function migrate(url = databaseUrl()): Promise<number> {
  // On a connection of its own: a migration, or the wait for another server's, may take long.
  const sql = connect(url, { max: 1, statementSeconds: 300 });
  try {
    return (await sql.begin(async (tx) => {
      const applied = await applyMigrations(tx);
      await tx`INSERT INTO data_move (event, at) VALUES ('in_use', now()) ON CONFLICT DO NOTHING`;
      await noteRunning(tx);
      return applied;
    })) as number;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** A sign of life for the copy script, which must not overwrite the data of a running app. */
export async function noteRunning(sql: Sql = getSql()): Promise<void> {
  await sql`INSERT INTO data_move (event, at) VALUES ('seen', now()) ON CONFLICT (event) DO UPDATE SET at = excluded.at`;
}

/** Called once, after migrate(). */
export function keepNotingRunning(): void {
  setInterval(() => void noteRunning().catch((err) => console.error("[db] sign of life not written:", errorText(err))), 60_000).unref();
}

/** The migrations inside a transaction the caller holds; returns how many were applied. */
export async function applyMigrations(tx: postgres.TransactionSql): Promise<number> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('t4a-admin-migrate'))`;
  await tx`CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
  const [{ version }] = await tx<{ version: number }[]>`SELECT coalesce(max(version), 0)::int AS version FROM schema_migrations`;
  for (let v = version; v < MIGRATIONS.length; v++) {
    await tx.unsafe(MIGRATIONS[v]);
    await tx`INSERT INTO schema_migrations (version) VALUES (${v + 1})`;
  }
  return MIGRATIONS.length - version;
}
