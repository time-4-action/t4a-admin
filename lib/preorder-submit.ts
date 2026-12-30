import "server-only";

// lib/preorder-submit.ts
//
// THE submission service — save a draft or submit a preorder — used by both the portal
// route (partner from the session) and the admin "fill for customer" route (partner
// picked by the admin). One implementation so validation, snapshotting and the MK
// registration cannot drift apart.
//
// Which preorder a write goes to: the one named by `submissionId`, else the partner's
// open draft, else a new one — preorder 1, or (campaign `allowMultiplePreorders`) the
// next number after the partner's last. Without that flag a partner whose preorder is
// submitted gets 409 `locked`, exactly as before.
//
// A submit whose answer got lost is sent again by the customer. Every fill form therefore
// has a key (`formKey`), stored with each write: the same form means the same preorder, and
// a submit that has already happened is answered as what it is, never done twice. Without
// it, a campaign that allows several would get a second preorder and a second order.
//
// A page also says which state of the preorder it knows (`known`). A draft that another
// page wrote since then, or that was submitted and unlocked since then, is not overwritten
// or submitted from the old entries: 409 `outdated`, and the customer chooses.
//
// Race safety without optimistic concurrency: every write is ONE atomic statement that
// only touches a row whose status is `draft`. A new preorder is an upsert into the
// unique (campaign_id, partner_mk_id, seq) slot: when another tab submitted that slot
// first, the conflicting row is no longer a draft, nothing is written and no row comes
// back ⇒ 409 `locked`. An existing draft is updated by id; no row back means it was
// submitted meanwhile ⇒ 409 `locked`. Two browser tabs
// submitting at once therefore produce exactly one transition; the loser never reaches
// Metakocka.

import { connectionLost, errorText, jsonParam, retryLost, transactOnce } from "@/lib/db";
import {
  findCampaign,
  findSubmission,
  loadEffectiveCampaignForPartner,
  partnerSubmissions,
  defaultSubmission,
  type PartnerFacts,
} from "@/lib/preorder";
import { getMkCustomer, effectiveCountryIso, customerKind } from "@/lib/mk-customers";
import { getPartnerById } from "@/lib/metakocka";
import { getVatSettings } from "@/lib/vat-settings";
import { deliveryDateIso } from "@/lib/delivery-date";
import { actorSubmittedBy, registerSalesOrder, type SubmitActor, type RegisterResult } from "@/lib/preorder-mk";
import type { MkOrderPort } from "@/lib/preorder-mk";
import { buildCommercialSnapshot } from "@/lib/preorder-snapshot";
import type { IPreorderCampaign } from "@/models/preorder-campaign";
import { submissions, updateSubmission, type IPreorderSubmission, type ISubmissionLine } from "@/models/preorder-submission";
import type { MkPartner } from "@/types/documents";
import { buyerOrderKey, computePricedOrder, flattenRows, totalsNet, type PreorderTerms } from "@/types/preorder";
import type { VatConfig } from "@/lib/pricing";

export type SubmitInput = {
  campaignDoc: IPreorderCampaign;
  partner: PartnerFacts & { name: string; email?: string | null; mk?: MkPartner | null };
  quantities: Record<string, number>;
  terms: PreorderTerms | undefined;
  action: "save" | "submit";
  actor: SubmitActor;
  // The preorder to write (one of this partner's in this campaign). Absent = the open
  // draft, else a new preorder.
  submissionId?: string | null;
  // Made by the browser, one per fill form (see the header comment).
  formKey?: string | null;
  // The preorder as the page last read it; null = it knows of none. Absent = not checked
  // (an admin filling in, a page from before this existed).
  known?: KnownState | null;
  // Tests inject a fake Metakocka port.
  port?: MkOrderPort;
  now?: Date;
  // The global VAT table, when the caller already read it (tests inject one).
  vat?: VatConfig;
};

export type KnownState = { updatedAt: Date | null; submittedAt: Date | null };

export type SubmitError = "unconfirmed" | "locked" | "outdated" | "campaign-not-open" | "min-order" | "invalid" | "vat-missing" | "unpriced";

