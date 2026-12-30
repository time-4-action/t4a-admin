import { chatOrNull, listLimits, listUsage } from "@/lib/chat-db";
import { getMgmtClient } from "@/lib/mgmt";
import { listAllUsers, getRolesByUserId } from "@/lib/auth0-mgmt";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import { isDevRole } from "@/lib/ai-role";
import { canSee, isSuperAdmin } from "@/lib/access";
import { getCurrentUserId } from "@/lib/current-user";
import { auth0Failure, refuse, requireSection } from "@/lib/route-guard";
import { newUserFields } from "@/lib/user-fields";
import { NextRequest, NextResponse } from "next/server";

// The user list. The Users section gets everything; Assign Access only who the people are
// and which roles they hold. `blocked` is there for a super admin, for everyone they may block.
export async function GET() {
  const caller = await requireSection("general", "access");
  if (caller instanceof NextResponse) return caller;
  try {
    if (!canSee(caller, "general")) {
      const [people, { rolesByUser }] = await Promise.all([listAllUsers(), getRolesByUserId()]);
      return NextResponse.json(
        people
          .map((u) => ({ id: u.user_id, name: u.name, email: u.email, roles: rolesByUser.get(u.user_id) ?? [] }))
          .filter((u) => !u.roles.some(isDevRole)),
      );
    }

    // Roles are resolved via a single inverted walk over the (few) roles rather
    // than one call per user, so the result is complete and doesn't rate-limit.
    const [auth0Users, chat, { rolesByUser }] = await Promise.all([
      listAllUsers(),
      // Without the chat app's data the list still works: no spend, no limits.
      chatOrNull(Promise.all([listUsage(), listLimits()])),
      getRolesByUserId(),
    ]);

    const [usage, limits] = chat ?? [[], []];
    const usageMap: Record<string, number> = {};
    for (const u of usage) usageMap[u.userId] = (usageMap[u.userId] ?? 0) + u.totalCostUsd;
    const limitMap = Object.fromEntries(limits.map((l) => [l.userId, l]));

    const me = await getCurrentUserId();
    const mayBlock = (id: string) => isSuperAdmin(caller) && id !== me;

    // Dev users are hidden from the list; derived from the same role map.
    const users = auth0Users
      .filter((u) => !(rolesByUser.get(u.user_id) ?? []).some(isDevRole))
      .map((u) => ({
        id:           u.user_id,
        name:         u.name,
        email:        u.email,
        picture:      u.picture,
        totalCostUsd: usageMap[u.user_id!] ?? 0,
        limit:        limitMap[u.user_id!] ?? null,
        roles:        rolesByUser.get(u.user_id) ?? [],
        ...(mayBlock(u.user_id) && { blocked: u.blocked === true }),
      }));

    return NextResponse.json(users, chat ? undefined : { headers: { "x-chat-data": "unavailable" } });
  } catch (err) {
    console.error("GET /api/admin/users error:", err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

// Create a user: { name, username, email, password }. Nobody is emailed:
// that takes a POST to /api/admin/users/[id]/send-password-reset afterwards.
export async function POST(req: NextRequest) {
  const caller = await requireSection("general");
  if (caller instanceof NextResponse) return caller;
  const parsed = newUserFields(await req.json().catch(() => null));
  if (!parsed.ok) return refuse(parsed.error, 400);
  try {
    const mgmt = getMgmtClient();
    const created = await mgmt.users.create({
      connection: process.env.AUTH0_DB_CONNECTION ?? "Username-Password-Authentication",
      verify_email: false,
      ...parsed.fields,
    });
    invalidateAuth0Cache();
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("POST /api/admin/users error:", err);
    return auth0Failure(err, "Failed to create the user");
  }
}
