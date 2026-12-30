import "server-only";

// lib/portal-agents.ts
//
// Storage for portal agents (models/portal-agent.ts): who is an agent and which
// client partners they may see. Database only — the portal resolves the agent from the
// session partner (lib/portal.ts), the Customers section edits the assignments.

import { getSql, type Sql } from "@/lib/db";
import { portalAgents, type IPortalAgent } from "@/models/portal-agent";
import { mkCustomers } from "@/models/mk-customer";
import { getMkCustomersByIds, toMkCustomerView, type MkCustomerView } from "@/lib/mk-customers";
import { MAX_AGENT_CLIENTS, normalizeAgentClients, type AgentClient, type PortalAgentView } from "@/types/portal-agent";

function iso(d: Date | null | undefined): string | null {
  return d ? new Date(d).toISOString() : null;
}

export function toAgentView(a: IPortalAgent): PortalAgentView {
  return {
    partnerMkId: a.partnerMkId,
    partnerName: a.partnerName,
    clients: (a.clients ?? []).map((c) => ({
      partnerMkId: c.partnerMkId,
      partnerName: c.partnerName,
      addedAt: iso(c.addedAt),
      addedBy: c.addedBy ?? null,
    })),
    note: a.note ?? null,
    createdBy: a.createdBy ?? null,
    updatedBy: a.updatedBy ?? null,
    createdAt: iso(a.createdAt),
    updatedAt: iso(a.updatedAt),
  };
}

export async function listAgents(): Promise<PortalAgentView[]> {
  const rows = await getSql()`SELECT * FROM portal_agents ORDER BY partner_name COLLATE "C", created_at, id`;
  return rows.map((r) => toAgentView(portalAgents.fromRow(r)));
}

async function findAgent(partnerMkId: string, sql: Sql = getSql()): Promise<IPortalAgent | null> {
  const [row] = await sql`SELECT * FROM portal_agents WHERE partner_mk_id = ${partnerMkId}`;
  return row ? portalAgents.fromRow(row) : null;
}

export async function getAgent(partnerMkId: string): Promise<PortalAgentView | null> {
  const doc = await findAgent(partnerMkId);
  return doc ? toAgentView(doc) : null;
}

// The clients a partner may act for as an agent ([] for a plain customer).
export async function getAgentClients(partnerMkId: string): Promise<AgentClient[]> {
  const doc = await findAgent(partnerMkId);
  return (doc?.clients ?? []).map((c) => ({ partnerMkId: c.partnerMkId, partnerName: c.partnerName }));
}

