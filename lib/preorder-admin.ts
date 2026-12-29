import "server-only";

// lib/preorder-admin.ts
//
// Staff write actions on preorder campaigns / submissions, shared by the admin UI's
// routes (app/api/admin/preorder/**) and the T4A agent's write routes
// (app/api/agent/**). Both callers go through these functions so validation, the
// Metakocka side effects (lib/preorder-mk.ts) and the state rules are identical; the
// routes only map the results to their JSON responses.

import { getSql } from "@/lib/db";
import { findCampaign, findSubmission, grantAccess, hasSubmission, toCampaignView, toId } from "@/lib/preorder";
import {
  CHANGED_MEANWHILE,
  detachSalesOrder,
  publishResult,
  readSubmissionOrder,
  registerSalesOrder,
  type RegisterResult,
  type SubmitActor,
  unlockUnregistered,
} from "@/lib/preorder-mk";
import { repriceSubmission } from "@/lib/preorder-submit";
import { getMkCustomer } from "@/lib/mk-customers";
import { getPartnerById } from "@/lib/metakocka";
import { computeConfirmedTotals, isRegistrationStale, type AllocationResult, type CampaignStatus, type LineStatus, type SubmissionStatus } from "@/types/preorder";
import type { IPreorderCampaign } from "@/models/preorder-campaign";
import { submissions, type IPreorderSubmission } from "@/models/preorder-submission";

export const CAMPAIGN_STATUSES: CampaignStatus[] = ["draft", "open", "closed"];
const LINE_STATUSES: LineStatus[] = ["pending", "confirmed", "backorder", "cancelled"];
const SUB_STATUSES: SubmissionStatus[] = ["draft", "submitted", "confirmed", "closed"];

// ── campaign status ───────────────────────────────────────────────────────────

// The status / deadline part of the campaign builder's save (PATCH). An unknown
// status is ignored; `deadline` is applied only when the key is present.
export function applyCampaignStatus(doc: IPreorderCampaign, body: { status?: unknown; deadline?: string | null }): void {
  if (typeof body.status === "string" && (CAMPAIGN_STATUSES as string[]).includes(body.status)) {
    doc.status = body.status as CampaignStatus;
  }
  if ("deadline" in body) doc.deadline = body.deadline ? new Date(body.deadline) : null;
}

// ── submission: status / unlock / unlock request (admin PATCH) ───────────────

export type SubmissionPatch = {
  status?: SubmissionStatus;
  lines?: { rowId: string; confirmedQty?: number | null; lineStatus?: LineStatus }[];
  dismissUnlockRequest?: boolean;
  detachOrder?: { deleteInMk?: boolean; reason?: string | null };
};

export type SubmissionPatchResult =
  | { ok: true; doc: IPreorderSubmission }
  | { ok: false; status: number; body: Record<string, unknown> };

