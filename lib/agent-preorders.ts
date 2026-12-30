import "server-only";

// lib/agent-preorders.ts
//
// Read models of the Preorder module for the agent API (/api/agent/preorders/*).
// Built on the same mappers as the admin UI (lib/preorder.ts: marketView,
// customerRuleView, toSubmissionView, snapshotView, totalsView) so the numbers
// match what an admin sees. Database only — never calls Metakocka. Never exposes the
// campaign `shareToken` (every view below is built field by field).

import { containsPattern, getSql } from "@/lib/db";
import { cleanText } from "@/lib/schema";
import {
  findCampaign,
  findSubmission,
  customerRuleView,
  iso,
  marketView,
  toCampaignView,
  toId,
  toSubmissionView,
  totalsView,
} from "@/lib/preorder";
import { campaigns, type IPreorderCampaign } from "@/models/preorder-campaign";
import { submissions, type IPreorderSubmission } from "@/models/preorder-submission";
import { isOrderCustomerVisible, submissionStage, type MkOrderState, type SubmissionStatus } from "@/types/preorder";
import type { Paging } from "@/lib/agent-api";

const CAMPAIGN_STATUSES = ["draft", "open", "closed"] as const;
const SUBMISSION_STATUSES: SubmissionStatus[] = ["draft", "submitted", "confirmed", "closed"];
// `legacy` = a hand-pushed order (reference, no sync state); `none` = no order at all.
export const MK_STATE_FILTERS = ["pending", "created", "failed", "legacy", "none"] as const;

const round2 = (n: number) => Math.round(n * 100) / 100;

// ── campaigns ────────────────────────────────────────────────────────────────

export type AgentCampaignCounts = {
  draft: number;
  submitted: number;
  confirmed: number;
  closed: number;
  mkCreated: number; // a Metakocka sales order exists (registered or legacy)
  mkFailed: number; // registration failed (retryable)
  published: number; // the MK order is visible to the customer
};

export type AgentCampaign = {
  id: string;
  title: string;
  season: string | null;
  status: string;
  currency: string;
  deadline: string | null;
  rrpPricelist: string | null;
  partnerPricelist: string | null;
  marketCount: number;
  customerRuleCount: number;
  tabCount: number;
  rowCount: number;
  submissionCount: number;
  counts: AgentCampaignCounts;
  totalNet: number; // Σ net of submitted + confirmed submissions, in `currency`
  createdAt: string | null;
  updatedAt: string | null;
};

function emptyCounts(): AgentCampaignCounts {
  return { draft: 0, submitted: 0, confirmed: 0, closed: 0, mkCreated: 0, mkFailed: 0, published: 0 };
}

async function campaignStats(ids: string[]): Promise<Map<string, { counts: AgentCampaignCounts; totalNet: number; n: number }>> {
  const out = new Map<string, { counts: AgentCampaignCounts; totalNet: number; n: number }>();
  if (ids.length === 0) return out;
  const rows = await getSql()`
    SELECT id, campaign_id, status, mk_order, mk_sales_order, result_published_to_customer, totals FROM preorder_submissions WHERE campaign_id = ANY(${ids})`;
  const subs = rows.map(submissions.fromRow);
  for (const s of subs) {
    const key = s.campaignId;
    const e = out.get(key) ?? { counts: emptyCounts(), totalNet: 0, n: 0 };
    e.n += 1;
    if (s.status in e.counts) e.counts[s.status as SubmissionStatus] += 1;
    const facts = {
      status: s.status,
      mkOrder: s.mkOrder?.state ? { state: s.mkOrder.state, buyerOrder: "", attempts: 0, lockedAt: s.mkOrder.lockedAt?.toISOString() ?? null } : null,
      mkSalesOrder: s.mkSalesOrder?.mkId ? { mkId: s.mkSalesOrder.mkId, countCode: "" } : null,
      resultPublishedToCustomer: !!s.resultPublishedToCustomer,
    };
    const stage = submissionStage(facts);
    if (stage === "registered" || stage === "published") e.counts.mkCreated += 1;
    if (stage === "registration-failed") e.counts.mkFailed += 1;
    if (isOrderCustomerVisible(facts)) e.counts.published += 1;
    if (s.status === "submitted" || s.status === "confirmed") e.totalNet += (totalsView(s.totals).net ?? 0);
    out.set(key, e);
  }
  for (const e of out.values()) e.totalNet = round2(e.totalNet);
  return out;
}

