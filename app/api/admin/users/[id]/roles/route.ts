import { actingHeaders } from "@/lib/acting-token";
import { auth0 } from "@/lib/auth";
import { getMgmtClient } from "@/lib/mgmt";
import { listAllRolesNow } from "@/lib/auth0-mgmt";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import { isDevRole } from "@/lib/ai-role";
import { isSuperAdmin, isPrivilegedRoleName } from "@/lib/access";
import { getCurrentUserId } from "@/lib/current-user";
import { auth0Failure, refuse, requireSection } from "@/lib/route-guard";
import { keepSuperAdmin } from "@/lib/super-admins";
import { NextRequest, NextResponse } from "next/server";

const isIdList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x !== "");

export async function GET(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireSection("general", "access");
  if (caller instanceof NextResponse) return caller;
  const { id } = await params;
  const userId = decodeURIComponent(id);
  const mgmt = getMgmtClient();
  const rolesPage = await mgmt.users.roles.list(userId);
  const data = (rolesPage as any).data as any[];
  return NextResponse.json(data.filter((r: any) => !isDevRole(r.name)));
}

// Give and take roles: { assign?: [roleId], remove?: [roleId] }. Needs the Access section;
// admin roles, and giving oneself a role, need a super admin.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireSection("access");
  if (caller instanceof NextResponse) return caller;
  const body = (await req.json().catch(() => null)) as { assign?: unknown; remove?: unknown } | null;
  const assign = body?.assign ?? [];
  const remove = body?.remove ?? [];
  if (!isIdList(assign) || !isIdList(remove)) return refuse("assign and remove must be lists of role ids", 400);
  const { id } = await params;
  const userId = decodeURIComponent(id);
  const mgmt = getMgmtClient();

  // Resolve role IDs to names to filter out the dev role. Must see ALL roles as they are
  // now — the guard below relies on recognizing every admin-level role, so neither a
  // truncated nor a cached list will do, and an unknown id is refused.
  const allRoles = assign.length || remove.length ? await listAllRolesNow() : [];
  const known = new Set(allRoles.map((r: any) => r.id));
  if ([...assign, ...remove].some((rid) => !known.has(rid))) return refuse("Unknown role", 400);
  const devRoleIds = new Set(allRoles.filter((r: any) => isDevRole(r.name)).map((r: any) => r.id));

  const safeAssign = assign.filter((rid) => !devRoleIds.has(rid));
  const safeRemove = remove.filter((rid) => !devRoleIds.has(rid));

  // Only a super-admin may grant or revoke admin-level roles.
  const privilegedRoleIds = new Set(
    allRoles.filter((r: any) => isPrivilegedRoleName(r.name)).map((r: any) => r.id)
  );
  const touchesPrivileged = [...safeAssign, ...safeRemove].some((rid) =>
    privilegedRoleIds.has(rid)
  );
  if (touchesPrivileged && !isSuperAdmin(caller)) {
    return NextResponse.json(
      { error: "Only an admin can assign or remove admin-level roles." },
      { status: 403 }
    );
  }

  // Nobody adds to their own rights.
  if (safeAssign.length && !isSuperAdmin(caller) && userId === (await getCurrentUserId())) {
    return refuse("You can't give yourself a role. Ask a super admin.");
  }

  // Self-lockout guard: a super-admin cannot remove the "admin" role from
  // themselves (it would drop them out of the portal). They must keep at least
  // their own super-admin status; another admin can revoke it instead.
  const adminRoleIds = new Set(
    allRoles.filter((r: any) => r.name?.toLowerCase() === "admin").map((r: any) => r.id)
  );
  const removingOwnAdmin =
    safeRemove.some((rid) => adminRoleIds.has(rid)) &&
    userId === (await getCurrentUserId());
  if (removingOwnAdmin) {
    return NextResponse.json(
      { error: "You can't remove your own super-admin role." },
      { status: 400 }
    );
  }

  if (safeAssign.length || safeRemove.length) {
    const save = async (abortSignal?: AbortSignal) => {
      const headers = await actingHeaders(auth0);
      if (safeAssign.length) await mgmt.users.roles.assign(userId, { roles: safeAssign }, { headers, abortSignal });
      if (safeRemove.length) await mgmt.users.roles.delete(userId, { roles: safeRemove }, { headers, abortSignal });
      return null;
    };
    try {
      const refused = safeRemove.some((rid) => adminRoleIds.has(rid)) ? await keepSuperAdmin(userId, save) : await save();
      if (refused) return refused;
    } catch (err) {
      return auth0Failure(err, "Failed to save");
    } finally {
      invalidateAuth0Cache();
    }
  }
  return NextResponse.json({ ok: true });
}
