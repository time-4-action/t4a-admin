import "server-only";

// lib/preorder-mk.ts
//
// The Metakocka side of a preorder submission's lifecycle:
//
//   registerSalesOrder   submit / retry → exactly one MK sales order per submission
//   readSubmissionOrder  the live MK order compared to the request (allocation)
//   publishResult        make that order visible to the customer (or hide it again)
//   detachSalesOrder     admin unlock: unlink the superseded order
//   unlockUnregistered   admin unlock of a preorder whose registration did not succeed
//
// Idempotency rests on THREE things: the submission's atomic state transitions (only
// one caller ever holds `mkOrder.state = pending` for a given attempt window), a
// deterministic `buyer_order` key (T4A<id>.<revision>, which MK can look a sales
// order up by), and a LOOKUP BEFORE EVERY CREATE — including the first one — so an
// order MK committed while our response was lost is adopted, never duplicated. A
// lookup that is inconclusive (MK unreachable) fails the attempt rather than creating
// blind. A create that got no answer stays `pending` for REGISTRATION_STALE_MS: MK may
// still be storing the order, and until then no lookup can tell. All Metakocka calls go
// through a small port so tests can inject a fake.

import { cached, invalidateCached } from "@/lib/auth0-cache";
import {
  createSalesOrder,
  deleteSalesOrder,
  getSalesOrder,
  getPartnerById,
  getSalesOrderByBuyerOrder,
  type SalesOrderInput,
  type SalesOrderLookup,
} from "@/lib/metakocka";
import { connectionLost, errorText, getSql, jsonParam, retryLost } from "@/lib/db";
import { findCampaign, findSubmission, snapshotView, toId } from "@/lib/preorder";
import { allocationFromDocument, orderHash } from "@/lib/preorder-snapshot";
import { submissions, updateSubmission, type IPreorderSubmission } from "@/models/preorder-submission";
import type { DocDetail, MkPartner, MkSalesOrderResult } from "@/types/documents";
import {
  buyerOrderKey,
  campaignFromSnapshot,
  computeTabTotals,
  isRegistrationStale,
  snapshotQuantities,
  CUSTOMER_KIND_LABELS,
  REGISTRATION_CREATE_MS,
  REGISTRATION_STALE_MS,
  VAT_SOURCE_LABELS,
  type AllocationResult,
  type MkOrderState,
} from "@/types/preorder";
import { fmtVatRate, taxCodeForRate } from "@/lib/pricing";
import { mkDeliveryDeadline } from "@/lib/delivery-date";
import { getVatSettings } from "@/lib/vat-settings";

// `agent` — a portal agent submitted for this customer (one of their clients): the
// submission is still the customer's own, the agent is only recorded.
// `t4a-agent` — the T4A AI agent (app/api/agent/*) acting on behalf of the staff
// member who asked for and approved the action in the agent app.
export type SubmitActor =
  | { source: "customer"; agent?: { partnerMkId: string; name: string; email: string | null } }
  | { source: "admin"; email: string | null }
  | { source: "t4a-agent"; sub: string; name: string; email: string | null };

export function actorLabel(actor: SubmitActor): string {
  if (actor.source === "customer") return actor.agent ? `agent:${actor.agent.email ?? actor.agent.name}` : "customer";
  if (actor.source === "t4a-agent") return `${actor.name} (T4A agent)`;
  return actor.email ? `admin:${actor.email}` : "admin";
}

// What `submittedBy` records: the admin's email, or the agent who acted for the customer.
export function actorSubmittedBy(actor: SubmitActor): string | null {
  if (actor.source === "admin") return actor.email;
  if (actor.source === "t4a-agent") return `${actor.name} (T4A agent)`;
  return actor.agent ? `${actor.agent.name}${actor.agent.email ? ` <${actor.agent.email}>` : ""} (agent)` : null;
}