//   • status changes ("draft" = unlock for the customer). Unlocking a submission that
//     carries a Metakocka order requires `detachOrder` (the order is moved to history,
//     optionally deleted in MK) and is refused while a registration is in flight. After
//     a registration that did not succeed the order is looked up in Metakocka first.
//   • dismissUnlockRequest
//   • legacy per-line fulfilment (confirmedQty / lineStatus) for old submissions.
export async function patchSubmission(id: string, body: SubmissionPatch, actor: SubmitActor): Promise<SubmissionPatchResult> {
  let doc = await findSubmission(id);
  if (!doc) return { ok: false, status: 404, body: { error: "not found" } };

  let status: SubmissionStatus | null = null;
  let unlocked = false; // done already: the customer may have submitted again since
  if (body.status && SUB_STATUSES.includes(body.status)) {
    if (body.status === "draft" && doc.status !== "draft") {
      const hasOrder = !!doc.mkSalesOrder?.mkId;
      if (hasOrder && !body.detachOrder) {
        return {
          ok: false,
          status: 409,
          body: { error: "order-attached", message: "This preorder has a Metakocka order. Detach it to unlock.", countCode: doc.mkSalesOrder?.countCode },
        };
      }
      if (hasOrder) {
        // Moves the order to history (refuses while a registration is genuinely in flight).
        const res = await detachSalesOrder(doc, {
          deleteInMk: !!body.detachOrder?.deleteInMk,
          actor,
          reason: body.detachOrder?.reason ?? "unlocked for customer",
        });
        if (!res.ok) return { ok: false, status: res.status, body: { error: res.error, message: res.message } };
      } else if (doc.mkOrder) {
        const res = await unlockUnregistered(doc, actor);
        if (!res.ok) return { ok: false, status: res.status, body: { error: res.error, message: res.message, countCode: res.countCode } };
      }
      unlocked = hasOrder || !!doc.mkOrder;
      const reloaded = await findSubmission(id);
      if (!reloaded) return { ok: false, status: 404, body: { error: "not found" } };
      doc = reloaded;
    }
    // Only a real change is written: "draft" sent for a draft must not reopen a preorder
    // the customer submits at this moment.
    if (!unlocked && body.status !== doc.status) status = body.status;
  }

  const patchByRow = Array.isArray(body.lines) ? new Map(body.lines.map((l) => [l.rowId, l])) : null;
  // Legacy confirmed totals from the campaign's prices + current fulfilment.
  const campaignDoc = patchByRow ? await findCampaign(doc.campaignId) : null;

  // On the current record under its row lock: the customer, the Metakocka registration
  // and another admin may all be writing to it.
  const done = await submissions.edit(doc, (d) => {
    // Registered since it was read (only a preorder without any order gets here).
    if (status === "draft" && (d.mkOrder || d.mkSalesOrder)) return false;
    if (status) d.status = status;

    // Unlocking (→ draft) fulfils the customer's request; dismissing clears it too.
    if (body.dismissUnlockRequest || d.status === "draft") {
      d.unlockRequestNote = null;
      d.unlockRequestedAt = null;
    }

    if (!patchByRow) return true;
    for (const line of d.lines) {
      const p = patchByRow.get(line.rowId);
      if (!p) continue;
      if ("confirmedQty" in p) {
        line.confirmedQty =
          p.confirmedQty === null || p.confirmedQty === undefined
            ? null
            : Math.max(0, Number(p.confirmedQty) || 0);
      }
      if (p.lineStatus && LINE_STATUSES.includes(p.lineStatus)) {
        line.lineStatus = p.lineStatus;
      }
    }
    if (campaignDoc) {
      const quantities: Record<string, number> = {};
      const confirmed: Record<string, { confirmedQty: number | null; lineStatus: LineStatus }> = {};
      for (const l of d.lines) {
        quantities[l.rowId] = l.qty;
        confirmed[l.rowId] = { confirmedQty: l.confirmedQty ?? null, lineStatus: l.lineStatus ?? "pending" };
      }
      d.confirmedTotals = computeConfirmedTotals(toCampaignView(campaignDoc), quantities, confirmed);
    }
    return true;
  });
  if (!done) return { ok: false, status: 409, body: { error: "changed", message: CHANGED_MEANWHILE } };
  return { ok: true, doc };
}

// ── submission: register / retry the Metakocka sales order ────────────────────

export type RegisterOrderOutcome =
  | { kind: "not-found" }
  // Refused before anything was sent to Metakocka (`doc` = the submission as it is).
  | { kind: "refused"; status: number; error: string; doc: IPreorderSubmission | null }
  // Registration ran: 200 created, 409 still pending, 502 failed.
  | { kind: "ran"; status: number; doc: IPreorderSubmission; result: RegisterResult; allocation: AllocationResult | null };

