// The user and role routes, called both ways they can be: by a signed-in browser through
// the middleware, and by the agent bridge. Auth0 is an in-memory stand-in; nothing leaves
// the process.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Role = { id: string; name: string; description?: string };
const h = vi.hoisted(() => ({
  session: null as unknown,
  users: new Map<string, { user_id: string; name: string; email?: string; picture?: string }>(),
  roles: new Map<string, { id: string; name: string; description?: string }>(),
  held: new Map<string, Set<string>>(),
  calls: [] as string[],
  down: false,
}));

vi.mock("@auth0/nextjs-auth0/server", async () => {
  const { NextResponse } = await import("next/server");
  return {
    Auth0Client: class {
      async getSession() { return h.session; }
      async middleware() { return NextResponse.next(); }
    },
  };
});
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
// The real chat tables; a write to them counts as a change like one in Auth0.
vi.mock("@/lib/chat-db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/chat-db")>();
  return {
    ...real,
    saveLimit: async (...a: Parameters<typeof real.saveLimit>) => { h.calls.push("limit"); return real.saveLimit(...a); },
    purgeChatUser: async (id: string) => { h.calls.push("purge"); return real.purgeChatUser(id); },
  };
});
vi.mock("@/lib/mgmt", () => {
  const page = <T,>(data: T[]) => ({ data, async *[Symbol.asyncIterator]() { yield* data; } });
  const up = () => { if (h.down) throw Object.assign(new Error("Auth0 is down"), { statusCode: 503 }); };
  const found = <T,>(v: T | undefined) => { up(); if (!v) throw Object.assign(new Error("not found"), { statusCode: 404 }); return v; };
  const log = (s: string) => void h.calls.push(s);
  return {
    getMgmtClient: () => ({
      users: {
        list: async () => page([...h.users.values()]),
        get: async (id: string) => found(h.users.get(id)),
        create: async (u: object) => { log(`create ${JSON.stringify(u)}`); return { user_id: "auth0|new" }; },
        delete: async (id: string) => log(`delete ${id}`),
        roles: {
          list: async (id: string) => { up(); return page([...(h.held.get(id) ?? [])].map((r) => h.roles.get(r)!)); },
          assign: async (id: string, b: { roles: string[] }) => log(`assign ${id} ${b.roles}`),
          delete: async (id: string, b: { roles: string[] }) => log(`remove ${id} ${b.roles}`),
        },
      },
      roles: {
        list: async () => page([...h.roles.values()]),
        get: async (id: string) => found(h.roles.get(id)),
        create: async (r: { name: string }) => { log(`role-create ${r.name}`); return { id: "rol_new", ...r }; },
        update: async (id: string, r: { name?: string }) => { log(`role-update ${id} ${r.name}`); return { id, ...r }; },
        delete: async (id: string) => log(`role-delete ${id}`),
        users: { list: async (id: string) => page([...h.held].filter(([, s]) => s.has(id)).map(([u]) => ({ user_id: u }))) },
        permissions: {
          list: async () => page([]),
          add: async (id: string) => log(`perm-add ${id}`),
          delete: async (id: string) => log(`perm-delete ${id}`),
        },
      },
    }),
  };
});

import { proxy } from "@/lib/proxy";
import { ROLE_CLAIM } from "@/lib/access";
import { matchRoute } from "@/lib/agent-bridge";
import type { BridgeMethod } from "@/lib/agent-bridge-types";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import { clearDb, startDb, stopDb } from "./helpers/db";
import { seedConversation, seedLimit, seedUsage } from "./helpers/seed";
import * as bridge from "@/app/api/agent/admin/route";

const role = (name: string) => `rol_${name.toLowerCase().replace(/\W+/g, "_")}`;
const ROLES = ["admin", "user-admin", "access-admin", "ai-admin", "warranty-admin", "partners-admin", "automation-admin", "builder-admin", "documents-admin", "preorder-admin", "customers-admin", "agent-admin", "AI User", "export", "dev"];
const SECTION_ONLY = ["warranty-admin", "partners-admin", "automation-admin", "builder-admin", "documents-admin", "preorder-admin", "customers-admin"];