// Everything the service needs from Metakocka, injectable for tests.
export type MkOrderPort = {
  create: (input: SalesOrderInput) => Promise<{ ok: true; order: MkSalesOrderResult } | { ok: false; error: string; status: number }>;
  getByBuyerOrder: (buyerOrder: string) => Promise<SalesOrderLookup>;
  get: (mkId: string) => Promise<DocDetail | null | "error">;
  delete: (mkId: string) => Promise<{ ok: true } | { ok: false; error: string; status: number }>;
  partner: (mkId: string) => Promise<MkPartner | null>;
};

async function getOrderOrError(mkId: string): Promise<DocDetail | null | "error"> {
  const r = await getSalesOrder(mkId);
  if (r.status === "ok") return r.order;
  return r.status === "error" ? "error" : null;
}

export const realMkPort: MkOrderPort = {
  create: createSalesOrder,
  getByBuyerOrder: getSalesOrderByBuyerOrder,
  get: getOrderOrError,
  delete: deleteSalesOrder,
  partner: getPartnerById,
};

export type RegisterResult = {
  state: MkOrderState;
  mkId?: string;
  countCode?: string;
  error?: string;
  adopted?: boolean;
};

// A hand-pushed (pre-feature) order: reference without sync state.
function isLegacyDoc(doc: Pick<IPreorderSubmission, "mkOrder" | "mkSalesOrder">): boolean {
  return !!doc.mkSalesOrder?.mkId && !doc.mkOrder?.state;
}

// Try to take the registration lock: allowed from `failed`, or from a `pending` that
// is older than the stale window (an abandoned attempt). Returns the fresh doc when
// acquired, null when someone else holds it. (A preorder can be confirmed by hand while
// its registration failed; unlocking that one takes the lock too.)
async function acquireLock(id: string, now: Date): Promise<IPreorderSubmission | null> {
  const sql = getSql();
  const [taken] = await sql`
    UPDATE preorder_submissions
    SET mk_order = mk_order || ${jsonParam(sql, { state: "pending", lastError: null, lockedAt: now, lastAttemptAt: now })}
                 || jsonb_build_object('attempts', coalesce((mk_order->>'attempts')::int, 0) + 1),
        updated_at = ${new Date()}
    WHERE id = ${id} AND status <> 'draft'
      AND (mk_order->>'state' = 'failed'
        OR (mk_order->>'state' = 'pending' AND (mk_order->>'lockedAt')::timestamptz < ${new Date(now.getTime() - REGISTRATION_STALE_MS)}))
    RETURNING *`;
  if (taken) return submissions.fromRow(taken);
  // A submitted preorder that never got a sync state (e.g. an interrupted transition).
  const [first] = await sql`
    UPDATE preorder_submissions
    SET mk_order = ${jsonParam(sql, { state: "pending", buyerOrder: null, attempts: 1, lastError: null, lockedAt: now, lastAttemptAt: now, lastSeen: null })},
        updated_at = ${new Date()}
    WHERE id = ${id} AND status = 'submitted' AND mk_order IS NULL AND mk_sales_order IS NULL
    RETURNING *`;
  return first ? submissions.fromRow(first) : null;
}

// Record how a registration attempt ended. Only the named fields of the sync state
// change. A preorder whose sync state was taken away meanwhile (unlocked as abandoned)
// is refused: writing the order reference alone would make it read as a hand-pushed
// order, which customers can see. Written again when the connection is lost: Metakocka
// may have the order by now, and writing the same result twice changes nothing.
async function finishAttempt(id: string, mkOrder: Record<string, unknown>, mkSalesOrder?: Record<string, unknown>) {
  const sql = getSql();
  const [row] = await retryLost(() => sql<{ done: boolean }[]>`
    UPDATE preorder_submissions
    SET mk_order = mk_order || ${jsonParam(sql, { lockedAt: null, ...mkOrder })},
        mk_sales_order = CASE WHEN mk_order IS NULL THEN mk_sales_order ELSE coalesce(${jsonParam(sql, mkSalesOrder)}, mk_sales_order) END,
        updated_at = ${new Date()}
    WHERE id = ${id}
    RETURNING mk_order IS NOT NULL AS done`);
  if (row && !row.done) throw new Error(`preorder ${id} was unlocked while its Metakocka order was being registered`);
}

