import "server-only";

// lib/mk-customers.ts
//
// The local Metakocka partner directory (models/mk-customer.ts): upserts from any
// MkPartner that passes through the preorder flow, the explicit full sync, and the
// read helpers the Markets & Customers views use. Metakocka is touched ONLY by the
// sync and by per-customer refreshes — never on a page render.

import { containsPattern, getSql, jsonParam, type Sql } from "@/lib/db";
import { cleanText } from "@/lib/schema";
import { mkCustomers, mkCustomerSyncState, MK_CUSTOMER_SYNC_ID, type IMkCustomer } from "@/models/mk-customer";
import { callMetakocka, getPartnerById, mapPartnerRaw } from "@/lib/metakocka";
import { COUNTRY_RESOLVER_VERSION, countryIsoFromPartner, countryName } from "@/lib/countries";
import { normalizeIso } from "@/lib/countries-client";
import { cached } from "@/lib/auth0-cache";
import type { MkPartner } from "@/types/documents";

// ── wire shape ────────────────────────────────────────────────────────────────

// A customer is a legal person ("business") when Metakocka carries a tax / VAT id
// for it; everything else is a natural person. This is the ONE definition used by
// the filter, the badges and the counters.
export type CustomerKind = "business" | "person";

// A directory record as the MkPartner shape the portal works with — the stand-in
// when Metakocka cannot return the partner by id right now.
export function partnerFromDirectory(c: IMkCustomer): MkPartner {
  return {
    mkId: c.partnerMkId,
    countCode: c.countCode ?? undefined,
    name: c.name,
    taxId: c.taxId ?? undefined,
    emails: c.emails ?? [],
    phone: c.phone ?? undefined,
    city: c.address?.city ?? undefined,
    address: {
      street: c.address?.street ?? undefined,
      postNumber: c.address?.postNumber ?? undefined,
      city: c.address?.city ?? undefined,
      country: c.address?.countryRaw ?? undefined,
    },
    businessEntity: c.businessEntity ?? undefined,
    foreignCountry: c.foreignCountry ?? undefined,
  };
}

export function customerKind(c: { taxId?: string | null }): CustomerKind {
  return c.taxId && c.taxId.trim() ? "business" : "person";
}

export type MkCustomerView = {
  partnerMkId: string;
  countCode: string | null;
  name: string;
  kind: CustomerKind;
  taxId: string | null;
  email: string | null;
  emails: string[];
  phone: string | null;
  city: string | null;
  street: string | null;
  postNumber: string | null;
  countryRaw: string | null;
  countryIso: string | null; // effective (manual override wins)
  countryName: string;
  countrySource: "mk" | "manual" | "home-fallback" | null;
  manualGeo: { lat: number; lng: number } | null;
  mkSyncedAt: string | null;
  stale: boolean;
};

export function effectiveCountryIso(c: Pick<IMkCustomer, "countryIso" | "countryIsoManual">): string | null {
  return normalizeIso(c.countryIsoManual) ?? normalizeIso(c.countryIso) ?? null;
}

export function toMkCustomerView(c: IMkCustomer): MkCustomerView {
  const iso = effectiveCountryIso(c);
  return {
    partnerMkId: c.partnerMkId,
    countCode: c.countCode ?? null,
    name: c.name,
    kind: customerKind(c),
    taxId: c.taxId?.trim() || null,
    email: c.emails?.[0] ?? null,
    emails: c.emails ?? [],
    phone: c.phone ?? null,
    city: c.address?.city ?? null,
    street: c.address?.street ?? null,
    postNumber: c.address?.postNumber ?? null,
    countryRaw: c.address?.countryRaw ?? null,
    countryIso: iso,
    countryName: countryName(iso),
    countrySource: c.countryIsoManual ? "manual" : c.countrySource ?? null,
    manualGeo: c.manualGeo ? { lat: c.manualGeo.lat, lng: c.manualGeo.lng } : null,
    mkSyncedAt: c.mkSyncedAt ? new Date(c.mkSyncedAt).toISOString() : null,
    stale: !!c.stale,
  };
}

// ── upserts ───────────────────────────────────────────────────────────────────

function mkFields(p: MkPartner, now: Date) {
  const country = countryIsoFromPartner(p);
  return {
    countCode: p.countCode ?? null,
    name: p.name,
    emails: p.emails ?? [],
    phone: p.phone ?? null,
    taxId: p.taxId ?? null,
    businessEntity: p.businessEntity ?? null,
    foreignCountry: p.foreignCountry ?? null,
    address: {
      street: p.address?.street ?? null,
      postNumber: p.address?.postNumber ?? null,
      city: p.address?.city ?? p.city ?? null,
      countryRaw: p.address?.country ?? null,
    },
    countryIso: country.iso,
    countrySource: country.source === "manual" ? null : country.source,
    countryResolverVersion: COUNTRY_RESOLVER_VERSION,
    mkSyncedAt: now,
    lastSeenInMk: now,
    stale: false,
  };
}