export type SubmitResult =
  | { ok: true; doc: IPreorderSubmission; dropped: string[]; register: RegisterResult | null }
  | { ok: false; status: number; error: SubmitError; message: string; doc?: IPreorderSubmission | null };

// Write a draft (save) or turn it into a submitted preorder. `slot` names the row: an
// existing draft by id, or the partner's place in the campaign for a new one. Null when
// that row is not a draft (any more), or not the one the page knows — nothing was written
// then. What this form wrote itself is never news to it: its answer may have been lost.
// Compared in milliseconds: a page knows no more, and now() in SQL sets microseconds.
type Slot = { id: string } | { campaignId: string; partnerMkId: string; seq: number };

async function writeDraft(slot: Slot, set: Partial<IPreorderSubmission>, submitAt: Date | null, known: KnownState | null | undefined): Promise<IPreorderSubmission | null> {
  return transactOnce(async (tx) => {
    const writable = tx`preorder_submissions.status = 'draft' ${
      known === undefined
        ? tx``
        : tx`AND date_trunc('milliseconds', preorder_submissions.submitted_at) IS NOT DISTINCT FROM ${known?.submittedAt ?? null}::timestamptz
             AND (preorder_submissions.form_key = ${set.formKey ?? null}::text OR date_trunc('milliseconds', preorder_submissions.updated_at) = ${known?.updatedAt ?? null}::timestamptz)`
    }`;
    const now = new Date();
    const values = { ...submissions.columns(tx, submissions.cast(set)), updatedAt: now };
    const revision = tx`submit_revision = preorder_submissions.submit_revision + ${submitAt ? 1 : 0}`;
    const [row] =
      "id" in slot
        ? await tx`UPDATE preorder_submissions SET ${tx(values)}, ${revision} WHERE id = ${slot.id} AND ${writable} RETURNING *`
        : await tx`
            INSERT INTO preorder_submissions ${tx(
              submissions.newRow(tx, { ...slot, ...set, ...(submitAt ? { submitRevision: 1, firstSubmittedAt: submitAt } : {}) }, { now }),
            )}
            ON CONFLICT (campaign_id, partner_mk_id, seq) DO UPDATE SET ${tx(values)}, ${revision}
              WHERE ${writable}
            RETURNING *`;
    if (!row) return null;
    const doc = submissions.fromRow(row);
    if (submitAt) {
      // Deterministic key; also recomputable from id + revision by the retry path.
      const buyerOrder = buyerOrderKey(doc._id, doc.submitRevision || 1);
      await tx`UPDATE preorder_submissions SET mk_order = mk_order || ${jsonParam(tx, { buyerOrder })} WHERE id = ${doc._id}`;
      doc.mkOrder = { ...doc.mkOrder!, buyerOrder };
    }
    return doc;
  });
}

type Terms = Pick<PreorderTerms, "comment"> & { deliveryDate?: Date | null };

function sameOrder(doc: IPreorderSubmission, quantities: Record<string, number>, terms: Terms): boolean {
  const key = (q: [string, number][], t: Terms | null | undefined) =>
    JSON.stringify([q.sort(([a], [b]) => (a < b ? -1 : 1)), t?.comment || "", t?.deliveryDate?.getTime() ?? 0]);
  return key(doc.lines.map((l) => [l.rowId, l.qty]), doc.terms) === key(Object.entries(quantities), terms);
}

