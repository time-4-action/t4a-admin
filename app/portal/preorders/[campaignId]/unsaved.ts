// What the customer entered and the server has not confirmed yet, kept in this browser tab
// so that a reload, or signing in again, does not lose it. sessionStorage: another tab has
// its own form. Blocked storage only means that nothing is kept.
import type { PreorderTerms } from "@/types/preorder";

export type Unsaved = {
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

export function newFormKey(): string {
  return Array.from(window.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}