// Upsert one partner's MK-derived fields; admin-owned fields (manualGeo,
// countryIsoManual) are never touched. `throttleMs` skips the write when the record
// was synced recently (portal page loads call this on every request).
export async function upsertMkCustomer(p: MkPartner, opts: { throttleMs?: number } = {}): Promise<void> {
  if (opts.throttleMs) {
    const [recent] = await getSql()`SELECT 1 FROM mk_customers WHERE partner_mk_id = ${p.mkId} AND mk_synced_at > ${new Date(Date.now() - opts.throttleMs)}`;
    if (recent) return;
  }
  await upsertPartners([p], new Date());
}

// Insert or refresh partners in one statement. `excluded` is the new row: only the
// columns Metakocka owns are taken from it.
async function upsertPartners(partners: MkPartner[], now: Date): Promise<void> {
  // A partner listed twice: the last one wins (one statement cannot write a row twice).
  const byId = new Map(partners.map((p) => [p.mkId, { partnerMkId: p.mkId, ...mkFields(p, now) }]));
  if (byId.size === 0) return;
  const sql = getSql();
  await sql`
    INSERT INTO mk_customers ${sql([...byId.values()].map((v) => mkCustomers.newRow(sql, v)))}
    ON CONFLICT (partner_mk_id) DO UPDATE SET
      count_code = excluded.count_code, name = excluded.name, emails = excluded.emails, phone = excluded.phone, tax_id = excluded.tax_id,
      business_entity = excluded.business_entity, foreign_country = excluded.foreign_country, address = excluded.address,
      country_iso = excluded.country_iso, country_source = excluded.country_source, country_resolver_version = excluded.country_resolver_version,
      mk_synced_at = excluded.mk_synced_at, last_seen_in_mk = excluded.last_seen_in_mk, stale = excluded.stale, updated_at = excluded.updated_at`;
}

async function findByPartnerId(partnerMkId: string): Promise<IMkCustomer | null> {
  const [row] = await getSql()`SELECT * FROM mk_customers WHERE partner_mk_id = ${partnerMkId}`;
  return row ? mkCustomers.fromRow(row) : null;
}

// Re-read ONE partner from Metakocka into the directory.
export async function refreshMkCustomer(partnerMkId: string): Promise<IMkCustomer | null> {
  const p = await getPartnerById(partnerMkId);
  if (!p) return null;
  await upsertMkCustomer(p);
  return findByPartnerId(partnerMkId);
}

export async function getMkCustomer(partnerMkId: string): Promise<IMkCustomer | null> {
  await ensureCountriesResolved();
  return findByPartnerId(partnerMkId);
}

// ── resolver self-heal ────────────────────────────────────────────────────────

// Rows resolved by an older lib/countries (or never stamped) get their
// countryIso recomputed from the stored raw name — the resolver learns new
// spellings over time and the directory must not keep yesterday's answer.
// Runs at most once per process (memoised promise); admin overrides untouched.
declare global {
  // eslint-disable-next-line no-var
  var _mkCountryHeal: { version: number; promise: Promise<void> } | undefined;
}

export function ensureCountriesResolved(): Promise<void> {
  if (global._mkCountryHeal?.version === COUNTRY_RESOLVER_VERSION) return global._mkCountryHeal.promise;
  const promise = reResolveCountries().then(
    (n) => {
      if (n > 0) console.info(`[mk-customers] re-resolved countries on ${n} directory rows`);
    },
    (err) => {
      console.error("[mk-customers] country re-resolve failed", err);
      global._mkCountryHeal = undefined; // try again on the next read
    },
  );
  global._mkCountryHeal = { version: COUNTRY_RESOLVER_VERSION, promise };
  return promise;
}

export async function reResolveCountries(): Promise<number> {
  const sql = getSql();
  const rows = (
    await sql`SELECT id, partner_mk_id, address, foreign_country FROM mk_customers WHERE country_resolver_version IS DISTINCT FROM ${COUNTRY_RESOLVER_VERSION}`
  ).map(mkCustomers.fromRow);
  if (rows.length === 0) return 0;
  const resolved = rows.map((r) => {
    const country = countryIsoFromPartner({
      address: { country: r.address?.countryRaw ?? undefined },
      foreignCountry: r.foreignCountry ?? undefined,
    });
    return { id: r._id, iso: country.iso, source: country.source === "manual" ? null : country.source };
  });
  await sql`
    UPDATE mk_customers c
    SET country_iso = v.iso, country_source = v.source, country_resolver_version = ${COUNTRY_RESOLVER_VERSION}, updated_at = ${new Date()}
    FROM jsonb_to_recordset(${jsonParam(sql, resolved)}) AS v (id text, iso text, source text)
    WHERE c.id = v.id`;
  return rows.length;
}

