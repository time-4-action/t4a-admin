// lib/access.ts is the one list of who may open what, for the browser and the agent
// bridge. Every page and every method of every route needs a rule; without one it is closed.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ACCESS_RULES, ALL_ADMIN_ROLES, ANY_ADMIN, canOpen, isAgentApiPath, isPortalPath, isPrivilegedRoleName, ruleForPath, SECTION_ROLES, type SectionKey } from "@/lib/access";

const APP = path.resolve(__dirname, "../app");
const files = readdirSync(APP, { recursive: true, encoding: "utf8" }).map((f) => f.split(path.sep).join("/"));
const urlOf = (file: string) => "/" + file.split("/").slice(0, -1).filter((s) => !/^\(.*\)$/.test(s)).join("/");
const own = (p: string) => !isPortalPath(p) && !isAgentApiPath(p) && !["/forbidden", "/unauthorized", "/healthz"].includes(p);

const pages = files.filter((f) => /(^|\/)page\.tsx$/.test(f)).map(urlOf).filter(own);
const routes = files
  .filter((f) => /(^|\/)route\.ts$/.test(f))
  .map((f) => ({ url: urlOf(f), src: readFileSync(path.join(APP, f), "utf8") }))
  .filter((r) => own(r.url))
  .flatMap(({ url, src }) => [...src.matchAll(/^export\s+(?:async\s+function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/gm)].map((m) => ({ url, method: m[1] })));

describe("every page and route has a rule", () => {
  it("finds the pages and routes", () => {
    expect(pages.length).toBeGreaterThan(50);
    expect(routes.length).toBeGreaterThan(80);
  });

  it.each(pages)("page %s", (url) => {
    expect(ruleForPath(url)).not.toBeNull();
  });

  it.each(routes)("$method $url", ({ url, method }) => {
    expect(ruleForPath(url, method)).not.toBeNull();
  });

  it("only these are open to every admin role", () => {
    const open = [...pages, ...routes.map((r) => r.url)].filter((u) => ruleForPath(u)?.sections === ANY_ADMIN);
    expect([...new Set(open)].sort()).toEqual(["/", "/api/admin/me", "/dashboard", "/usage"]);
  });

  it("no page or route sits where the sign-in paths are let through", () => {
    expect([...pages, ...routes.map((r) => r.url)].filter((u) => u.startsWith("/auth"))).toEqual([]);
  });
});

describe("without a rule it is closed", () => {
  it.each(["/api/admin/brand-new", "/api/admin/users/x/brand-new", "/api/brand-new", "/api/admin", "/api/admin//users", "/api/%61dmin/users", "/API/admin/users"])("%s", (url) => {
    for (const role of ALL_ADMIN_ROLES) for (const m of ["GET", "POST", "DELETE"]) expect(canOpen([role], url, m)).toBe(url.startsWith("/API") && role === "admin");
  });

  it("a method without a rule is closed too", () => {
    expect(canOpen(["user-admin"], "/api/admin/users", "GET")).toBe(true);
    expect(canOpen(["user-admin"], "/api/admin/users", "PUT")).toBe(false);
    expect(canOpen(["user-admin"], "/api/admin/users", "HEAD")).toBe(true);
  });

  it("a super admin still gets the not-found page for a mistyped address", () => {
    expect(canOpen(["admin"], "/no-such-page")).toBe(true);
    expect(canOpen(["user-admin"], "/no-such-page")).toBe(false);
  });
});

describe("roles", () => {
  it("a super admin can open everything that exists", () => {
    for (const p of pages) expect(canOpen(["admin"], p), p).toBe(true);
    for (const r of routes) expect(canOpen(["admin"], r.url, r.method), `${r.method} ${r.url}`).toBe(true);
  });

  it("no role and unknown roles open nothing", () => {
    for (const roles of [[], ["AI User"], ["export"], ["Admin "]]) {
      for (const p of pages) expect(canOpen(roles, p), p).toBe(false);
      for (const r of routes) expect(canOpen(roles, r.url, r.method), r.url).toBe(false);
    }
  });

  // Nobody loses a section they hold: its pages and its own API trees.
  const trees: [SectionKey, string[]][] = [
    ["general", ["/users", "/users/x", "/users/new", "/api/admin/users"]],
    ["access", ["/roles", "/roles/assign", "/roles/new", "/roles/scopes", "/api/admin/users", "/api/admin/roles", "/api/admin/roles/x/permissions", "/api/admin/resource-servers"]],
    ["ai", ["/ai/dashboard", "/ai/usage", "/api/admin/stats", "/api/admin/usage"]],
    ["warranty", ["/warranty", "/warranty/x", "/warranty/settings", "/api/warranty/submissions", "/api/warranty/assignees"]],
    ["partners", ["/partners", "/partners/x", "/partners/sync", "/api/partners", "/api/partners/x/notes"]],
    ["automation", ["/automation", "/automation/products", "/api/automation/status"]],
    ["builder", ["/builder", "/builder/saved/x", "/api/builder/presets", "/patrik-components.js"]],
    ["documents", ["/documents", "/documents/invoices/x", "/api/admin/documents", "/api/admin/documents/me"]],
    ["preorder", ["/preorder", "/preorder/x/markets", "/api/admin/preorder/campaigns", "/api/admin/preorder/vat"]],
    ["customers", ["/customers", "/customers/agents", "/api/admin/preorder/customers", "/api/admin/portal/agents"]],
  ];
  it.each(trees)("%s keeps its pages and routes, others stay out", (section, paths) => {
    for (const p of paths) {
      for (const role of SECTION_ROLES[section]) expect(canOpen([role], p), `${role} ${p}`).toBe(true);
      const allowed = ruleForPath(p)!.sections;
      if (allowed === ANY_ADMIN) continue;
      const holders = new Set<string>(allowed.flatMap((s) => SECTION_ROLES[s]));
      for (const role of ALL_ADMIN_ROLES) expect(canOpen([role], p), `${role} ${p}`).toBe(holders.has(role));
    }
  });

  it("the access pages are for super admins", () => {
    const access = pages.filter((p) => p.endsWith("/access") || p.endsWith("/super-admins") || p === "/settings");
    expect(access.length).toBe(10);
    for (const p of access) for (const role of ALL_ADMIN_ROLES) expect(canOpen([role], p), `${role} ${p}`).toBe(role === "admin");
  });

  it("admin role names are recognised whatever their case or spaces", () => {
    for (const n of ["admin", " Admin ", "ADMIN", "Warranty-Admin", "customers-admin\u00a0", "ａdmin", "agent-admin", " Agent-Admin"]) expect(isPrivilegedRoleName(n), n).toBe(true);
    for (const n of ["AI User", "export", "administrator", ""]) expect(isPrivilegedRoleName(n), n).toBe(false);
  });

  it("no rule repeats a path and method", () => {
    const keys = ACCESS_RULES.flatMap((r) => (r.methods ?? ["*"]).map((m) => `${m} ${r.path}`));
    expect(new Set(keys).size).toBe(keys.length);
  });
});