// The order is built from the FROZEN snapshot (exactly what the customer submitted);
// the service looks the order up by its idempotency key before creating, so calling
// this twice never creates two orders. Refused (409) unless the preorder is submitted
// and has no order yet. A preorder without a pricing snapshot, or one `reprice` is
// asked for, is re-priced from the campaign as it is now first.
export async function registerSubmissionOrder(id: string, opts: { reprice?: boolean }, actor: SubmitActor): Promise<RegisterOrderOutcome> {
  const doc = await findSubmission(id);
  if (!doc) return { kind: "not-found" };
  if (doc.status !== "submitted") {
    return { kind: "refused", status: 409, error: "Only a submitted preorder can be registered in Metakocka.", doc: null };
  }
  if (doc.mkSalesOrder?.mkId && (!doc.mkOrder || doc.mkOrder.state === "created")) {
    return { kind: "refused", status: 409, error: "A sales order already exists for this submission.", doc };
  }
  // Metakocka may be storing the order with the prices as they are.
  if (doc.mkOrder?.state === "pending" && !isRegistrationStale(doc.mkOrder)) {
    return { kind: "ran", status: 409, doc, result: { state: "pending", error: "registration already in progress" }, allocation: null };
  }
  if (opts.reprice || !doc.snapshot?.pricing) {
    const rp = await repriceSubmission(doc);
    if (!rp.ok) return { kind: "refused", status: rp.status, error: rp.message, doc };
  }
  const result = await registerSalesOrder(doc._id, actor);
  const fresh = (await findSubmission(id)) ?? doc;
  const allocation = result.state === "created" ? await readSubmissionOrder(fresh, { fresh: true }) : null;
  const status = result.state === "created" ? 200 : result.state === "pending" ? 409 : 502;
  return { kind: "ran", status, doc: fresh, result, allocation };
}

// ── submission: show / hide the order to the customer ─────────────────────────

export type PublishOutcome =
  | { ok: true; doc: IPreorderSubmission; allocation: AllocationResult }
  | { ok: false; status: number; error: string };

// Publishing re-reads the live order first: a deleted order cannot be published, and
// the order's fingerprint is remembered so later MK edits show up as "changed since
// publish" for admins.
export async function publishSubmission(id: string, published: boolean, actor: SubmitActor): Promise<PublishOutcome> {
  const doc = await findSubmission(id);
  if (!doc) return { ok: false, status: 404, error: "not found" };
  const res = await publishResult(doc, published, actor);
  if (!res.ok) return res;
  const fresh = (await findSubmission(id)) ?? doc;
  const allocation = await readSubmissionOrder(fresh);
  return { ok: true, doc: fresh, allocation };
}

// ── campaign access (the invite grant, given / taken by hand) ─────────────────

export type AccessOutcome = { ok: true; access: boolean } | { ok: false; status: number; error: string };

// Unlock the campaign for this customer (idempotent).
export async function grantCampaignAccess(campaignId: string, partnerMkId: string): Promise<AccessOutcome> {
  const campaign = await findCampaign(campaignId);
  if (!campaign) return { ok: false, status: 404, error: "not found" };
  const directory = await getMkCustomer(partnerMkId);
  const partner = directory
    ? { name: directory.name, email: directory.emails?.[0] }
    : await getPartnerById(partnerMkId).then((p) => (p ? { name: p.name, email: p.emails?.[0] } : null));
  if (!partner) return { ok: false, status: 404, error: "Partner not found in Metakocka" };
  await grantAccess(campaign._id, { mkId: partnerMkId, ...partner });
  return { ok: true, access: true };
}

// Take the access away again. Refused once the customer has a preorder (a submission
// carries access by itself; unlock / delete the preorder first).
export async function revokeCampaignAccess(campaignId: string, partnerMkId: string): Promise<AccessOutcome> {
  const id = toId(campaignId);
  if (!id) return { ok: false, status: 404, error: "not found" };
  if (await hasSubmission(id, partnerMkId)) return { ok: false, status: 409, error: "This customer already has a preorder in this campaign — access cannot be removed." };
  await getSql()`DELETE FROM preorder_access WHERE campaign_id = ${id} AND partner_mk_id = ${partnerMkId}`;
  return { ok: true, access: false };
}