function countRows(doc: IPreorderCampaign): number {
  let n = 0;
  for (const t of doc.tabs ?? []) for (const g of t.groups ?? []) n += g.rows?.length ?? 0;
  return n;
}

function toAgentCampaign(doc: IPreorderCampaign, stats?: { counts: AgentCampaignCounts; totalNet: number; n: number }): AgentCampaign {
  return {
    id: doc._id,
    title: doc.title,
    season: doc.season ?? null,
    status: doc.status,
    currency: doc.currency,
    deadline: iso(doc.deadline),
    rrpPricelist: doc.rrpPricelist ?? null,
    partnerPricelist: doc.partnerPricelist ?? null,
    marketCount: doc.markets?.length ?? 0,
    customerRuleCount: doc.customerRules?.length ?? 0,
    tabCount: doc.tabs?.length ?? 0,
    rowCount: countRows(doc),
    submissionCount: stats?.n ?? 0,
    counts: stats?.counts ?? emptyCounts(),
    totalNet: stats?.totalNet ?? 0,
    createdAt: iso(doc.createdAt),
    updatedAt: iso(doc.updatedAt),
  };
}

export async function listAgentCampaigns(query: { status?: string | null }, paging: Paging) {
  const sql = getSql();
  const filter = query.status && (CAMPAIGN_STATUSES as readonly string[]).includes(query.status) ? sql`status = ${query.status}` : sql`true`;
  const [docs, [{ total }]] = await Promise.all([
    sql`SELECT * FROM preorder_campaigns WHERE ${filter} ORDER BY updated_at DESC, id DESC LIMIT ${paging.limit} OFFSET ${paging.skip}`.then((r) => r.map(campaigns.fromRow)),
    sql<{ total: number }[]>`SELECT count(*)::int AS total FROM preorder_campaigns WHERE ${filter}`,
  ]);
  const stats = await campaignStats(docs.map((d) => d._id));
  return { total, items: docs.map((d) => toAgentCampaign(d, stats.get(d._id))) };
}

export async function getAgentCampaign(id: string) {
  const doc = await findCampaign(id);
  if (!doc) return null;
  const stats = await campaignStats([doc._id]);
  return {
    campaign: toAgentCampaign(doc, stats.get(doc._id)),
    tabs: (doc.tabs ?? []).map((t) => ({
      id: t.id,
      name: t.name,
      groupCount: t.groups?.length ?? 0,
      rowCount: (t.groups ?? []).reduce((n, g) => n + (g.rows?.length ?? 0), 0),
      tiers: (t.tiers ?? []).map((x) => ({ name: x.name, minAmount: x.minAmount, discountPct: x.discountPct })),
    })),
    markets: (doc.markets ?? []).map(marketView).map((m) => ({ id: m.id, name: m.name, countries: m.countries, kinds: m.kinds, config: m.config })),
    customerRules: (doc.customerRules ?? []).map(customerRuleView).map((r) => ({
      partnerMkId: r.partnerMkId,
      partnerName: r.partnerName,
      marketId: r.marketId,
      countryIso: r.countryIso,
      config: r.config,
      note: r.note,
      updatedAt: r.updatedAt,
    })),
    vatOverrides: (doc.vatOverrides ?? []).map((o) => ({ iso: o.iso, rate: o.rate })),
    priceBooks: (doc.priceBooks ?? []).map((b) => ({
      pricelist: b.pricelist,
      currency: b.currency ?? null,
      fetchedAt: iso(b.fetchedAt),
      entryCount: b.entries?.length ?? 0,
      missing: b.missing ?? 0,
    })),
  };
}

// ── submissions ──────────────────────────────────────────────────────────────

export type AgentSubmissionQuery = {
  campaignId?: string | null;
  partnerMkId?: string | null;
  q?: string | null;
  status?: string | null;
  mkState?: string | null;
};