function markCreated(id: string, order: { mkId: string; countCode: string; totalPrice?: string | null }, actor: SubmitActor, buyerOrder: string) {
  return finishAttempt(
    id,
    { state: "created", buyerOrder, lastError: null },
    { mkId: order.mkId, countCode: order.countCode, totalPrice: order.totalPrice ?? null, createdAt: new Date(), createdBy: actorLabel(actor) },
  );
}

function markFailed(id: string, error: string, buyerOrder: string) {
  return finishAttempt(id, { state: "failed", lastError: error.slice(0, 500), buyerOrder });
}

const TOO_SLOW = "The registration took too long, so no order was sent to Metakocka. Register it again.";
const UNANSWERED = "Metakocka did not answer, so it may still be storing the order.";

// No retry and no unlock for REGISTRATION_STALE_MS from now; both look the order up then.
function markUnanswered(id: string, error: string, buyerOrder: string) {
  return finishAttempt(id, { state: "pending", lastError: `${UNANSWERED} (${error})`.slice(0, 500), buyerOrder, lockedAt: new Date() });
}

// Build the put_document payload from the FROZEN snapshot: the order contains exactly
// what the customer submitted, at the prices they saw. Each line goes out as the LIST
// unit price the customer was shown (`unitPrice`, before the tier) plus the earned
// volume tier as the line's `discount` % — MK then shows price and discount
// separately, like a hand-entered order, instead of one opaque net figure (the
// document carries no price list and no document-level discount). The VAT treatment
// is the snapshot's too: lines go as the NET partner price + tax_factor (0 for a
// zero-rated company, the country's rate for an individual — MK adds the VAT on top).
// A legacy snapshot frozen on the RRP basis still goes as GROSS RRP + tax_factor (MK
// backs the VAT out), exactly as it was submitted.
async function buildOrderInput(
  doc: IPreorderSubmission,
  port: MkOrderPort,
  partnerHint: MkPartner | null | undefined,
): Promise<{ ok: true; input: SalesOrderInput } | { ok: false; error: string }> {
  const snap = snapshotView(doc.snapshot);
  if (!snap || snap.lines.length === 0) return { ok: false, error: "Submission carries no priced lines (missing snapshot)." };
  const campaignDoc = await findCampaign(doc.campaignId);
  if (!campaignDoc) return { ok: false, error: "Campaign not found." };

  const pricing = snap.pricing;
  if (!pricing) {
    return { ok: false, error: "This preorder carries no pricing snapshot (submitted before VAT support). Register it again — it is re-priced from the campaign as it is now first." };
  }
  const frozen = campaignFromSnapshot({ id: campaignDoc._id, title: campaignDoc.title, season: campaignDoc.season, status: campaignDoc.status }, snap);
  const tabTotals = computeTabTotals(frozen, snapshotQuantities(snap));

  const factor = Math.round(pricing.vatRate * 100) / 10000;
  // Lines go out with MK's `tax_factor` for the rate. A tax code configured for the
  // rate (snapshot, else the settings as they are now — an admin may add one after a
  // failed attempt) is sent as `tax` instead; never guessed. MK_LINE_TAX_MODE=code
  // makes a code mandatory.
  let tax: string | null = pricing.mkTaxCode ?? null;
  if (!tax) {
    const settings = await getVatSettings();
    tax = taxCodeForRate(settings.taxCodes, pricing.vatRate);
  }
  if (!tax && pricing.vatRate === 0 && process.env.MK_ZERO_TAX_CODE?.trim()) tax = process.env.MK_ZERO_TAX_CODE.trim();
  if (!tax && process.env.MK_LINE_TAX_MODE === "code") {
    return { ok: false, error: `No Metakocka tax code is configured for ${fmtVatRate(pricing.vatRate)} VAT — add it under Preorder → VAT rates (Metakocka tax codes) and register again.` };
  }
  const lines: SalesOrderInput["lines"] = [];
  for (const l of snap.lines) {
    if (l.qty <= 0 || !l.code) continue;
    if (l.unitGross == null || l.unitNet == null) {
      return { ok: false, error: `Line ${l.code} carries no frozen VAT figures — unlock and resubmit.` };
    }
    // List price = the frozen pre-tier unit (net partner price; gross RRP only on a
    // legacy snapshot); the tier rides as `discount`.
    const discount = l.tierPct && l.tierPct > 0 ? l.tierPct : undefined;
    lines.push(
      pricing.basis === "rrp"
        ? { code: l.code, amount: l.qty, priceWithTax: l.unitPrice, ...(discount ? { discount } : {}), taxFactor: factor, tax }
        : { code: l.code, amount: l.qty, price: l.unitPrice, ...(discount ? { discount } : {}), taxFactor: factor, tax },
    );
  }

  const partner = partnerHint ?? (await port.partner(doc.partnerMkId));
  if (!partner) return { ok: false, error: "Could not resolve this partner in Metakocka." };

  const tierNotes = tabTotals
    .filter((t) => t.discount > 0)
    .map(
      (t) =>
        `${t.tabName}: ${t.tier?.name || "volume discount"} -${t.discountPct}%${t.fixedQty > 0 ? ` (${t.fixedQty} fixed-price items not discounted)` : ""}`,
    );
  const vatNote =
    pricing.basis === "rrp"
      ? `VAT: ${CUSTOMER_KIND_LABELS[pricing.kind]}, RRP incl. ${fmtVatRate(pricing.vatRate)} VAT (${pricing.countryIso ?? "?"}, ${VAT_SOURCE_LABELS[pricing.vatSource].toLowerCase()})`
      : `VAT: ${CUSTOMER_KIND_LABELS[pricing.kind]}, partner prices excl. VAT, ${fmtVatRate(pricing.vatRate)} ${pricing.vatRate > 0 ? `added (${pricing.countryIso ?? "?"}, ${VAT_SOURCE_LABELS[pricing.vatSource].toLowerCase()})` : `(${VAT_SOURCE_LABELS[pricing.vatSource].toLowerCase()})`}`;
  const rrpNote = pricing.rrpDiscountPct != null ? `Prices: RRP -${fmtVatRate(pricing.rrpDiscountPct)} (excl. VAT)` : "";
  const notes =
    [doc.terms?.comment?.trim(), rrpNote, tierNotes.length ? `Volume discounts — ${tierNotes.join("; ")}` : "", vatNote].filter(Boolean).join("\n") ||
    undefined;
  const season = campaignDoc.season?.trim() || campaignDoc.title;
  const deliveryDeadline = mkDeliveryDeadline(doc.terms?.deliveryDate);

  return {
    ok: true,
    input: {
      partner,
      title: season,
      currencyCode: snap.currency || campaignDoc.currency || "EUR",
      notes,
      lines,
      buyerOrder: buyerOrderKey(String(doc._id), doc.submitRevision || 1),
      // No `extra_column` on the document: this MK account rejects it on sales orders
      // ("Extra columns not supported yet on SalesOrder Products"). buyer_order is the
      // link; the submission id rides in the change-log note.
      changeLogNote: `T4A preorder ${String(doc._id)}`.slice(0, 50),
      deliveryDeadline,
    },
  };
}