export async function saveOrSubmitPreorder(input: SubmitInput): Promise<SubmitResult> {
  const { campaignDoc, partner, actor } = input;
  const now = input.now ?? new Date();
  const campaignId = campaignDoc._id;

  // 1. What THIS partner may order: the effective campaign (hidden rows are gone).
  const vat = input.vat ?? (await retryLost(getVatSettings));
  const effective = await retryLost(() => loadEffectiveCampaignForPartner(campaignDoc, partner, { vat }));
  const flat = flattenRows(effective);
  const validRowIds = new Set(flat.map(({ row }) => row.id));
  const codeByRow = new Map(flat.map(({ row }) => [row.id, row.code]));

  const cleanQty: Record<string, number> = {};
  const dropped: string[] = [];
  for (const [rowId, q] of Object.entries(input.quantities ?? {})) {
    const n = Math.max(0, Math.floor(Number(q) || 0));
    if (n <= 0) continue;
    if (validRowIds.has(rowId)) cleanQty[rowId] = n;
    else dropped.push(rowId);
  }

  const priced = computePricedOrder(effective, cleanQty);
  const totals = priced.totals;
  const submit = input.action === "submit";

  // VAT is never guessed: a consumer whose country has no configured rate cannot be
  // registered (admins included — the Metakocka order would carry a made-up rate).
  // Drafts may still be saved.
  const ctx = effective.pricing;
  if (submit && (!ctx || ctx.vat.rate == null)) {
    const where = ctx?.countryIso ?? "this customer's country";
    return {
      ok: false,
      status: 422,
      error: "vat-missing",
      message: `No VAT rate is configured for ${where}, so this preorder cannot be submitted yet. Please contact us.`,
    };
  }
  // A row without any price has nothing to order at. The sheet shows such rows as
  // "not orderable" with a remove link, so this only fires for a stale draft / a
  // forged request.
  if (submit) {
    const noPrice = flattenRows(effective)
      .filter(({ row }) => cleanQty[row.id] > 0 && row.unpriced)
      .map(({ row }) => row.name || row.code);
    if (noPrice.length) {
      return {
        ok: false,
        status: 422,
        error: "unpriced",
        message: `${noPrice.length === 1 ? "This product has" : "These products have"} no price yet and cannot be ordered — remove ${noPrice.length === 1 ? "it" : "them"} from your preorder: ${noPrice.slice(0, 5).join(", ")}${noPrice.length > 5 ? ", …" : ""}.`,
      };
    }
  }

  // Minimum order value applies to customers only (an admin filling on behalf may
  // deliberately record a smaller order).
  const minOrder = effective.effective.minOrderAmount;
  if (submit && actor.source === "customer" && minOrder && totalsNet(totals) + 1e-9 < minOrder) {
    return {
      ok: false,
      status: 409,
      error: "min-order",
      message: `The minimum order value for your account is ${minOrder.toFixed(2)} ${effective.currency}.`,
    };
  }

  const terms: PreorderTerms = {
    invoiceAddress: input.terms?.invoiceAddress,
    shippingAddress: input.terms?.shippingAddress,
    country: input.terms?.country,
    phone: input.terms?.phone,
    deliveryDate: deliveryDateIso(input.terms?.deliveryDate),
    comment: input.terms?.comment,
  };
  const termsDoc = {
    invoiceAddress: terms.invoiceAddress,
    shippingAddress: terms.shippingAddress,
    country: terms.country,
    phone: terms.phone,
    deliveryDate: terms.deliveryDate ? new Date(terms.deliveryDate) : null,
    comment: terms.comment,
  };

  // Which preorder this write goes to (see the header comment).
  const subs = await retryLost(() => partnerSubmissions(campaignId, partner.mkId));
  const lockedResult = (doc: IPreorderSubmission | null): SubmitResult => ({
    ok: false,
    status: 409,
    error: "locked",
    message: "This preorder has already been submitted and is locked.",
    doc,
  });
  const formKey = input.formKey ?? null;
  const ofThisForm = (all: IPreorderSubmission[]) => (formKey ? all.find((s) => s.formKey === formKey) : undefined);
  // The preorder is not a draft. Submitted by this form with the same content: that is what
  // the customer is asking for, only the answer had not arrived.
  const notADraft = (doc: IPreorderSubmission | null): SubmitResult =>
    submit && doc && doc.status !== "draft" && doc === ofThisForm([doc]) && sameOrder(doc, cleanQty, termsDoc)
      ? { ok: true, doc, dropped, register: null }
      : lockedResult(doc);
  let existing: IPreorderSubmission | null;
  if (input.submissionId) {
    existing = subs.find((s) => s._id === input.submissionId) ?? null;
    if (!existing) return { ok: false, status: 404, error: "invalid", message: "Preorder not found." };
  } else {
    existing = ofThisForm(subs) ?? subs.find((s) => s.status === "draft") ?? null;
  }
  let slot: Slot;
  if (existing) {
    if (existing.status !== "draft") return notADraft(existing);
    slot = { id: existing._id };
  } else if (subs.length === 0) {
    slot = { campaignId, partnerMkId: partner.mkId, seq: 1 };
  } else if (campaignDoc.allowMultiplePreorders) {
    slot = { campaignId, partnerMkId: partner.mkId, seq: Math.max(...subs.map((s) => s.seq ?? 1)) + 1 };
  } else {
    return lockedResult(defaultSubmission(subs));
  }

  // Line fulfilment fields are legacy; carry them over unchanged for surviving rows.
  const prevByRow = new Map((existing?.lines ?? []).map((l) => [l.rowId, l]));
  const lines: ISubmissionLine[] = Object.entries(cleanQty).map(([rowId, qty]) => {
    const prev = prevByRow.get(rowId);
    return {
      rowId,
      code: codeByRow.get(rowId) ?? "",
      qty,
      confirmedQty: prev?.confirmedQty ?? null,
      lineStatus: prev?.lineStatus ?? "pending",
    };
  });
  // A DRAFT never loses a quantity the customer cannot see right now (a row hidden by
  // an admin, a tab taken away): those lines are carried over untouched and come back
  // the moment the row is visible again. Only a submit settles them — and the fill
  // page tells the customer which ones are not going through before they submit.
  if (!submit && existing?.status === "draft") {
    for (const l of existing.lines) {
      if (!validRowIds.has(l.rowId) && l.qty > 0 && !(l.rowId in cleanQty)) lines.push(l);
    }
  }

  const identity = { partnerName: partner.name, partnerEmail: partner.email ?? undefined };

  // 2. One atomic write per action.
  let set: Partial<IPreorderSubmission> = { lines, totals, terms: termsDoc, formKey, ...identity };
  if (submit) {
    const snapshot = buildCommercialSnapshot(effective, cleanQty, now, vat);
    set = {
      ...set,
      status: "submitted",
      submittedAt: now,
      snapshot: { ...snapshot, resolvedAt: now, deadline: snapshot.deadline ? new Date(snapshot.deadline) : null },
      submitSource: actor.source as IPreorderSubmission["submitSource"],
      submittedBy: actorSubmittedBy(actor),
      resultPublishedToCustomer: false,
      publishedHash: null,
      unlockRequestNote: null,
      unlockRequestedAt: null,
      // A fresh registration window for this revision.
      mkOrder: { state: "pending", buyerOrder: null, attempts: 1, lastError: null, lockedAt: now, lastAttemptAt: now, lastSeen: null },
    };
  }
  let doc: IPreorderSubmission | null;
  try {
    doc = await writeDraft(slot, set, submit ? now : null, input.known).catch((err) => {
      // The same form wrote another row at this moment.
      if ((err as { constraint_name?: string }).constraint_name === "preorder_submissions_form_key_idx") return null;
      throw err;
    });
  } catch (err) {
    if (!connectionLost(err)) throw err;
    console.error("[preorder] could not confirm a write:", errorText(err));
    return {
      ok: false,
      status: 503,
      error: "unconfirmed",
      message: `We could not confirm that your preorder was ${submit ? "submitted" : "saved"}. Your entries are kept. Try again: it will not be ${submit ? "submitted" : "saved"} twice.`,
    };
  }
  // Nothing written: it was submitted meanwhile, or changed by another page.
  if (!doc) {
    const all = await partnerSubmissions(campaignId, partner.mkId);
    const other = ofThisForm(all) ?? all.find((s) => ("id" in slot ? s._id === slot.id : s.seq === slot.seq)) ?? null;
    if (input.known === undefined || other?.status !== "draft") return notADraft(other);
    return { ok: false, status: 409, error: "outdated", message: "This preorder was changed somewhere else meanwhile. Reload the page to see it.", doc: other };
  }
  if (submit && !doc.firstSubmittedAt) doc.firstSubmittedAt = now;

  // 3. Immediate Metakocka registration (the transition above holds the lock).
  let register: RegisterResult | null = null;
  if (submit) {
    register = await registerSalesOrder(doc._id, actor, {
      port: input.port,
      lockHeld: true,
      partner: partner.mk ?? null,
      now,
    });
    // The preorder is submitted, whatever happens to the database from here on: the answer
    // must not read as a failure, or it would be sent again.
    const id = doc._id;
    const read = () => findSubmission(id);
    const fresh = await (register.state === "pending" ? read() : retryLost(read)).catch((err) => {
      if (!connectionLost(err)) throw err;
      return null;
    });
    if (fresh) doc = fresh;
  }

  return { ok: true, doc, dropped, register };
}