function submissionFilter(query: AgentSubmissionQuery) {
  const sql = getSql();
  const where = [sql`true`];
  if (query.campaignId) {
    const id = toId(query.campaignId);
    if (!id) return null; // an invalid id matches nothing
    where.push(sql`campaign_id = ${id}`);
  }
  if (query.partnerMkId) where.push(sql`partner_mk_id = ${query.partnerMkId}`);
  if (query.status && SUBMISSION_STATUSES.includes(query.status as SubmissionStatus)) where.push(sql`status = ${query.status}`);
  const q = cleanText(query.q ?? "").trim();
  if (q) {
    const like = containsPattern(q);
    where.push(sql`(partner_name ILIKE ${like} COLLATE "pg_unicode_fast" OR partner_email ILIKE ${like} COLLATE "pg_unicode_fast")`);
  }
  const noState = sql`mk_order->>'state' IS NULL`;
  const orderId = sql`nullif(mk_sales_order->>'mkId', '')`;
  switch (query.mkState) {
    case "pending":
    case "created":
    case "failed":
      where.push(sql`mk_order->>'state' = ${query.mkState satisfies MkOrderState}`);
      break;
    case "legacy":
      where.push(sql`${orderId} IS NOT NULL AND ${noState}`);
      break;
    case "none":
      where.push(sql`${orderId} IS NULL AND ${noState}`);
      break;
  }
  return where.reduce((a, b) => sql`${a} AND ${b}`);
}

function toAgentSubmission(doc: IPreorderSubmission, campaign: { title: string; currency: string } | null) {
  const v = toSubmissionView(doc);
  return {
    id: v.id,
    campaignId: v.campaignId,
    campaignTitle: campaign?.title ?? null,
    partnerMkId: v.partnerMkId,
    partnerName: v.partnerName,
    partnerEmail: v.partnerEmail ?? null,
    status: v.status,
    stage: v.stage ?? null,
    currency: v.snapshot?.currency ?? campaign?.currency ?? null,
    totals: v.totals,
    countryIso: v.snapshot?.countryIso ?? null,
    marketName: v.snapshot?.market?.name ?? null,
    submittedAt: v.submittedAt ?? null,
    firstSubmittedAt: v.firstSubmittedAt ?? null,
    updatedAt: v.updatedAt ?? null,
    submitSource: v.submitSource ?? null,
    submittedBy: v.submittedBy ?? null,
    mkSalesOrder: v.mkSalesOrder ? { countCode: v.mkSalesOrder.countCode, mkId: v.mkSalesOrder.mkId } : null,
    mkOrder: v.mkOrder ? { state: v.mkOrder.state, attempts: v.mkOrder.attempts, lastError: v.mkOrder.lastError } : null,
    published: isOrderCustomerVisible(v),
    unlockRequestedAt: v.unlockRequest?.requestedAt ?? null,
  };
}

async function campaignLookup(ids: string[]): Promise<Map<string, { title: string; currency: string }>> {
  if (ids.length === 0) return new Map();
  const docs = await getSql()<{ id: string; title: string; currency: string }[]>`SELECT id, title, currency FROM preorder_campaigns WHERE id = ANY(${ids})`;
  return new Map(docs.map((d) => [d.id, { title: d.title, currency: d.currency }]));
}

export async function listAgentSubmissions(query: AgentSubmissionQuery, paging: Paging) {
  const filter = submissionFilter(query);
  if (!filter) return { total: 0, items: [] };
  const sql = getSql();
  const [docs, [{ total }]] = await Promise.all([
    sql`SELECT * FROM preorder_submissions WHERE ${filter}
        ORDER BY submitted_at DESC NULLS LAST, updated_at DESC, id DESC LIMIT ${paging.limit} OFFSET ${paging.skip}`.then((r) => r.map(submissions.fromRow)),
    sql<{ total: number }[]>`SELECT count(*)::int AS total FROM preorder_submissions WHERE ${filter}`,
  ]);
  const campaigns = await campaignLookup(docs.map((d) => d.campaignId));
  return { total, items: docs.map((d) => toAgentSubmission(d, campaigns.get(d.campaignId) ?? null)) };
}