type RegisterOptions = { port?: MkOrderPort; lockHeld?: boolean; partner?: MkPartner | null; now?: Date };

// Register the submission's MK sales order — from submit (lock already held by the
// transition), or as a retry (takes the lock itself). Never creates twice. When the
// database stays away the record says "pending", also if Metakocka already has the
// order: once the attempt is stale it can be retried, and the lookup finds that order.
export async function registerSalesOrder(submissionId: string, actor: SubmitActor, opts: RegisterOptions = {}): Promise<RegisterResult> {
  try {
    return await register(submissionId, actor, opts);
  } catch (err) {
    if (!connectionLost(err)) throw err;
    console.error(`[preorder] registration of ${submissionId} not recorded:`, errorText(err));
    return { state: "pending", error: "The result of the registration could not be saved yet. Try again in a few minutes." };
  }
}

async function register(submissionId: string, actor: SubmitActor, opts: RegisterOptions): Promise<RegisterResult> {
  const port = opts.port ?? realMkPort;
  const now = opts.now ?? new Date();
  const id = toId(submissionId);
  if (!id) return { state: "failed", error: "invalid submission id" };

  let doc: IPreorderSubmission | null = await retryLost(() => findSubmission(id));
  if (!doc) return { state: "failed", error: "submission not found" };
  if (doc.status !== "submitted") return { state: "failed", error: "submission is not submitted" };
  if (doc.mkOrder?.state === "created" && doc.mkSalesOrder?.mkId) {
    return { state: "created", mkId: doc.mkSalesOrder.mkId, countCode: doc.mkSalesOrder.countCode };
  }
  if (isLegacyDoc(doc)) {
    return { state: "created", mkId: doc.mkSalesOrder!.mkId, countCode: doc.mkSalesOrder!.countCode };
  }

  if (!opts.lockHeld) {
    const locked = await acquireLock(id, now);
    if (!locked) return { state: "pending", error: "registration already in progress" };
    doc = locked;
  }
  const current: IPreorderSubmission = doc;

  const key = buyerOrderKey(String(current._id), current.submitRevision || 1);

  // 1. Lookup first — always.
  const found = await port.getByBuyerOrder(key);
  if (found.status === "error") {
    await markFailed(id, `lookup inconclusive: ${found.error}`, key);
    return { state: "failed", error: found.error };
  }
  if (found.status === "ok") {
    await markCreated(id, { mkId: found.order.mkId, countCode: found.order.countCode, totalPrice: found.order.sumAll ?? null }, actor, key);
    return { state: "created", mkId: found.order.mkId, countCode: found.order.countCode, adopted: true };
  }

  // 2. Not found → create.
  const built = await retryLost(() => buildOrderInput(current, port, opts.partner)); // only reads
  if (!built.ok) {
    await markFailed(id, built.error, key);
    return { state: "failed", error: built.error };
  }
  // Nothing may reach Metakocka after someone else could take the lock (see
  // REGISTRATION_CREATE_MS).
  const lockAge = Date.now() - new Date(current.mkOrder?.lockedAt ?? now).getTime();
  if (lockAge > REGISTRATION_CREATE_MS) {
    // Too old to be surely ours: the next attempt settles it.
    if (lockAge >= REGISTRATION_STALE_MS - 10_000) return { state: "pending", error: TOO_SLOW };
    await markFailed(id, TOO_SLOW, key);
    return { state: "failed", error: TOO_SLOW };
  }
  const res = await port.create(built.input);
  if (res.ok) {
    await markCreated(id, res.order, actor, key);
    return { state: "created", mkId: res.order.mkId, countCode: res.order.countCode };
  }

  // 3. Create failed — MK may still have committed it (or rejected a duplicate key).
  const again = await port.getByBuyerOrder(key);
  if (again.status === "ok") {
    await markCreated(id, { mkId: again.order.mkId, countCode: again.order.countCode, totalPrice: again.order.sumAll ?? null }, actor, key);
    return { state: "created", mkId: again.order.mkId, countCode: again.order.countCode, adopted: true };
  }
  // 4. Refused (a 4xx, or 422 for an error in MK's own envelope): there is no order.
  // Anything else, like our timeout, says nothing about it.
  if (res.status >= 400 && res.status < 500 && res.status !== 408) {
    await markFailed(id, res.error, key);
    return { state: "failed", error: res.error };
  }
  await markUnanswered(id, res.error, key);
  return { state: "pending", error: UNANSWERED };
}