// ── full sync ─────────────────────────────────────────────────────────────────

declare global {
  // eslint-disable-next-line no-var
  var _mkCustomerSync: { running: boolean } | undefined;
}
const syncGuard = (global._mkCustomerSync ??= { running: false });

const SYNC_TIMEOUT_MS = 120_000;
const BATCH = 500;

async function fetchAllPartners(): Promise<MkPartner[]> {
  const mode = (process.env.MK_PARTNER_SYNC_MODE || "all").toLowerCase();
  if (mode !== "sharded") {
    // An empty partner_name matches every partner (documented-by-use in searchPartners).
    const res = await callMetakocka("get_partner", { partner_name: "" }, { timeoutMs: SYNC_TIMEOUT_MS });
    if (!res.ok) throw new Error(res.error);
    const list = Array.isArray(res.data.partner_list) ? (res.data.partner_list as Record<string, unknown>[]) : [];
    return list.map(mapPartnerRaw);
  }
  // Sharded fallback for very large registers: one like-query per leading character.
  const byId = new Map<string, MkPartner>();
  for (const ch of "abcdefghijklmnopqrstuvwxyz0123456789čšž") {
    const res = await callMetakocka("get_partner", { partner_name: ch }, { timeoutMs: SYNC_TIMEOUT_MS });
    if (!res.ok) throw new Error(res.error);
    const list = Array.isArray(res.data.partner_list) ? (res.data.partner_list as Record<string, unknown>[]) : [];
    for (const raw of list) {
      const p = mapPartnerRaw(raw);
      byId.set(p.mkId, p);
    }
  }
  return Array.from(byId.values());
}

export async function getSyncState() {
  const s = await mkCustomerSyncState.findById(MK_CUSTOMER_SYNC_ID);
  return {
    running: !!s?.running || syncGuard.running,
    startedAt: s?.startedAt ? new Date(s.startedAt).toISOString() : null,
    finishedAt: s?.finishedAt ? new Date(s.finishedAt).toISOString() : null,
    ok: s?.ok ?? null,
    count: s?.count ?? 0,
    error: s?.error ?? null,
  };
}

async function setSyncState(state: Record<string, unknown>): Promise<void> {
  const sql = getSql();
  await sql`
    INSERT INTO mk_customer_sync_state ${sql({ ...mkCustomerSyncState.newRow(sql, state), id: MK_CUSTOMER_SYNC_ID })}
    ON CONFLICT (id) DO UPDATE SET ${sql({ ...mkCustomerSyncState.columns(sql, mkCustomerSyncState.cast(state)), updatedAt: new Date() })}`;
}

// Start the full sync in the background (fire-and-poll). Returns false when one is
// already running in this process.
export async function startMkCustomerSync(): Promise<boolean> {
  if (syncGuard.running) return false;
  syncGuard.running = true;
  const startedAt = new Date();
  try {
    await setSyncState({ running: true, startedAt, finishedAt: null, ok: null, error: null });
  } catch (err) {
    syncGuard.running = false;
    throw err;
  }

  void (async () => {
    try {
      const partners = await fetchAllPartners();
      const now = new Date();
      for (let i = 0; i < partners.length; i += BATCH) await upsertPartners(partners.slice(i, i + BATCH), now);
      await getSql()`UPDATE mk_customers SET stale = true, updated_at = ${new Date()} WHERE last_seen_in_mk < ${now}`;
      await setSyncState({ running: false, finishedAt: new Date(), ok: true, count: partners.length, error: null });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await setSyncState({ running: false, finishedAt: new Date(), ok: false, error: msg.slice(0, 500) }).catch(() => undefined);
    } finally {
      syncGuard.running = false;
    }
  })();
  return true;
}

// ── reads ─────────────────────────────────────────────────────────────────────

export type CustomerListQuery = {
  q?: string;
  countryIso?: string | null; // "" = any, "none" = unresolved
  kind?: CustomerKind | null; // business = has a tax id, person = no tax id
  partnerMkIds?: string[]; // restrict to these ids (campaign-scoped filters)
  includeStale?: boolean;
  page?: number;
  pageSize?: number;
  skip?: number; // an explicit offset (agent API); overrides `page`
};

