// lib/super-admins.ts — somebody always stays super admin: whoever is one manages the others.
import "server-only";
import type { NextResponse } from "next/server";
import { isSuperAdmin } from "@/lib/access";
import { listAllRolesNow } from "@/lib/auth0-mgmt";
import { getMgmtClient } from "@/lib/mgmt";
import { refuse } from "@/lib/route-guard";

// One at a time, or two super admins could remove each other in the same moment. The admin runs as
// one container. On globalThis because each route can get its own copy of this file.
const shared = globalThis as unknown as { _superAdminChange?: Promise<unknown> };

/** Delete or block a user, or take the role "admin" from them: refused for the last super admin who can log in. */
export function keepSuperAdmin<T>(userId: string, change: () => Promise<T>): Promise<T | NextResponse> {
  const done = (shared._superAdminChange ?? Promise.resolve()).then(async () =>
    (await isLastSuperAdmin(userId)) ? refuse("This is the last super admin. Make someone else a super admin first.", 409) : change(),
  );
  shared._superAdminChange = done.catch(() => {});
  return done;
}

/** As it is right now, never from the cached lists. */
async function isLastSuperAdmin(userId: string): Promise<boolean> {
  const { roles, users } = getMgmtClient();
  const holders = new Set<string>();
  for (const role of await listAllRolesNow()) {
    if (!isSuperAdmin([role.name])) continue;
    for await (const u of await roles.users.list(role.id, { take: 100 })) if (u.user_id) holders.add(u.user_id);
  }
  if (!holders.delete(userId)) return false;
  for (const id of holders) if (!((await users.get(id)) as { blocked?: boolean }).blocked) return false;
  return true;
}