// ── reading the live order ────────────────────────────────────────────────────

// Only a burst guard (one MK read per order per few seconds while a page polls) —
// a reload after an edit in Metakocka must show the edit, so this is NOT a cache
// in the "stale for a while" sense.
const ORDER_CACHE_MS = 2_000;
const LAST_SEEN_THROTTLE_MS = 60_000;

export function invalidateOrderCache(mkId: string): void {
  invalidateCached(`mk-order:${mkId}`);
}

// The current MK order for a submission, compared to its request. Cached for 30 s
// per order (single-flight) so admin refreshes and portal polling share one MK read.
export async function readSubmissionOrder(
  doc: IPreorderSubmission,
  opts: { port?: MkOrderPort; fresh?: boolean } = {},
): Promise<AllocationResult> {
  const port = opts.port ?? realMkPort;
  const mkId = doc.mkSalesOrder?.mkId;
  if (!mkId) return { state: "none" };
  if (doc.mkOrder && doc.mkOrder.state !== "created") return { state: "none" };
  if (opts.fresh) invalidateOrderCache(mkId);

  const order = await cached(`mk-order:${mkId}`, ORDER_CACHE_MS, () => port.get(mkId));
  if (order === "error") return { state: "unavailable", error: "Metakocka is not reachable right now." };
  if (!order) return { state: "missing" };

  const allocation = allocationFromDocument(snapshotView(doc.snapshot), order, { publishedHash: doc.publishedHash ?? null });

  // Remember a cheap summary so list pages can show allocation without MK calls.
  const seenAt = doc.mkOrder?.lastSeen?.at ? new Date(doc.mkOrder.lastSeen.at).getTime() : 0;
  if (doc.mkOrder && Date.now() - seenAt > LAST_SEEN_THROTTLE_MS) {
    const lastSeen = {
      at: new Date(),
      sumAll: order.sumAll ?? null,
      statusDesc: order.statusDesc ?? null,
      lineQty: allocation.allocatedQty,
      hash: orderHash(order),
    };
    const sql = getSql();
    void sql`UPDATE preorder_submissions SET mk_order = mk_order || ${jsonParam(sql, { lastSeen })}, updated_at = ${new Date()}
             WHERE id = ${doc._id} AND mk_order IS NOT NULL`.catch(() => undefined);
  }
  return { state: "ok", allocation };
}

