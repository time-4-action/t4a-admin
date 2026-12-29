// lib/access.ts
//
// Single source of truth for section-level access control.
//
// Each admin user holds one or more Auth0 roles. "admin" is the super-admin
// that sees everything; the per-section roles below grant access to only their
// own section. Add a user to "warranty-admin" and they see only Warranty, etc.
//
// Three consumers share this file:
//   - lib/proxy.ts (middleware) — server-side route gate (the real security).
//   - components/nav.tsx        — hides menu sections the user cannot enter.
//   - app/page.tsx              — home page only shows allowed sections.

export const SECTION_ROLES = {
  general: ["admin", "user-admin"],
  access: ["admin", "access-admin"],
  ai: ["admin", "ai-admin"],
  warranty: ["admin", "warranty-admin"],
  partners: ["admin", "partners-admin"],
  automation: ["admin", "automation-admin"],
  builder: ["admin", "builder-admin"],
  documents: ["admin", "documents-admin"],
  preorder: ["admin", "preorder-admin"],
  // The customer directory + "view the portal as a customer": preorder-admins have
  // it implicitly, customers-admin grants it on its own.
  customers: ["admin", "preorder-admin", "customers-admin"],
  system: ["admin"],
} as const;

export type SectionKey = keyof typeof SECTION_ROLES;

// Custom claim that carries the user's roles inside the Auth0 ID token.
// The userinfo endpoint does not forward custom claims, so we decode the JWT.
export const ROLE_CLAIM = "https://time-4-action.com/roles";

// Every role that grants any admin access at all.
export const ALL_ADMIN_ROLES: string[] = [
  ...new Set(Object.values(SECTION_ROLES).flat()),
];

export function rolesFromIdToken(idToken?: string | null): string[] {
  if (!idToken) return [];
  try {
    const payload = JSON.parse(
      Buffer.from(idToken.split(".")[1], "base64url").toString()
    );
    return payload[ROLE_CLAIM] ?? [];
  } catch {
    return [];
  }
}

export function hasAnyAccess(roles: string[]): boolean {
  return roles.some((r) => ALL_ADMIN_ROLES.includes(r));
}

export function canSee(roles: string[], section: SectionKey): boolean {
  return SECTION_ROLES[section].some((r) => roles.includes(r));
}

// Only the super-admin may grant or revoke admin-level roles.
export function isSuperAdmin(roles: string[]): boolean {
  return roles.includes("admin");
}

// Role names as they are compared: trimmed, without case.
export function normalizeRoleName(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase();
}

const PRIVILEGED = new Set(ALL_ADMIN_ROLES.map(normalizeRoleName));

// A role is "privileged" if holding it grants any admin-portal access. Only a
// super-admin may assign, remove, create, rename, delete or change one. Matched by
// name so a freshly-created role with one of these names is caught too. The tenant is
// shared: every role ending in "-admin" is an admin role in one of the other apps.
export function isPrivilegedRoleName(name: string): boolean {
  const normalized = normalizeRoleName(name);
  return PRIVILEGED.has(normalized) || normalized.endsWith("-admin");
}

// Which section guards a path. ONE list for the browser (lib/proxy.ts) and the agent
// bridge (lib/agent-bridge.ts), most specific first; the first rule that matches path
// and method decides.
//
//   path      "*" stands for exactly one segment. A path ending in "/**" also matches
//             everything below it.
//   sections  holding any ONE of them is enough. ANY_ADMIN = every admin role.
//   methods   absent = all. HEAD counts as GET.
//
// A path without a rule is REFUSED: an API for everyone, a page for everyone but a
// super-admin (who gets the not-found page). tests/access-rules.test.ts fails when a page
// or a route's method has no rule.
export const ANY_ADMIN = "any-admin" as const;

export type AccessRule = {
  path: string;
  sections: readonly SectionKey[] | typeof ANY_ADMIN;
  methods?: readonly string[];
};

