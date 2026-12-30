// Why a request of the preorder form was not taken, when that has nothing to do with the preorder.
export type Problem = "login" | "later";

export const PROBLEMS: Record<Problem, { title: string; text: string; button: string }> = {
  login: { title: "Please log in again", text: "Your login has ended. What you entered is kept in this tab.", button: "Log in" },
  later: { title: "This doesn't work right now", text: "Try again in a moment. What you entered is kept in this tab.", button: "Try again" },
};

export const isProblem = (v: unknown): v is Problem => v === "login" || v === "later";

/**
 * The JSON of an answer about a preorder. null when it can't be read, was cut off or, though a success, has no
 * preorder in it: then nobody knows whether anything was done.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function readAnswer(r: Response): Promise<any> {
  const data = await r.json().catch(() => null);
  return !data || typeof data !== "object" || (r.ok && !data.submission) ? null : data;
}

/** By the answer's status and, where it matters, its content; null = the answer is about the preorder. */
export function problemOf(status: number, data?: unknown): Problem | null {
  return status === 401 ? "login" : status >= 500 || data === null ? "later" : null;
}

/**
 * Whether the answer to a submit says what became of it. A 5xx or an unreadable one doesn't, and neither does "no
 * account": that is also the answer while the customer cannot be looked up. An ended login says it about this try,
 * not about one before it (`unconfirmed`).
 */
export function saysWhatHappened(status: number, data: { error?: string } | null, unconfirmed: boolean): boolean {
  const problem = problemOf(status, data);
  return problem === "login" ? !unconfirmed : !problem && data?.error !== "no-account";
}