// One writer per agent at a time: the lists are read, changed and written back. The
// lock also covers an agent that has no row yet.
async function withAgentLock<R>(partnerMkId: string, work: (tx: Sql) => Promise<R>): Promise<R> {
  return (await getSql().begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('portal-agent'), hashtext(${partnerMkId}))`;
    return work(tx);
  })) as R;
}

type AgentInput = {
  partnerMkId: string;
  partnerName: string;
  clients: unknown;
  note?: string | null;
  actor: string | null;
};

// Create or replace an agent's client list. Clients already assigned keep their
// original addedAt / addedBy; new ones are stamped with the actor.
export async function saveAgent(input: AgentInput): Promise<PortalAgentView> {
  return withAgentLock(input.partnerMkId.trim(), (tx) => writeAgent(tx, input));
}

async function writeAgent(sql: Sql, input: AgentInput): Promise<PortalAgentView> {
  const partnerMkId = input.partnerMkId.trim();
  const clients = normalizeAgentClients(partnerMkId, input.clients);
  const existing = await findAgent(partnerMkId, sql);
  const prev = new Map((existing?.clients ?? []).map((c) => [c.partnerMkId, c]));
  const now = new Date();
  const next = clients.map((c) => {
    const old = prev.get(c.partnerMkId);
    return {
      partnerMkId: c.partnerMkId,
      partnerName: c.partnerName,
      addedAt: old?.addedAt ?? now,
      addedBy: old ? (old.addedBy ?? null) : input.actor,
    };
  });
  const set: Record<string, unknown> = {
    partnerName: input.partnerName.trim() || existing?.partnerName || partnerMkId,
    clients: next,
    updatedBy: input.actor,
  };
  if (input.note !== undefined) set.note = input.note?.trim().slice(0, 2000) || null;
  const [row] = await sql`
    INSERT INTO portal_agents ${sql(portalAgents.newRow(sql, { partnerMkId, createdBy: input.actor, ...set }))}
    ON CONFLICT (partner_mk_id) DO UPDATE SET ${sql({ ...portalAgents.columns(sql, portalAgents.cast(set)), updatedAt: now })}
    RETURNING *`;
  return toAgentView(portalAgents.fromRow(row));
}

// Add / remove clients of an EXISTING agent (the rest of the list is kept) through
// saveAgent, the Customers section's own save. Added clients must be in the
// Metakocka customer directory (their name comes from there).
export type AgentClientsChange = { add?: string[]; remove?: string[]; note?: string | null };

export async function updateAgentClients(
  partnerMkId: string,
  change: AgentClientsChange,
  actor: string | null,
): Promise<{ ok: true; agent: PortalAgentView } | { ok: false; status: number; error: string; details?: unknown }> {
  return withAgentLock(partnerMkId, (tx) => changeAgentClients(tx, partnerMkId, change, actor));
}

async function changeAgentClients(
  sql: Sql,
  partnerMkId: string,
  change: AgentClientsChange,
  actor: string | null,
): Promise<{ ok: true; agent: PortalAgentView } | { ok: false; status: number; error: string; details?: unknown }> {
  const existing = await findAgent(partnerMkId, sql);
  if (!existing) return { ok: false, status: 404, error: "not found" };
  const remove = new Set((change.remove ?? []).map((id) => id.trim()));
  const kept = existing.clients.filter((c) => !remove.has(c.partnerMkId));
  const have = new Set(kept.map((c) => c.partnerMkId));
  const toAdd = Array.from(new Set((change.add ?? []).map((id) => id.trim()).filter((id) => id && !have.has(id))));
  if (toAdd.includes(partnerMkId)) return { ok: false, status: 400, error: "An agent cannot be their own client" };
  const directory = await getMkCustomersByIds(toAdd, sql);
  const unknown = toAdd.filter((id) => !directory.has(id));
  if (unknown.length) {
    return { ok: false, status: 400, error: "Unknown customer(s): not in the Metakocka customer directory", details: { unknown } };
  }
  const clients = [
    ...kept.map((c) => ({ partnerMkId: c.partnerMkId, partnerName: c.partnerName })),
    ...toAdd.map((id) => ({ partnerMkId: id, partnerName: directory.get(id)!.name })),
  ];
  if (clients.length > MAX_AGENT_CLIENTS) {
    return { ok: false, status: 400, error: "An agent can have at most " + MAX_AGENT_CLIENTS + " clients" };
  }
  const agent = await writeAgent(sql, { partnerMkId, partnerName: existing.partnerName, clients, note: change.note, actor });
  return { ok: true, agent };
}

export async function deleteAgent(partnerMkId: string): Promise<boolean> {
  const r = await getSql()`DELETE FROM portal_agents WHERE partner_mk_id = ${partnerMkId}`;
  return r.count > 0;
}

// Directory records for a set of partners (agent page: client details).
export async function directoryViews(ids: string[]): Promise<Record<string, MkCustomerView>> {
  const map = await getMkCustomersByIds(ids);
  return Object.fromEntries(Array.from(map, ([id, c]) => [id, toMkCustomerView(c)]));
}

// Every agent a partner is a client of (agent page: "also with …").
export async function agentsOfClients(ids: string[]): Promise<Record<string, { partnerMkId: string; partnerName: string }[]>> {
  if (ids.length === 0) return {};
  const rows = await getSql()`
    SELECT * FROM portal_agents WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(clients) c WHERE c->>'partnerMkId' = ANY(${ids})) ORDER BY created_at, id`;
  const docs = rows.map(portalAgents.fromRow);
  const want = new Set(ids);
  const out: Record<string, { partnerMkId: string; partnerName: string }[]> = {};
  for (const a of docs) {
    for (const c of a.clients) {
      if (!want.has(c.partnerMkId)) continue;
      (out[c.partnerMkId] ??= []).push({ partnerMkId: a.partnerMkId, partnerName: a.partnerName });
    }
  }
  return out;
}

export const MAX_RESOLVE_LINES = 1000;

export type ResolvedLine =
  | { line: string; status: "matched"; customer: MkCustomerView; via: "id" | "code" | "email" | "name" }
  | { line: string; status: "ambiguous"; candidates: MkCustomerView[] }
  | { line: string; status: "unmatched" };

// Turn a pasted list (one customer per line: Metakocka customer code, partner id,
// email or exact name) into directory customers. Exact matches only, case
// ignored; a line matching several customers is reported, never guessed.
export async function resolveCustomerLines(input: string[]): Promise<ResolvedLine[]> {
  const lines = Array.from(new Set(input.map((l) => l.trim()).filter(Boolean))).slice(0, MAX_RESOLVE_LINES);
  if (lines.length === 0) return [];
  const lower = lines.map((l) => l.toLowerCase());
  const variants = Array.from(new Set([...lines, ...lower, ...lines.map((l) => l.toUpperCase())]));
  const sql = getSql();
  const docs = (
    await sql`
      SELECT * FROM mk_customers
      WHERE NOT stale AND (partner_mk_id = ANY(${lines}) OR count_code = ANY(${variants}) OR emails && ${variants} OR name = ANY(${lines}))`
  ).map(mkCustomers.fromRow);
  // Exact names in any case: one more query for the lines not matched as typed.
  const missingNames = lines.filter((l) => !docs.some((d) => d.name.toLowerCase() === l.toLowerCase()));
  if (missingNames.length) {
    const names = missingNames.slice(0, 200).map((n) => n.toLowerCase());
    const more = await sql`SELECT * FROM mk_customers WHERE NOT stale AND lower(name COLLATE "pg_unicode_fast") = ANY(${names})`;
    docs.push(...more.map(mkCustomers.fromRow));
  }

  type Via = "id" | "code" | "email" | "name";
  return lines.map((line): ResolvedLine => {
    const l = line.toLowerCase();
    // Most specific first: an id or customer code beats an email, an email a name.
    const tiers: [Via, (d: (typeof docs)[number]) => boolean][] = [
      ["id", (d) => d.partnerMkId === line],
      ["code", (d) => (d.countCode ?? "").toLowerCase() === l],
      ["email", (d) => (d.emails ?? []).some((e) => e.toLowerCase() === l)],
      ["name", (d) => d.name.toLowerCase() === l],
    ];
    for (const [via, test] of tiers) {
      const hits = Array.from(new Map(docs.filter(test).map((d) => [d.partnerMkId, d])).values());
      if (hits.length === 1) return { line, status: "matched", customer: toMkCustomerView(hits[0]), via };
      if (hits.length > 1) return { line, status: "ambiguous", candidates: hits.slice(0, 10).map(toMkCustomerView) };
    }
    return { line, status: "unmatched" };
  });
}