export const ACCESS_RULES: AccessRule[] = [
  // Shared pages: the home page, the old addresses that redirect to the AI pages (which
  // have their own rule), and static files.
  { path: "/", sections: ANY_ADMIN },
  { path: "/dashboard", sections: ANY_ADMIN },
  { path: "/usage", sections: ANY_ADMIN },
  { path: "/_next/**", sections: ANY_ADMIN },
  { path: "/patrik-components.js", sections: ANY_ADMIN },

  // Access-management pages are STRICT super-admin only — mapped to the admin-only
  // "system" section, before the broader section rules below.
  { path: "/roles/super-admins/**", sections: ["system"] },
  { path: "/ai/access/**", sections: ["system"] },
  { path: "/warranty/access/**", sections: ["system"] },
  { path: "/partners/access/**", sections: ["system"] },
  { path: "/automation/access/**", sections: ["system"] },
  { path: "/builder/access/**", sections: ["system"] },
  { path: "/documents/access/**", sections: ["system"] },
  { path: "/preorder/access/**", sections: ["system"] },
  { path: "/customers/access/**", sections: ["system"] },
  // pages
  { path: "/warranty/**", sections: ["warranty"] },
  { path: "/partners/**", sections: ["partners"] },
  { path: "/automation/**", sections: ["automation"] },
  { path: "/builder/**", sections: ["builder"] },
  { path: "/documents/**", sections: ["documents"] },
  { path: "/preorder/**", sections: ["preorder"] },
  { path: "/customers/**", sections: ["customers"] },
  { path: "/roles/**", sections: ["access"] },
  { path: "/ai/**", sections: ["ai"] },
  { path: "/users/**", sections: ["general"] },
  { path: "/settings/**", sections: ["system"] },

  // section API routes
  { path: "/api/builder/**", sections: ["builder"] },
  { path: "/api/warranty/**", sections: ["warranty"] },
  { path: "/api/partners/**", sections: ["partners"] },
  { path: "/api/automation/**", sections: ["automation"] },
  { path: "/api/admin/documents/**", sections: ["documents"] },
  // The directory endpoints serve the Customers section too (before the broader
  // /api/admin/preorder rule).
  { path: "/api/admin/preorder/customers/**", sections: ["customers"] },
  { path: "/api/admin/portal/**", sections: ["customers"] },
  { path: "/api/admin/preorder/**", sections: ["preorder"] },
  { path: "/api/admin/roles/**", sections: ["access"] },
  { path: "/api/admin/resource-servers/**", sections: ["access"] },
  { path: "/api/admin/stats/**", sections: ["ai"] },
  { path: "/api/admin/usage/**", sections: ["ai"] },

  // The caller's own id.
  { path: "/api/admin/me", sections: ANY_ADMIN, methods: ["GET"] },

  // Users: every route and method by itself, on purpose without a "/**" rule. The
  // Access section reads the list (fewer fields, see the route) and who holds which
  // role; assigning roles is Access only.
  { path: "/api/admin/users", sections: ["general", "access"], methods: ["GET"] },
  { path: "/api/admin/users", sections: ["general"], methods: ["POST"] },
  { path: "/api/admin/users/*", sections: ["general"], methods: ["PATCH", "DELETE"] },
  { path: "/api/admin/users/*/send-password-reset", sections: ["general"], methods: ["POST"] },
  { path: "/api/admin/users/*/conversations", sections: ["general"], methods: ["GET"] },
  { path: "/api/admin/users/*/limit", sections: ["general", "ai"], methods: ["PUT"] },
  { path: "/api/admin/users/*/roles", sections: ["general", "access"], methods: ["GET"] },
  { path: "/api/admin/users/*/roles", sections: ["access"], methods: ["PATCH"] },
];

function matches(rule: AccessRule, segments: string[], method: string): boolean {
  if (rule.methods && !rule.methods.includes(method)) return false;
  const below = rule.path.endsWith("/**");
  const want = (below ? rule.path.slice(0, -3) : rule.path).split("/").slice(1);
  if (below ? segments.length < want.length : segments.length !== want.length) return false;
  return want.every((w, i) => (w === "*" ? segments[i] !== "" : w === segments[i]));
}

/** The rule that guards a path, or null when there is none. */
export function ruleForPath(pathname: string, method = "GET"): AccessRule | null {
  const segments = pathname.split("/").slice(1);
  const m = method.toUpperCase();
  return ACCESS_RULES.find((r) => matches(r, segments, m === "HEAD" ? "GET" : m)) ?? null;
}

/** May someone with these roles open this path with this method? */
export function canOpen(roles: string[], pathname: string, method = "GET"): boolean {
  const rule = ruleForPath(pathname, method);
  if (!rule) return isSuperAdmin(roles) && !pathname.startsWith("/api/");
  return rule.sections === ANY_ADMIN ? hasAnyAccess(roles) : rule.sections.some((s) => canSee(roles, s));
}

// The B2B customer portal. These paths are open to ANY authenticated user (they
// are not admin-gated): a customer's identity is their email, matched to a
// Metakocka partner inside the portal itself. Not listed in ACCESS_RULES.
export function isPortalPath(pathname: string): boolean {
  return (
    pathname === "/portal" ||
    pathname.startsWith("/portal/") ||
    pathname === "/api/portal" ||
    pathname.startsWith("/api/portal/")
  );
}

// The machine API for the T4A agent (app/api/agent/*). The middleware lets
// EXACTLY these paths through without an Auth0 session — each route checks its
// bearer token itself (AGENT_READ_TOKEN / AGENT_WRITE_TOKEN, lib/agent-api.ts). Exact
// segment match: `/api/agents`, `/api/agent-x` or `/api/agentx` are NOT agent
// paths and stay behind the normal session gate.
export function isAgentApiPath(pathname: string): boolean {
  return pathname === "/api/agent" || pathname.startsWith("/api/agent/");
}