export async function getAgentSubmission(id: string) {
  const doc = await findSubmission(id);
  if (!doc) return null;
  const campaignDoc = await findCampaign(doc.campaignId);
  const v = toSubmissionView(doc);
  const base = toAgentSubmission(doc, campaignDoc ? { title: campaignDoc.title, currency: campaignDoc.currency } : null);

  let lines;
  if (v.snapshot && v.snapshot.lines.length) {
    // The frozen commercial snapshot: exactly what was submitted and registered.
    lines = v.snapshot.lines.map((l) => ({
      rowId: l.rowId,
      code: l.code,
      name: l.name,
      variantLabel: l.variantLabel ?? null,
      tabName: l.tabName,
      groupName: l.groupName,
      qty: l.qty,
      unitPrice: l.unitPrice, // list unit price before the volume tier
      rrp: l.rrp ?? null, // gross reference price
      partnerPrice: l.partnerPrice ?? null, // net partner price
      tierPct: l.tierPct ?? null,
      fixedPrice: !!l.fixedPrice,
      unitNet: l.unitNet ?? null,
      unitVat: l.unitVat ?? null,
      unitGross: l.unitGross ?? null,
      lineNet: l.lineNet ?? (l.unitNet != null ? round2(l.unitNet * l.qty) : round2(l.unitPrice * l.qty)),
      lineVat: l.lineVat ?? null,
      lineGross: l.lineGross ?? null,
      priceSource: l.priceSource,
    }));
  } else {
    // A draft (or a legacy submission with no snapshot): quantities only, named and
    // priced from the campaign's CURRENT sheet (no tier / VAT applied).
    const rows = new Map<string, { name: string; variantLabel: string | null; size: string | null; tab: string; group: string; rrp: number | null; partner: number | null; discounted: number | null }>();
    if (campaignDoc) {
      for (const t of toCampaignView(campaignDoc).tabs)
        for (const g of t.groups)
          for (const r of g.rows)
            rows.set(r.id, {
              name: r.name,
              variantLabel: r.variantLabel ?? null,
              size: r.size ?? null,
              tab: t.name,
              group: g.name,
              rrp: r.rrp ?? null,
              partner: r.partnerPrice ?? null,
              discounted: r.discountedPrice ?? null,
            });
    }
    lines = v.lines.map((l) => {
      const r = rows.get(l.rowId);
      const unit = r ? (r.discounted ?? r.partner ?? null) : null;
      return {
        rowId: l.rowId,
        code: l.code,
        name: r?.name ?? null,
        variantLabel: r?.variantLabel ?? r?.size ?? null,
        tabName: r?.tab ?? null,
        groupName: r?.group ?? null,
        qty: l.qty,
        unitPrice: unit,
        rrp: r?.rrp ?? null,
        partnerPrice: r?.partner ?? null,
        tierPct: null,
        fixedPrice: false,
        unitNet: null,
        unitVat: null,
        unitGross: null,
        lineNet: unit != null ? round2(unit * l.qty) : null,
        lineVat: null,
        lineGross: null,
        priceSource: "current-sheet",
        confirmedQty: l.confirmedQty ?? null,
        lineStatus: l.lineStatus ?? null,
      };
    });
  }

  const snap = v.snapshot;
  return {
    ...base,
    terms: v.terms,
    unlockRequestNote: v.unlockRequest?.note ?? null,
    lines,
    pricing: {
      source: snap ? "snapshot" : "none",
      currency: base.currency,
      kind: snap?.pricing?.kind ?? null,
      basis: snap?.pricing?.basis ?? null,
      countryIso: snap?.pricing?.countryIso ?? snap?.countryIso ?? null,
      vatRate: snap?.pricing?.vatRate ?? null,
      vatSource: snap?.pricing?.vatSource ?? null,
      partnerPricelist: snap?.partnerPricelist ?? null,
      market: snap?.market ?? null,
      tiers: (snap?.tabs ?? []).map((t) => ({ tabName: t.tabName, tiers: t.tiers.map((x) => ({ minAmount: x.minAmount, discountPct: x.discountPct })) })),
      totals: snap?.pricing?.totals ?? null, // {net, vat, gross} as invoiced
      submissionTotals: v.totals, // {qty, amount, discount, net} in the customer's basis
    },
    resultPublishedAt: v.resultPublishedAt ?? null,
    mkOrderLastSeen: v.mkOrder?.lastSeen
      ? { at: v.mkOrder.lastSeen.at, sumAll: v.mkOrder.lastSeen.sumAll, statusDesc: v.mkOrder.lastSeen.statusDesc, lineQty: v.mkOrder.lastSeen.lineQty }
      : null,
    mkSalesOrderHistory: (v.mkSalesOrderHistory ?? []).map((h) => ({
      countCode: h.countCode,
      mkId: h.mkId,
      detachedAt: h.detachedAt,
      detachedBy: h.detachedBy,
      deletedInMk: h.deletedInMk,
      reason: h.reason,
    })),
  };
}
