// lib/super-admins.ts — somebody always stays super admin: whoever is one manages the others.
import "server-only";
import type { NextResponse } from "next/server";
import { isSuperAdmin } from "@/lib/access";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import { listAllRolesNow } from "@/lib/auth0-mgmt";
import { getMgmtClient } from "@/lib/mgmt";
import { refuse } from "@/lib/route-guard";

// One at a time, or two super admins could remove each other in the same moment. The admin runs as
// one container. On globalThis because each route can get its own copy of this file.
type Shared = { _superAdminChange?: Promise<unknown>; _superAdminsInDoubt?: Map<string, number> };
const shared = globalThis as unknown as Shared;

/** Whoever waits behind a change that gets no answer waits no longer than this. */
const LIMIT_MS = 10_000;

// Refused with 500, not 502 or 504: a proxy in front may put its own page in place of those and the text is lost.

/** Changes without an answer: they may still happen, so for a while these people don't count as super admins. */
const inDoubt: Map<string, number> = (shared._superAdminsInDoubt ??= new Map());
const DOUBT_MS = 5 * 60_000;

/**
 * Delete or block a user, or take the role "admin" from them: refused for the last super admin who can log in, and
 * when that can't be found out. `change` passes the signal on to its requests: after it nothing may be sent any more.
 */
export function keepSuperAdmin<T>(userId: string, change: (signal: AbortSignal) => Promise<T>): Promise<T | NextResponse> {
  const done = (shared._superAdminChange ?? Promise.resolve()).then(() => inTime(userId, change));
  shared._superAdminChange = done.catch(() => {});
  return done;
}

async function inTime<T>(userId: string, change: (signal: AbortSignal) => Promise<T>): Promise<T | NextResponse> {
  const giveUp = new AbortController();
  let started = false;
  const work = (async () => {
    const refused = await whyNot(userId);
    giveUp.signal.throwIfAborted();
    if (refused) return refused;
    started = true;
    return change(giveUp.signal);
  })();
  work.catch(() => {}); // when it fails after the limit nobody waits for it
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<NextResponse>((resolve) => {
    timer = setTimeout(() => {
      giveUp.abort();
      if (started) inDoubt.set(userId, Date.now());
      invalidateAuth0Cache();
      resolve(
        started
          ? refuse("The login service did not answer in time. The change may still have been made: reload and look before you try again.", 500)
          : refuse("The login service did not answer in time. Nothing was changed. Try again in a moment.", 500),
      );
    }, LIMIT_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Why this person has to stay, or null. As it is right now, never from the cached lists. */
async function whyNot(userId: string): Promise<NextResponse | null> {
  const { roles, users } = getMgmtClient();
  const holders = new Set<string>();
  for (const role of await listAllRolesNow()) {
    if (!isSuperAdmin([role.name])) continue;
    for await (const u of await roles.users.list(role.id, { take: 100 })) if (u.user_id) holders.add(u.user_id);
  }
  // There always is one. An empty or unreadable answer reaches us as an empty list.
  if (!holders.size) return refuse("Could not find out who is super admin. Nothing was changed. Try again in a moment.", 500);
  if (!holders.delete(userId)) return null;
  for (const id of holders) {
    if (Date.now() - (inDoubt.get(id) ?? 0) < DOUBT_MS) continue;
    const u = (await users.get(id)) as { user_id?: string; blocked?: boolean } | undefined;
    if (u?.user_id === id && !u.blocked) return null;
  }
  return refuse("This is the last super admin. Make someone else a super admin first.", 409);
}
