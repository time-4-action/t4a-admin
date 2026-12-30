// lib/route-guard.ts — role checks inside the user and role routes.
//
// The middleware and the agent bridge already apply lib/access.ts to every request.
// These routes check once more themselves, and add what depends on the target: whose
// account or which role is being changed.
import "server-only";
import { NextResponse } from "next/server";
import { canSee, isPrivilegedRoleName, isSuperAdmin, normalizeRoleName, type SectionKey } from "@/lib/access";
import { isDevRole } from "@/lib/ai-role";
import { getCurrentRoles } from "@/lib/current-user";
import { getMgmtClient } from "@/lib/mgmt";

export function refuse(error: string, status = 403): NextResponse {
  return NextResponse.json({ error }, { status });
}

/** The caller's roles when they hold one of the sections, else the 403 to answer with. */
export async function requireSection(...sections: SectionKey[]): Promise<string[] | NextResponse> {
  const roles = await getCurrentRoles();
  return sections.some((s) => canSee(roles, s)) ? roles : refuse("You don't have access to this.");
}

/** The role names a user holds now, straight from Auth0 (never the cached list). */
export async function rolesOfUser(userId: string): Promise<string[]> {
  const page = await getMgmtClient().users.roles.list(userId, { per_page: 100 });
  return ((page as { data?: { name?: string }[] }).data ?? []).map((r) => r.name ?? "");
}

export async function isAdminUser(userId: string): Promise<boolean> {
  return (await rolesOfUser(userId)).some(isPrivilegedRoleName);
}

/**
 * Why someone with `roles` may not change the role called `name`, or null. Admin roles
 * are a super-admin's; a role one holds oneself is off limits too, because changing it
 * changes one's own rights.
 */
export function roleChangeRefused(roles: string[], name: string): string | null {
  if (isSuperAdmin(roles)) return null;
  if (isPrivilegedRoleName(name)) return "Only a super admin can change an admin role.";
  if (isDevRole(name.trim())) return "This role cannot be modified.";
  if (roles.some((r) => normalizeRoleName(r) === normalizeRoleName(name))) return "You can't change a role you hold yourself.";
  return null;
}

/** An error from the login's management API as an answer: its status and message when it has them. */
export function auth0Failure(err: unknown, fallback: string): NextResponse {
  const e = err as { statusCode?: number; body?: { message?: string; errorCode?: string }; message?: string };
  // The login service wants a recent login of the super admin behind the change (lib/acting-token.ts).
  if (e?.body?.errorCode === "super_admin_required") {
    return refuse("Only a super admin can do this, and only while logged in to the admin. If you are one, log out, log in again and repeat it.");
  }
  const message = e?.body?.message?.replace(/^PasswordStrengthError: /, "Password: ");
  return refuse(message ?? e?.message ?? fallback, e?.statusCode ?? 500);
}