// ── publication ───────────────────────────────────────────────────────────────

export type PublishResult = { ok: true } | { ok: false; status: number; error: string };

export async function publishResult(
  doc: IPreorderSubmission,
  published: boolean,
  actor: SubmitActor,
  opts: { port?: MkOrderPort } = {},
): Promise<PublishResult> {
  const hasOrder = !!doc.mkSalesOrder?.mkId && (doc.mkOrder?.state === "created" || isLegacyDoc(doc));
  if (!hasOrder) return { ok: false, status: 409, error: "There is no registered Metakocka order to show yet." };

  if (published) {
    const read = await readSubmissionOrder(doc, { port: opts.port, fresh: true });
    if (read.state === "missing") return { ok: false, status: 409, error: "The Metakocka order no longer exists — nothing to show." };
    if (read.state === "unavailable") return { ok: false, status: 502, error: read.error };
    if (read.state === "none") return { ok: false, status: 409, error: "There is no registered Metakocka order to show yet." };
    const order = await (opts.port ?? realMkPort).get(doc.mkSalesOrder!.mkId);
    const hash = order && order !== "error" ? orderHash(order) : null;
    await updateSubmission(doc._id, { resultPublishedToCustomer: true, resultPublishedAt: new Date(), resultPublishedBy: actorLabel(actor), publishedHash: hash });
  } else {
    await updateSubmission(doc._id, { resultPublishedToCustomer: false });
  }
  return { ok: true };
}

// ── admin unlock ──────────────────────────────────────────────────────────────

function stillRegistering(doc: IPreorderSubmission): string {
  const at = doc.mkOrder?.lockedAt ? new Date(doc.mkOrder.lockedAt).getTime() : 0;
  const minutes = Math.max(1, Math.ceil((at + REGISTRATION_STALE_MS - Date.now()) / 60_000));
  return `The Metakocka order is still being registered — try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`;
}

export const CHANGED_MEANWHILE = "This preorder was changed by someone else meanwhile. Look at it again before you unlock it.";

export type UnlockUnregisteredResult = { ok: true } | { ok: false; status: number; error: "registering" | "order-attached" | "lookup-failed"; message: string; countCode?: string };

