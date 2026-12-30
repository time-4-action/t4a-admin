import "server-only";

// lib/agent-identity.ts — the Auth0 e-mail and roles of the staff member behind a
// T4A agent call (lib/agent-bridge.ts, lib/agent-actor.ts, agentWriteRoute in lib/agent-api.ts),
// and whether they may do it.
import { ANY_ADMIN, canOpen, hasAnyAccess, ruleForPath, SECTION_ROLES, type SectionKey } from "@/lib/access";
import { cached } from "@/lib/auth0-cache";
import { getMgmtClient } from "@/lib/mgmt";

// The staff member's e-mail and roles from Auth0 (the agent sends only sub + name).
// Cached for a minute like the rest of the Auth0 lookups. Overridable in tests.
let lookup = async (sub: string): Promise<{ email: string | null; roles: string[] } | null> => {
  const mgmt = getMgmtClient();
  try {
    const [u, rolesRes] = await Promise.all([mgmt.users.get(sub), mgmt.users.roles.list(sub)]);
    // A blocked person counts as not found, or they would go on through the agent.
    if ((u as { blocked?: boolean }).blocked) return null;
    const email = (u as { email?: string }).email ?? null;
    const roles = (((rolesRes as { data?: unknown }).data ?? []) as { name?: string }[])
      .map((r) => r.name)
      .filter((n): n is string => typeof n === "string" && n.length > 0);
    return { email, roles };
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
};

export function setAgentIdentityLookupForTests(fn: typeof lookup) {
  lookup = fn;
}

function lookupAgentIdentity(sub: string) {
  return cached(`agent-identity:${sub}`, 60_000, () => lookup(sub));
}

const SECTION_NAMES: Record<SectionKey, string> = {
  general: "Users", access: "Access", ai: "AI", warranty: "Warranty", partners: "Partners",
  automation: "Automation", builder: "Builder", documents: "Documents", preorder: "Preorder",
  customers: "Customers", system: "System (super-admin)",
};

export function sectionsFor(path: string, method: string): readonly SectionKey[] {
  const rule = ruleForPath(path, method);
  return rule && rule.sections !== ANY_ADMIN ? rule.sections : [];
}

/**
 * The person behind an agent call when they may open `path` of the admin with `method`, by the same
 * rules as the middleware (lib/access.ts), else why not.
 */
export async function agentPerson(
  actor: { sub: string; name: string },
  path: string,
  method: string,
): Promise<{ email: string | null; roles: string[] } | { error: string; status: number }> {
  const no = (error: string, status = 403) => ({ error, status });
  const who = await lookupAgentIdentity(actor.sub).catch(() => undefined);
  // 500, because the agent takes a 503 for "not set up yet" and a proxy in front may replace the text of a 502.
  if (who === undefined) return no(`${actor.name}'s access could not be checked right now, nothing was done; try again in a moment`, 500);
  if (who === null) return no("this person has no account in the admin");
  if (!hasAnyAccess(who.roles)) return no(`${actor.name} has no access to the admin`);
  if (canOpen(who.roles, path, method)) return who;
  const sections = sectionsFor(path, method);
  if (!sections.length) return no(`${path} has no access rule yet, so it is closed`);
  const names = sections.map((s) => SECTION_NAMES[s]).join(" or ");
  const roles = [...new Set(sections.flatMap((s) => SECTION_ROLES[s]))].join(", ");
  return no(`${actor.name} has no access to the ${names} section (needs one of: ${roles})`);
}
