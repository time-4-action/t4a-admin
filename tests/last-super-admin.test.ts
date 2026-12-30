// Somebody always stays super admin. The routes run as the page and as the agent call them, against
// people and roles in memory that really change.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = await vi.hoisted(async () => ({
  // Who is signed in, per request: two people can be at it at once.
  me: new (await import("node:async_hooks")).AsyncLocalStorage<string>(),
  users: new Map<string, { user_id: string; blocked?: boolean }>(),
  roles: new Map<string, string>(),
  held: new Map<string, Set<string>>(), // role id -> user ids
}));

vi.mock("@auth0/nextjs-auth0/server", () => ({
  Auth0Client: class {
    async getSession() {
      const claims = Buffer.from(JSON.stringify({ "https://time-4-action.com/roles": ["admin"], iat: Date.now() / 1000 })).toString("base64url");
      const me = h.me.getStore();
      return me ? { user: { sub: me }, tokenSet: { idToken: `x.${claims}.x` }, internal: { sid: me } } : null;
    }
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/mgmt", () => {
  // Every answer takes a moment, so two requests at once really overlap.
  const later = async <T,>(f: () => T) => { await new Promise((r) => setTimeout(r, 5)); return f(); };
  const page = <T,>(data: T[]) => ({ data, async *[Symbol.asyncIterator]() { yield* data; } });
  const rolesOf = (id: string) => [...h.roles].filter(([r]) => h.held.get(r)?.has(id)).map(([r, name]) => ({ id: r, name }));
  return {
    getMgmtClient: () => ({
      users: {
        get: (id: string) => later(() => h.users.get(id) ?? (() => { throw Object.assign(new Error("not found"), { statusCode: 404 }); })()),
        delete: (id: string) => later(() => { h.users.delete(id); for (const s of h.held.values()) s.delete(id); }),
        roles: {
          list: (id: string) => later(() => page(rolesOf(id))),
          assign: (id: string, b: { roles: string[] }) => later(() => b.roles.forEach((r) => h.held.set(r, (h.held.get(r) ?? new Set()).add(id)))),
          delete: (id: string, b: { roles: string[] }) => later(() => b.roles.forEach((r) => h.held.get(r)?.delete(id))),
        },
      },
      roles: {
        list: () => later(() => page([...h.roles].map(([id, name]) => ({ id, name })))),
        get: (id: string) => later(() => ({ id, name: h.roles.get(id) })),
        update: (id: string, r: { name?: string }) => later(() => { if (r.name) h.roles.set(id, r.name); return { id, name: h.roles.get(id) }; }),
        delete: (id: string) => later(() => void h.roles.delete(id)),
        users: { list: (id: string) => later(() => page([...(h.held.get(id) ?? [])].map((u) => ({ user_id: u })))) },
      },
    }),
  };
});

import { matchRoute } from "@/lib/agent-bridge";
import type { BridgeMethod } from "@/lib/agent-bridge-types";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import * as bridge from "@/app/api/agent/admin/route";

type Call = (me: string, method: string, path: string, body?: unknown) => Promise<{ status: number; body: { error?: string } }>;

const page: Call = async (me, method, path, body) => {
  const hit = matchRoute(path)!;
  const res = await h.me.run(me, () => hit.route.mod[method as BridgeMethod]!(new NextRequest(`http://admin.test${path}`, { method, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }), { params: Promise.resolve(hit.params) }));
  return { status: res.status, body: await res.json() };
};
const agent: Call = async (me, method, path, body) => {
  const res = await bridge.POST(new Request("http://admin.test/api/agent/admin", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.AGENT_WRITE_TOKEN}` },
    body: JSON.stringify({ actor: { sub: me, name: "Me" }, method, path, body: method === "GET" ? undefined : (body ?? {}) }),
  }));
  return { status: res.status, body: await res.json() };
};

const user = (id: string) => `/api/admin/users/auth0%7C${id}`;
const LAST = { status: 409, body: { error: "This is the last super admin. Make someone else a super admin first." } };
// Every way to take a super admin away: [what, method, path below the user, body].
const WAYS: [string, string, string, object][] = [
  ["delete", "DELETE", "", {}],
  ["block", "PATCH", "", { blocked: true }],
  ["take the role", "PATCH", "/roles", { remove: ["r-admin"] }],
];
const superAdmins = () => [...h.held.get("r-admin")!].filter((id) => !h.users.get(id)?.blocked);

beforeAll(() => {
  Object.assign(process.env, { AUTH0_ISSUER_BASE_URL: "https://tenant.eu.auth0.com", AUTH0_SECRET: "test", AGENT_WRITE_TOKEN: "w".repeat(64) });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    await new Promise((r) => setTimeout(r, 5));
    if (url.endsWith("/oauth/token")) return Response.json({ access_token: "t", expires_in: 3600 });
    Object.assign(h.users.get(decodeURIComponent(url.split("/").at(-1)!))!, JSON.parse(String(init?.body)));
    return Response.json({});
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  delete process.env.AGENT_WRITE_TOKEN;
});
beforeEach(() => {
  invalidateAuth0Cache();
  h.users.clear();
  for (const id of ["ana", "bor", "plain"]) h.users.set(`auth0|${id}`, { user_id: `auth0|${id}` });
  h.roles = new Map([["r-admin", "admin"], ["r-export", "export"]]);
  h.held = new Map([["r-admin", new Set(["auth0|ana", "auth0|bor"])]]);
});

describe.each([
  ["the page", "tenant.eu.auth0.com", page], ["the agent", "tenant.eu.auth0.com", agent],
  ["the page", "login.example.com", page], ["the agent", "login.example.com", agent],
] as [string, string, Call][])("through %s, %s", (_name, login, call) => {
  beforeAll(() => void (process.env.AUTH0_DOMAIN = login));

  it("nobody deletes their own account", async () => {
    expect(await call("auth0|ana", "DELETE", user("ana"))).toEqual({ status: 400, body: { error: "You can't delete your own account." } });
    expect(h.users.size).toBe(3);
  });

  it("the role admin is not renamed or deleted, its description can change", async () => {
    const role = "/api/admin/roles/r-admin";
    for (const name of ["boss", "Admin"]) expect((await call("auth0|ana", "PATCH", role, { name })).status, name).toBe(400);
    expect((await call("auth0|ana", "DELETE", role)).status).toBe(400);
    expect(h.roles.get("r-admin")).toBe("admin");
    expect((await call("auth0|ana", "PATCH", role, { name: "admin", description: "All" })).status).toBe(200);
    expect((await call("auth0|ana", "DELETE", "/api/admin/roles/r-export")).status).toBe(200);
  });

  // Someone who lost the role or was blocked a moment ago: the login, or the agent's lookup, still says super admin.
  async function justLost(how: "role" | "blocked") {
    h.users.set("auth0|old", { user_id: "auth0|old" });
    h.held.get("r-admin")!.add("auth0|old");
    invalidateAuth0Cache();
    expect((await call("auth0|old", "GET", "/api/admin/roles")).status).toBe(200);
    if (how === "role") h.held.get("r-admin")!.delete("auth0|old");
    else h.users.get("auth0|old")!.blocked = true;
  }

  it.each(WAYS)("%s: works for one of two, not for the last one", async (_what, method, below, body) => {
    expect((await call("auth0|ana", method, user("bor") + below, body)).status).toBe(200);
    for (const how of ["role", "blocked"] as const) {
      await justLost(how);
      expect(await call("auth0|old", method, user("ana") + below, body), how).toEqual(LAST);
      expect(superAdmins()).toEqual(["auth0|ana"]);
    }
  });

  it.each(WAYS)("%s: two who do it to each other at once: one stays", async (_what, method, below, body) => {
    const both = await Promise.all([call("auth0|ana", method, user("bor") + below, body), call("auth0|bor", method, user("ana") + below, body)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(superAdmins()).toHaveLength(1);
  });

  it("everyone else is deleted and blocked as before", async () => {
    h.held.get("r-admin")!.delete("auth0|bor");
    expect((await call("auth0|ana", "PATCH", user("plain"), { blocked: true })).status).toBe(200);
    expect((await call("auth0|ana", "DELETE", user("plain"))).status).toBe(200);
    expect([...h.users.keys()]).toEqual(["auth0|ana", "auth0|bor"]);
  });
});
