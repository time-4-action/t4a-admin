// Why a request of the preorder form was not taken, when that has nothing to do with the preorder.
export type Problem = "login" | "later";

export const PROBLEMS: Record<Problem, { title: string; text: string; button: string }> = {
  login: { title: "Please log in again", text: "Your login has ended. What you entered is kept in this tab.", button: "Log in" },
  later: { title: "This doesn't work right now", text: "Try again in a moment. What you entered is kept in this tab.", button: "Try again" },
};

export const isProblem = (v: unknown): v is Problem => v === "login" || v === "later";

/** By the answer's status; null = the answer is about the preorder. */
export function problemOf(status: number): Problem | null {
  return status === 401 ? "login" : status >= 500 ? "later" : null;
}