export async function listMkCustomers(query: CustomerListQuery): Promise<{ items: IMkCustomer[]; total: number; page: number; pageSize: number }> {
  await ensureCountriesResolved();
  const page = Math.max(1, query.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, query.pageSize ?? 50));
  const sql = getSql();
  const where = [sql`true`];
  if (!query.includeStale) where.push(sql`NOT stale`);
  if (query.partnerMkIds) where.push(sql`partner_mk_id = ANY(${query.partnerMkIds})`);
  // The effective country: the manual one wins.
  if (query.countryIso === "none") where.push(sql`coalesce(nullif(country_iso_manual, ''), nullif(country_iso, '')) IS NULL`);
  else if (query.countryIso) where.push(sql`coalesce(nullif(country_iso_manual, ''), country_iso) = ${query.countryIso.toUpperCase()}`);
  if (query.kind === "business") where.push(sql`tax_id ~ '\\S'`);
  else if (query.kind === "person") where.push(sql`(tax_id IS NULL OR tax_id !~ '\\S')`);
  const q = cleanText(query.q ?? "").trim();
  if (q) {
    const like = containsPattern(q);
    // The collation makes "č" match "Č" whatever locale the database was created with.
    where.push(sql`(name ILIKE ${like} COLLATE "pg_unicode_fast"
      OR EXISTS (SELECT 1 FROM unnest(emails) e WHERE e ILIKE ${like} COLLATE "pg_unicode_fast")
      OR address->>'city' ILIKE ${like} COLLATE "pg_unicode_fast"
      OR count_code ILIKE ${like} COLLATE "pg_unicode_fast"
      OR tax_id ILIKE ${like} COLLATE "pg_unicode_fast"
      OR partner_mk_id = ${q})`);
  }
  const filter = where.reduce((a, b) => sql`${a} AND ${b}`);
  const offset = query.skip !== undefined ? Math.max(0, query.skip) : (page - 1) * pageSize;
  const [items, [{ total }]] = await Promise.all([
    sql`SELECT * FROM mk_customers WHERE ${filter} ORDER BY name COLLATE "C", partner_mk_id COLLATE "C" LIMIT ${pageSize} OFFSET ${offset}`.then((r) => r.map(mkCustomers.fromRow)),
    sql<{ total: number }[]>`SELECT count(*)::int AS total FROM mk_customers WHERE ${filter}`,
  ]);
  return { items, total, page, pageSize };
}

export async function getMkCustomersByIds(ids: string[], sql: Sql = getSql()): Promise<Map<string, IMkCustomer>> {
  if (ids.length === 0) return new Map();
  const docs = (await sql`SELECT * FROM mk_customers WHERE partner_mk_id = ANY(${ids})`).map(mkCustomers.fromRow);
  return new Map(docs.map((d) => [d.partnerMkId, d]));
}

export type CountryKindCount = { customers: number; business: number; person: number };

// Customers per effective country (manual override wins), split by kind. Cached 60 s.
export function countMkCustomersByCountry(): Promise<Record<string, CountryKindCount>> {
  return cached("mk-customers:by-country", 60_000, async () => {
      await ensureCountriesResolved();
    const rows = await getSql()<{ iso: string | null; n: number; business: number }[]>`
      SELECT coalesce(nullif(country_iso_manual, ''), country_iso) AS iso, count(*)::int AS n, count(*) FILTER (WHERE tax_id ~ '\\S')::int AS business
      FROM mk_customers WHERE NOT stale GROUP BY 1`;
    const out: Record<string, CountryKindCount> = {};
    for (const r of rows) out[r.iso ?? "none"] = { customers: r.n, business: r.business, person: r.n - r.business };
    return out;
  });
}

export async function countMkCustomers(): Promise<number> {
  const [{ n }] = await getSql()<{ n: number }[]>`SELECT count(*)::int AS n FROM mk_customers WHERE NOT stale`;
  return n;
}

// Admin-owned fields on a directory record.
export async function updateMkCustomerManual(
  partnerMkId: string,
  patch: { manualGeo?: { lat: number; lng: number } | null; countryIsoManual?: string | null },
  by: string | null,
): Promise<IMkCustomer | null> {
  const set: Partial<IMkCustomer> = {};
  if (patch.manualGeo !== undefined) {
    set.manualGeo = patch.manualGeo ? { lat: patch.manualGeo.lat, lng: patch.manualGeo.lng, setBy: by, setAt: new Date() } : null;
  }
  if (patch.countryIsoManual !== undefined) set.countryIsoManual = normalizeIso(patch.countryIsoManual);
  if (Object.keys(set).length === 0) return findByPartnerId(partnerMkId);
  const sql = getSql();
  const [row] = await sql`
    UPDATE mk_customers SET ${sql({ ...mkCustomers.columns(sql, mkCustomers.cast(set)), updatedAt: new Date() })} WHERE partner_mk_id = ${partnerMkId} RETURNING *`;
  return row ? mkCustomers.fromRow(row) : null;
}