function person(id: string, ...roles: string[]) {
  h.users.set(`auth0|${id}`, { user_id: `auth0|${id}`, name: id, email: `${id}@example.com`, picture: "https://example.com/p.png" });
  h.held.set(`auth0|${id}`, new Set(roles.map(role)));
}

beforeAll(async () => {
  await startDb();
  Object.assign(process.env, {
    AUTH0_SECRET: "test", AUTH0_ISSUER_BASE_URL: "https://auth.invalid", AUTH0_CLIENT_ID: "x", AUTH0_MGMT_CLIENT_ID: "x", AUTH0_MGMT_CLIENT_SECRET: "x",
    AGENT_WRITE_TOKEN: "w".repeat(64), AGENT_READ_TOKEN: "r".repeat(64),
  });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "https://auth.invalid/oauth/token") return Response.json({ access_token: "t", expires_in: 3600 });
    if (url.startsWith("https://auth.invalid/")) {
      h.calls.push(`${init?.method} ${decodeURIComponent(new URL(url).pathname)} ${init?.body}`);
      return Response.json({});
    }
    throw new Error(`unexpected request to ${url}`);
  });
});
afterAll(async () => {
  await stopDb();
  vi.unstubAllGlobals();
  for (const k of ["AGENT_WRITE_TOKEN", "AGENT_READ_TOKEN"]) delete process.env[k];
});
beforeEach(async () => {
  await clearDb();
  await seedUsage([{ userId: "auth0|plain", modelId: "m", totalCostUsd: 7 }]);
  await seedLimit({ userId: "auth0|plain", limitUsd: 5, period: "daily" });
  await seedConversation({ userId: "auth0|plain", title: "Private", messages: [{ role: "user", content: "hello" }] });
  invalidateAuth0Cache();
  h.calls.length = 0;
  h.down = false;
  h.users.clear();
  h.held.clear();
  h.roles.clear();
  for (const name of ROLES) h.roles.set(role(name), { id: role(name), name } satisfies Role);
  person("plain", "AI User");
  person("boss", "admin");
  person("keeper", "warranty-admin");
  person("dev", "dev");
  person("other-app", "agent-admin");
});

type Caller = (roles: string[], method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

// The middleware first; when it lets the request through, the route itself.
const browser: Caller = async (roles, method, path, body) => {
  const claims = Buffer.from(JSON.stringify({ [ROLE_CLAIM]: roles })).toString("base64url");
  h.session = { user: { sub: "auth0|me", email: "me@example.com" }, tokenSet: { idToken: `x.${claims}.x` } };
  const req = () => new NextRequest(`http://admin.test${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  const gate = await proxy(req());
  if (gate.headers.get("x-middleware-next") !== "1") return { status: gate.status, body: await gate.json().catch(() => null) };
  const hit = matchRoute(path)!;
  const res = await hit.route.mod[method as BridgeMethod]!(req(), { params: Promise.resolve(hit.params) });
  return { status: res.status, body: await res.json() };
};

const agent: Caller = async (roles, method, path, body) => {
  h.session = null;
  person("me", ...roles);
  invalidateAuth0Cache();
  const res = await bridge.POST(new Request("http://admin.test/api/agent/admin", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.AGENT_WRITE_TOKEN}` },
    body: JSON.stringify({ actor: { sub: "auth0|me", name: "Me" }, method, path, body }),
  }));
  return { status: res.status, body: await res.json() };
};

const U = "/api/admin/users";
const PLAIN = `${U}/auth0%7Cplain`, BOSS = `${U}/auth0%7Cboss`, KEEPER = `${U}/auth0%7Ckeeper`, ME = `${U}/auth0%7Cme`;
const R = "/api/admin/roles";

