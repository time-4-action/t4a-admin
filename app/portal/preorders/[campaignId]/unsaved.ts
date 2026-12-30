// What the customer entered and the server has not confirmed yet, kept in this browser tab
// so that a reload, or signing in again, does not lose it. sessionStorage: another tab has
// its own form. Blocked storage only means that nothing is kept.
import type { PortalSubmission, PreorderTerms } from "@/types/preorder";

/** The state of a preorder as this page last read it; null = there was none. */
export type Known = { updatedAt: string | null; submittedAt: string | null } | null;

export type Unsaved = {
  known?: Known; // what the entries were made on
  formKey: string; // see lib/preorder-submit.ts
  partnerMkId: string; // whose entries: someone else may sign in in this tab
  quantities: Record<string, number>;
  terms: PreorderTerms;
  submitting: boolean; // a submit was sent and nobody knows whether it arrived
};

// `submissionId` is empty for a new preorder that has no id yet.
const name = (campaignId: string, account: string, submissionId: string) => `t4a.portal.preorder.${campaignId}.${account}.${submissionId || "new"}`;

export function readUnsaved(campaignId: string, account: string, submissionId: string): Unsaved | null {
  try {
    return JSON.parse(window.sessionStorage.getItem(name(campaignId, account, submissionId)) ?? "null") as Unsaved | null;
  } catch {
    return null;
  }
}

export function keepUnsaved(campaignId: string, account: string, submissionId: string, u: Unsaved): void {
  try {
    window.sessionStorage.setItem(name(campaignId, account, submissionId), JSON.stringify(u));
  } catch {
    /* blocked or full */
  }
}

/** Forgets the entries of a preorder, also those from before it had its id. */
export function forgetUnsaved(campaignId: string, account: string, submissionId: string): void {
  try {
    window.sessionStorage.removeItem(name(campaignId, account, ""));
    if (submissionId) window.sessionStorage.removeItem(name(campaignId, account, submissionId));
  } catch {
    /* blocked */
  }
}

export function knownState(s: PortalSubmission): Known {
  return s.id ? { updatedAt: s.updatedAt ?? null, submittedAt: s.submittedAt ?? null } : null;
}

type Entries = Pick<Unsaved, "quantities" | "terms">;

export function savedEntries(s: PortalSubmission): Entries {
  return { quantities: Object.fromEntries((s.lines ?? []).map((l) => [l.rowId, l.qty])), terms: s.terms ?? {} };
}

export type EntriesDiff = { rowIds: string[]; deliveryDate: boolean; comment: boolean };

export function compareEntries(a: Entries, b: Entries): EntriesDiff {
  const rows = new Set([...Object.keys(a.quantities), ...Object.keys(b.quantities)]);
  return {
    rowIds: [...rows].filter((id) => (a.quantities[id] || 0) !== (b.quantities[id] || 0)),
    deliveryDate: (a.terms.deliveryDate ?? "").slice(0, 10) !== (b.terms.deliveryDate ?? "").slice(0, 10),
    comment: (a.terms.comment ?? "") !== (b.terms.comment ?? ""),
  };
}

/**
 * What becomes of the entries on this page, given the preorder as the server has it now:
 *   mine       they are the latest, or say the same: go on with them
 *   arrived    the submit without an answer arrived, or the same was submitted: drop them
 *   choose     the saved draft was changed elsewhere since: the customer picks a version
 *   submitted  something else was submitted: show that, and keep them in sight
 * `ofForm`: the server's version was last written by this very form.
 */
export function settleEntries(u: Entries & Pick<Unsaved, "known" | "submitting">, server: PortalSubmission, ofForm: boolean): "mine" | "arrived" | "choose" | "submitted" {
  const now = knownState(server);
  const diff = compareEntries(u, savedEntries(server));
  const same = !diff.rowIds.length && !diff.deliveryDate && !diff.comment;
  if (server.status !== "draft") return same || (u.submitting && ofForm) ? "arrived" : "submitted";
  const submittedSince = (now?.submittedAt ?? null) !== (u.known?.submittedAt ?? null);
  if (submittedSince && u.submitting) return "arrived"; // …and it was unlocked since
  if (!now || same) return "mine";
  if (submittedSince) return "choose";
  return ofForm || now.updatedAt === (u.known?.updatedAt ?? null) ? "mine" : "choose";
}

export function newFormKey(): string {
  return Array.from(window.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}