// Re-price a SUBMITTED preorder from the campaign as it is now: resolve the partner's
// effective campaign again (prices, VAT, tiers) for the quantities they submitted and
// replace the frozen snapshot. Used for preorders that carry no pricing snapshot
// (submitted before VAT support) so they can still be registered in Metakocka, and
// as an explicit admin action. Never touches a preorder that already has an MK order.
export type RepriceResult = { ok: true; doc: IPreorderSubmission } | { ok: false; status: number; error: SubmitError | "has-order"; message: string };

export async function repriceSubmission(
  doc: IPreorderSubmission,
  opts: { vat?: VatConfig; now?: Date; partner?: MkPartner | null } = {}, // tests inject the partner
): Promise<RepriceResult> {
  if (doc.status !== "submitted") return { ok: false, status: 409, error: "invalid", message: "Only a submitted preorder can be re-priced." };
  if (doc.mkSalesOrder?.mkId && (!doc.mkOrder || doc.mkOrder.state === "created")) {
    return { ok: false, status: 409, error: "has-order", message: "This preorder already has a Metakocka order — detach it first." };
  }
  const campaignDoc = await findCampaign(doc.campaignId);
  if (!campaignDoc) return { ok: false, status: 404, error: "invalid", message: "Campaign not found." };

  const directory = await getMkCustomer(doc.partnerMkId);
  const mk = opts.partner !== undefined ? opts.partner : await getPartnerById(doc.partnerMkId);
  const partner: PartnerFacts = {
    mkId: doc.partnerMkId,
    countryIso: directory ? effectiveCountryIso(directory) : null,
    countrySource: directory?.countryIsoManual ? "manual" : directory?.countrySource ?? null,
    kind: directory ? customerKind(directory) : mk ? customerKind(mk) : null,
    mk,
  };
  const vat = opts.vat ?? (await getVatSettings());
  const effective = await loadEffectiveCampaignForPartner(campaignDoc, partner, { vat });
  const ctx = effective.pricing;
  if (!ctx || ctx.vat.rate == null) {
    return { ok: false, status: 422, error: "vat-missing", message: `No VAT rate is configured for ${ctx?.countryIso ?? "this customer's country"} — set it under Preorder → VAT rates first.` };
  }
  const rowsById = new Map(flattenRows(effective).map(({ row }) => [row.id, row]));
  const quantities: Record<string, number> = {};
  const lost: string[] = [];
  for (const l of doc.lines) {
    if (l.qty <= 0) continue;
    const row = rowsById.get(l.rowId);
    if (!row || row.unpriced) lost.push(l.code || l.rowId);
    else quantities[l.rowId] = l.qty;
  }
  // Never re-price away part of what the customer submitted.
  if (lost.length) {
    return {
      ok: false,
      status: 422,
      error: "invalid",
      message: `Cannot re-price: ${lost.length} submitted line${lost.length === 1 ? " is" : "s are"} no longer available to this customer (${lost.slice(0, 5).join(", ")}${lost.length > 5 ? ", …" : ""}). Restore the product / its price on the sheet, or unlock the preorder for the customer.`,
    };
  }
  if (Object.keys(quantities).length === 0) {
    return { ok: false, status: 422, error: "invalid", message: "The preorder has no lines to re-price." };
  }
  const now = opts.now ?? new Date();
  const snapshot = buildCommercialSnapshot(effective, quantities, now, vat);
  const totals = computePricedOrder(effective, quantities).totals;
  const fresh = await updateSubmission(doc._id, {
    totals,
    snapshot: { ...snapshot, resolvedAt: now, deadline: snapshot.deadline ? new Date(snapshot.deadline) : null },
  });
  return fresh ? { ok: true, doc: fresh } : { ok: false, status: 404, error: "invalid", message: "Preorder not found." };
}