describe.each([["browser", browser], ["agent bridge", agent]] as [string, Caller][])("%s", (_name, call) => {
  const changed = () => h.calls.length;

  describe("section roles without Users or Access", () => {
    const all: [string, string, unknown?][] = [
      ["GET", U], ["POST", U, { name: "N", email: "n@example.com", password: "p" }], ["PATCH", PLAIN, { name: "N" }], ["DELETE", PLAIN, {}],
      ["POST", `${PLAIN}/send-password-reset`, {}], ["GET", `${PLAIN}/conversations`], ["PUT", `${PLAIN}/limit`, { limitUsd: 1, period: "daily" }],
      ["GET", `${PLAIN}/roles`], ["PATCH", `${PLAIN}/roles`, { assign: [role("export")] }],
      ["GET", R], ["POST", R, { name: "x" }], ["PATCH", `${R}/${role("export")}`, { name: "y" }], ["DELETE", `${R}/${role("export")}`],
      ["POST", `${R}/${role("export")}/permissions`, { permissions: [{}] }],
    ];
    it.each(SECTION_ONLY)("%s is refused everywhere", async (r) => {
      for (const [method, path, body] of all) expect((await call([r], method, path, body)).status, `${method} ${path}`).toBe(403);
      expect(changed()).toBe(0);
    });
  });

  describe("user list", () => {
    it("Users gets all fields, Access only who people are and their roles", async () => {
      const full = await call(["user-admin"], "GET", U);
      expect(full.status).toBe(200);
      expect(full.body.find((u: any) => u.id === "auth0|plain")).toMatchObject({ totalCostUsd: 7, limit: { limitUsd: 5 }, picture: expect.any(String) });
      const few = await call(["access-admin"], "GET", U);
      expect(few.body.find((u: any) => u.id === "auth0|plain")).toEqual({ id: "auth0|plain", name: "plain", email: "plain@example.com", roles: ["AI User"] });
      for (const r of [full, few]) expect(r.body.some((u: any) => u.id === "auth0|dev")).toBe(false);
      expect((await call(["access-admin", "user-admin"], "GET", U)).body[0]).toHaveProperty("totalCostUsd");
      expect((await call(["ai-admin"], "GET", U)).status).toBe(403);
    });
  });

  describe("conversations and limits", () => {
    it("conversations are for Users only, limits for Users and AI", async () => {
      expect((await call(["user-admin"], "GET", `${PLAIN}/conversations`)).body).toMatchObject([{ title: "Private" }]);
      expect((await call(["admin"], "GET", `${PLAIN}/conversations`)).status).toBe(200);
      for (const r of ["ai-admin", "access-admin"]) expect((await call([r], "GET", `${PLAIN}/conversations`)).status).toBe(403);
      for (const r of ["user-admin", "ai-admin", "admin"]) expect((await call([r], "PUT", `${PLAIN}/limit`, { limitUsd: 1, period: "daily" })).status).toBe(200);
      expect((await call(["access-admin"], "PUT", `${PLAIN}/limit`, { limitUsd: 1, period: "daily" })).status).toBe(403);
    });
  });

  describe("creating and changing a user", () => {
    it("creates with the form's fields only", async () => {
      const form = { name: "N", username: "n", email: "n@example.com", password: "p" };
      expect((await call(["user-admin"], "POST", U, form)).status).toBe(201);
      expect(JSON.parse(h.calls[0].slice(7))).toEqual({ connection: "Username-Password-Authentication", ...form });
      h.calls.length = 0;
      for (const extra of [{ connection: "other" }, { app_metadata: {} }, { email: 5 }, { email: "" }]) {
        expect((await call(["admin"], "POST", U, { ...form, ...extra })).status, JSON.stringify(extra)).toBe(400);
      }
      expect((await call(["access-admin"], "POST", U, form)).status).toBe(403);
      expect(changed()).toBe(0);
    });

    it("sends on the named fields and refuses the rest", async () => {
      const form = { name: "New", email: "plain@example.com", picture: "https://example.com/n.png" };
      expect((await call(["user-admin"], "PATCH", PLAIN, form)).status).toBe(200);
      expect(h.calls).toEqual([`PATCH /api/v2/users/auth0|plain ${JSON.stringify({ name: "New", picture: form.picture })}`]);
      h.calls.length = 0;
      for (const bad of [{ app_metadata: { a: 1 } }, { user_metadata: {} }, { email_verified: true }, { connection: "x" }, { name: { a: 1 } }, { name: "" }, { email: ["a@example.com"] }, { email: "nope" }, { picture: "javascript:1" }, { blocked: "no" }, [], null, "x"]) {
        expect((await call(["admin"], "PATCH", PLAIN, bad)).status, JSON.stringify(bad)).toBe(400);
      }
      expect(changed()).toBe(0);
    });

    it("email: a plain user's by Users, an admin's by a super admin only", async () => {
      expect((await call(["user-admin"], "PATCH", PLAIN, { email: "new@example.com" })).status).toBe(200);
      expect(changed()).toBe(1);
      for (const target of [BOSS, KEEPER]) expect((await call(["user-admin"], "PATCH", target, { name: "x", email: "new@example.com" })).status).toBe(403);
      expect(changed()).toBe(1);
      // The form sends the address along when only the name changes.
      expect((await call(["user-admin"], "PATCH", KEEPER, { name: "x", email: "keeper@example.com" })).status).toBe(200);
      expect(h.calls[1]).toBe('PATCH /api/v2/users/auth0|keeper {"name":"x"}');
      expect((await call(["admin"], "PATCH", KEEPER, { email: "new@example.com" })).status).toBe(200);
      expect(changed()).toBe(3);
    });

    it("password and blocked: super admin only", async () => {
      for (const target of [PLAIN, KEEPER]) for (const body of [{ password: "p" }, { blocked: true }]) {
        expect((await call(["user-admin"], "PATCH", target, body)).status).toBe(403);
      }
      expect(changed()).toBe(0);
      expect((await call(["admin"], "PATCH", KEEPER, { blocked: false, password: "p" })).status).toBe(200);
      expect(changed()).toBe(1);
    });

    it("one's own account is no exception", async () => {
      person("me", "user-admin");
      expect((await call(["user-admin"], "PATCH", ME, { email: "other@example.com" })).status).toBe(403);
      expect(changed()).toBe(0);
    });

    it("the reset email goes to the address on record", async () => {
      expect((await call(["user-admin"], "POST", `${PLAIN}/send-password-reset`, { email: "someone@example.com" })).status).toBe(200);
      expect(h.calls).toHaveLength(1);
      expect(JSON.parse(h.calls[0].split(" ").slice(2).join(" ")).email).toBe("plain@example.com");
      for (const r of ["access-admin", "ai-admin"]) expect((await call([r], "POST", `${PLAIN}/send-password-reset`, {})).status).toBe(403);
      expect(changed()).toBe(1);
    });

    it("deletes a plain user, someone with an admin role only for a super admin", async () => {
      expect((await call(["user-admin"], "DELETE", PLAIN, { purge: true })).status).toBe(200);
      expect(h.calls).toEqual(["delete auth0|plain", "purge"]);
      for (const target of [BOSS, KEEPER]) expect((await call(["user-admin"], "DELETE", target, {})).status).toBe(403);
      expect(changed()).toBe(2);
      expect((await call(["admin"], "DELETE", KEEPER, {})).status).toBe(200);
      expect(changed()).toBe(3);
    });

    it("without the chat database: the right to delete is still asked first, and nothing is half deleted", async () => {
      const url = process.env.CHAT_DATABASE_URL;
      delete process.env.CHAT_DATABASE_URL;
      try {
        expect((await call(["user-admin"], "DELETE", BOSS, { purge: true })).status).toBe(403);
        expect((await call(["user-admin"], "DELETE", PLAIN, { purge: true })).status).toBe(503);
        expect(changed()).toBe(0);
        expect((await call(["access-admin"], "GET", U)).body.some((u: any) => u.id === "auth0|plain")).toBe(true);
      } finally {
        process.env.CHAT_DATABASE_URL = url;
      }
    });

    it("an admin role is recognised in any spelling, and an unanswered question is a no", async () => {
      h.roles.set("rol_odd", { id: "rol_odd", name: " Warranty-Admin " });
      h.held.set("auth0|plain", new Set(["rol_odd"]));
      expect((await call(["user-admin"], "DELETE", PLAIN, {})).status).toBe(403);
      if (_name === "browser") {
        h.down = true;
        expect((await call(["user-admin"], "DELETE", PLAIN, {})).status).toBe(503);
        expect((await call(["user-admin"], "PATCH", PLAIN, { email: "x@example.com" })).status).toBe(503);
      }
      expect(changed()).toBe(0);
    });
  });

  describe("giving and taking roles", () => {
    it("needs Access; Users may look only", async () => {
      expect((await call(["user-admin"], "GET", `${PLAIN}/roles`)).body.map((r: any) => r.name)).toEqual(["AI User"]);
      expect((await call(["user-admin"], "PATCH", `${PLAIN}/roles`, { assign: [role("export")] })).status).toBe(403);
      expect(changed()).toBe(0);
      expect((await call(["access-admin"], "PATCH", `${PLAIN}/roles`, { assign: [role("export")], remove: [role("AI User")] })).status).toBe(200);
      expect(h.calls).toEqual(["assign auth0|plain rol_export", "remove auth0|plain rol_ai_user"]);
    });

    it("admin roles need a super admin", async () => {
      for (const name of ROLES.filter((n) => n === "admin" || n.endsWith("-admin"))) {
        for (const body of [{ assign: [role(name)] }, { remove: [role(name)] }]) expect((await call(["access-admin"], "PATCH", `${PLAIN}/roles`, body)).status, name).toBe(403);
      }
      h.roles.set("rol_odd", { id: "rol_odd", name: "Admin " });
      expect((await call(["access-admin"], "PATCH", `${PLAIN}/roles`, { assign: ["rol_odd"] })).status).toBe(403);
      expect(changed()).toBe(0);
      expect((await call(["admin"], "PATCH", `${PLAIN}/roles`, { assign: [role("warranty-admin")] })).status).toBe(200);
      expect(changed()).toBe(1);
    });

    it("an admin role of another app is protected as well", async () => {
      const other = `${U}/${encodeURIComponent("auth0|other-app")}`;
      expect((await call(["user-admin"], "PATCH", other, { email: "new@example.com" })).status).toBe(403);
      expect((await call(["user-admin"], "DELETE", other)).status).toBe(403);
      for (const [method, path, body] of [["POST", R, { name: "agent-admin" }], ["PATCH", `${R}/${role("export")}`, { name: "Agent-Admin" }], ["DELETE", `${R}/${role("agent-admin")}`]] as const) {
        expect((await call(["access-admin"], method, path, body)).status, `${method} ${path}`).toBe(403);
      }
      expect(changed()).toBe(0);
    });

    it("nobody gives themselves a role; giving one back is fine", async () => {
      for (const roles of [["access-admin"], ["access-admin", "user-admin"]]) expect((await call(roles, "PATCH", `${ME}/roles`, { assign: [role("AI User")] })).status).toBe(403);
      expect(changed()).toBe(0);
      expect((await call(["access-admin"], "PATCH", `${ME}/roles`, { remove: [role("AI User")] })).status).toBe(200);
      expect((await call(["admin"], "PATCH", `${ME}/roles`, { assign: [role("AI User")] })).status).toBe(200);
      expect((await call(["admin"], "PATCH", `${ME}/roles`, { remove: [role("admin")] })).status).toBe(400);
    });

    it("sees a role made a moment ago, and refuses ids it does not know", async () => {
      await call(["access-admin"], "GET", R); // the list is now cached
      h.roles.set("rol_late", { id: "rol_late", name: "customers-admin" });
      expect((await call(["access-admin"], "PATCH", `${PLAIN}/roles`, { assign: ["rol_late"] })).status).toBe(403);
      for (const body of [{ assign: ["rol_nope"] }, { assign: "rol_export" }, { assign: [["rol_export"]] }, { remove: [5] }, null]) {
        expect((await call(["access-admin"], "PATCH", `${PLAIN}/roles`, body)).status, JSON.stringify(body)).toBe(body === null ? 200 : 400);
      }
      expect(changed()).toBe(0);
    });
  });

  describe("roles themselves", () => {
    const custom = "rol_custom";
    beforeEach(() => void h.roles.set(custom, { id: custom, name: "Dealers" }));

    it("Access manages ordinary roles", async () => {
      expect((await call(["access-admin"], "POST", R, { name: " Newsletter " })).status).toBe(201);
      expect((await call(["access-admin"], "PATCH", `${R}/${custom}`, { name: "Shops" })).status).toBe(200);
      expect((await call(["access-admin"], "PATCH", `${R}/${custom}`, { description: "d" })).status).toBe(200);
      expect((await call(["access-admin"], "POST", `${R}/${custom}/permissions`, { permissions: [{}] })).status).toBe(200);
      expect((await call(["access-admin"], "DELETE", `${R}/${custom}/permissions`, { permissions: [{}] })).status).toBe(200);
      expect((await call(["access-admin"], "DELETE", `${R}/${custom}`)).status).toBe(200);
      expect(h.calls).toEqual(["role-create Newsletter", "role-update rol_custom Shops", "role-update rol_custom undefined", "perm-add rol_custom", "perm-delete rol_custom", "role-delete rol_custom"]);
      expect((await call(["user-admin"], "GET", R)).status).toBe(403);
    });

    const adminRole = `${R}/${role("warranty-admin")}`;
    const reserved: [string, string, string, unknown?][] = [
      ["create an admin name", "POST", R, { name: "admin" }],
      ["create it in another spelling", "POST", R, { name: "  Preorder-ADMIN " }],
      ["rename to an admin name", "PATCH", `${R}/${custom}`, { name: "Admin " }],
      ["rename an admin role", "PATCH", adminRole, { name: "Old" }],
      ["describe an admin role", "PATCH", adminRole, { description: "d" }],
      ["delete an admin role", "DELETE", adminRole],
      ["add permissions to an admin role", "POST", `${adminRole}/permissions`, { permissions: [{}] }],
      ["remove permissions from an admin role", "DELETE", `${adminRole}/permissions`, { permissions: [{}] }],
    ];
    it.each(reserved)("only a super admin can %s", async (_what, method, path, body) => {
      expect((await call(["access-admin"], method, path, body)).status).toBe(403);
      expect(changed()).toBe(0);
      expect((await call(["admin"], method, path, body)).status).toBeLessThan(300);
      expect(changed()).toBe(1);
    });

    it("a role one holds is not one's own to change", async () => {
      const mine = ["access-admin", "Dealers"];
      h.held.set("auth0|me", new Set([custom, role("access-admin")]));
      h.roles.set(role("Dealers"), { id: role("Dealers"), name: "Dealers" });
      expect((await call(mine, "POST", `${R}/${custom}/permissions`, { permissions: [{}] })).status).toBe(403);
      expect((await call(mine, "PATCH", `${R}/${custom}`, { name: "AI User" })).status).toBe(403);
      expect(changed()).toBe(0);
    });

    it("bad names are refused", async () => {
      for (const name of ["", " ", 5, null, { a: 1 }]) expect((await call(["admin"], "POST", R, { name })).status).toBe(400);
      expect((await call(["admin"], "PATCH", `${R}/${custom}`, { name: " " })).status).toBe(400);
      expect(changed()).toBe(0);
    });
  });
});

describe("what a refused caller gets", () => {
  it("an API call gets a 403 with a reason, a page the forbidden page, a customer the portal", async () => {
    expect(await browser(["warranty-admin"], "GET", U)).toEqual({ status: 403, body: { error: "You don't have access to this." } });
    const page = await proxy(new NextRequest("http://admin.test/users"));
    expect([page.status, page.headers.get("location")]).toEqual([302, "http://admin.test/forbidden"]);
    await browser([], "GET", U);
    expect((await proxy(new NextRequest("http://admin.test/users"))).headers.get("location")).toBe("http://admin.test/portal");
  });

  it("the bridge names the sections that would do", async () => {
    expect((await agent(["warranty-admin"], "PUT", `${PLAIN}/limit`, {})).body.error).toBe("Me has no access to the Users or AI section (needs one of: admin, user-admin, ai-admin)");
  });
});
