import { chatOrNull, listLimits, listUsage } from "@/lib/chat-db";
import { getMgmtClient } from "@/lib/mgmt";
import { listAllUsers, getRolesByUserId } from "@/lib/auth0-mgmt";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import { isDevRole } from "@/lib/ai-role";
import { NextRequest, NextResponse } from "next/server";

export async function GET() {
  try {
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
      }));

    return NextResponse.json(users, chat ? undefined : { headers: { "x-chat-data": "unavailable" } });
  } catch (err) {
    console.error("GET /api/admin/users error:", err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { name, username, email, password, connection } = await req.json();
    const mgmt = getMgmtClient();
    const created = await mgmt.users.create({
      connection: connection ?? process.env.AUTH0_DB_CONNECTION ?? "Username-Password-Authentication",
      name,
      username,
      email,
      password,
    });
    invalidateAuth0Cache();
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("POST /api/admin/users error:", err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
