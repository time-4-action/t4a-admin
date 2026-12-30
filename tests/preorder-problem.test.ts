// What the open preorder form tells the customer when the login has ended or can't be checked.
// The answers are the real ones of the middleware.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { isProblem, PROBLEMS, problemOf } from "@/app/portal/preorders/[campaignId]/problem";

vi.mock("@auth0/nextjs-auth0/server", async () => {
  const { NextResponse } = await import("next/server");
  let n = 0;
  return { Auth0Client: class { async getSession() { return { user: { sub: "auth0|c" }, tokenSet: { idToken: `x.${btoa(`{"n":${n++}}`)}.x` } }; } async middleware() { return NextResponse.next(); } } };
});
import { proxy } from "@/lib/proxy";

beforeAll(() => {
  Object.assign(process.env, { AUTH0_DOMAIN: "login.example.com", AUTH0_SECRET: "test", AUTH0_CLIENT_ID: "x", AUTH0_CLIENT_SECRET: "x" });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(() => vi.unstubAllGlobals());

const ask = async (check: () => Response) => {
  vi.stubGlobal("fetch", async () => check());
  return proxy(new NextRequest("http://admin.test/api/portal/preorder/submissions", { method: "POST" }));
};

it("an ended login: log in again, and the entries are kept", async () => {
  const problem = problemOf((await ask(() => Response.json({ active: false }))).status);
  expect(problem).toBe("login");
  expect(PROBLEMS.login).toMatchObject({ title: "Please log in again", text: expect.stringContaining("What you entered is kept") });
});

it("a login that can't be checked: try again in a moment, and the entries are kept", async () => {
  const problem = problemOf((await ask(() => new Response(null, { status: 502 }))).status);
  expect(problem).toBe("later");
  expect(PROBLEMS.later.text).toMatch(/Try again in a moment.*What you entered is kept/);
});

it("answers about the preorder itself stay what they are", () => {
  for (const status of [200, 400, 403, 404, 409]) expect(problemOf(status), String(status)).toBeNull();
  for (const error of ["not-found", "no-account", "Save failed", null]) expect(isProblem(error)).toBe(false);
});
