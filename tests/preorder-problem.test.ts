// What the open preorder form tells the customer when the login has ended or can't be checked.
// The answers are the real ones of the middleware.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { isProblem, PROBLEMS, problemOf, readAnswer, saysWhatHappened } from "@/app/portal/preorders/[campaignId]/problem";

const h = vi.hoisted(() => ({ out: false }));
vi.mock("@auth0/nextjs-auth0/server", async () => {
  const { NextResponse } = await import("next/server");
  let n = 0;
  return { Auth0Client: class { async getSession() { return h.out ? null : { user: { sub: "auth0|c" }, tokenSet: { idToken: `x.${btoa(`{"n":${n++}}`)}.x` } }; } async middleware() { return NextResponse.next(); } } };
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

it("no login at all: the same", async () => {
  h.out = true;
  const r = await ask(() => Response.json({ active: true }));
  h.out = false;
  expect(problemOf(r.status, await readAnswer(r))).toBe("login");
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

// An answer whose connection breaks after the first bytes.
const cut = (status: number) =>
  new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"submission":{"id":')); setTimeout(() => c.error(new Error("connection lost")), 1); } }), { status });

it("an answer that can't be read or was cut off says nothing about the preorder", async () => {
  const bad = [
    ...[200, 400, 409].flatMap((s) => [() => cut(s), () => new Response("<html>Error</html>", { status: s }), () => new Response("", { status: s }), () => new Response("null", { status: s })]),
    () => Response.json({}), // a success without a preorder
  ];
  for (const make of bad) {
    const r = make();
    const data = await readAnswer(r);
    expect([problemOf(r.status, data), saysWhatHappened(r.status, data, false)]).toEqual(["later", false]);
  }
});

it("what became of a submit", async () => {
  const says = async (r: Response, unconfirmed = false) => saysWhatHappened(r.status, await readAnswer(r), unconfirmed);
  expect(await says(Response.json({ submission: { id: "1" } }))).toBe(true);
  expect(await says(Response.json({ error: "below-minimum" }, { status: 400 }))).toBe(true);
  expect(await says(Response.json({ error: "no-account" }, { status: 403 }))).toBe(false);
  expect(await says(Response.json({ submission: { id: "1" } }, { status: 502 }))).toBe(false);
  // An ended login: this try was not taken, one before it may have been.
  for (const r of [() => Response.json({ error: "Log in again." }, { status: 401 }), () => new Response("", { status: 401 })]) {
    expect(await says(r())).toBe(true);
    expect(await says(r(), true)).toBe(false);
  }
});