// Unlock a preorder whose registration `failed`, or is `pending` for too long: abandoned,
// or Metakocka never answered.
// Metakocka can have its order all the same (only the answer was lost), and the customer's
// next submit would then create a second one. So the order is looked up first, as a retry
// does, and with the lock a retry takes: found, it is linked and the preorder stays locked,
// for the admin to unlock it knowing about the order. No answer: refused.
export async function unlockUnregistered(doc: IPreorderSubmission, actor: SubmitActor, opts: { port?: MkOrderPort } = {}): Promise<UnlockUnregisteredResult> {
  const now = new Date();
  const locked = await acquireLock(doc._id, now);
  if (!locked) return { ok: false, status: 409, error: "registering", message: stillRegistering(doc) };

  const key = buyerOrderKey(String(locked._id), locked.submitRevision || 1);
  const found = await (opts.port ?? realMkPort).getByBuyerOrder(key);
  if (found.status === "error") {
    await markFailed(doc._id, `lookup inconclusive: ${found.error}`, key);
    return { ok: false, status: 502, error: "lookup-failed", message: "Metakocka did not answer, so it is not certain that it has no order for this preorder. Try again when it is reachable." };
  }
  if (found.status === "ok") {
    const { mkId, countCode, sumAll } = found.order;
    await markCreated(doc._id, { mkId, countCode, totalPrice: sumAll ?? null }, actor, key);
    return { ok: false, status: 409, error: "order-attached", countCode, message: `Metakocka already has the order ${countCode} for this preorder. It is linked now. Unlock again to detach it.` };
  }
  const sql = getSql();
  const [unlocked] = await sql`
    UPDATE preorder_submissions
    SET status = 'draft', mk_order = NULL, unlock_request_note = NULL, unlock_requested_at = NULL,
        result_published_to_customer = false, published_hash = NULL, updated_at = ${new Date()}
    WHERE id = ${doc._id} AND mk_order->>'lockedAt' = ${now.toISOString()}
    RETURNING id`;
  return unlocked ? { ok: true } : { ok: false, status: 409, error: "registering", message: stillRegistering(doc) };
}

// Move the linked order to the preorder's history and unlock it, in one step: in between,
// a retry would register it again.
export async function detachSalesOrder(
  doc: IPreorderSubmission,
  opts: { deleteInMk: boolean; actor: SubmitActor; reason?: string | null; port?: MkOrderPort },
): Promise<{ ok: true; deletedInMk: boolean } | { ok: false; status: number; error: "registering" | "delete-failed" | "changed"; message: string }> {
  if (doc.mkOrder?.state === "pending" && !isRegistrationStale(doc.mkOrder)) {
    return { ok: false, status: 409, error: "registering", message: stillRegistering(doc) };
  }
  const ref = doc.mkSalesOrder?.mkId ? doc.mkSalesOrder : null;
  let deletedInMk = false;
  if (ref && opts.deleteInMk) {
    const res = await (opts.port ?? realMkPort).delete(ref.mkId);
    if (!res.ok) return { ok: false, status: res.status, error: "delete-failed", message: `Could not delete the Metakocka order: ${res.error}` };
    deletedInMk = true;
    invalidateOrderCache(ref.mkId);
  }
  const history = ref
    ? [
        {
          mkId: ref.mkId,
          countCode: ref.countCode,
          buyerOrder: doc.mkOrder?.buyerOrder ?? null,
          detachedAt: new Date(),
          detachedBy: actorLabel(opts.actor),
          deletedInMk,
          reason: opts.reason ?? null,
        },
      ]
    : [];
  const sql = getSql();
  // Only the order this admin saw: another one may have unlocked the preorder meanwhile,
  // and the customer's new submit may have linked the next order.
  const [detached] = await sql`
    UPDATE preorder_submissions
    SET mk_sales_order_history = mk_sales_order_history || ${jsonParam(sql, history)},
        status = 'draft', mk_sales_order = NULL, mk_order = NULL, result_published_to_customer = false, published_hash = NULL, updated_at = ${new Date()}
    WHERE id = ${doc._id} AND mk_sales_order->>'mkId' IS NOT DISTINCT FROM ${ref?.mkId ?? null}::text
    RETURNING id`;
  if (!detached) return { ok: false, status: 409, error: "changed", message: CHANGED_MEANWHILE };
  return { ok: true, deletedInMk };
}
