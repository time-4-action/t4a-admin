import { CHAT_UNAVAILABLE, chatOrNull, listUsage } from "@/lib/chat-db";
import { listAllUsers } from "@/lib/auth0-mgmt";
import { getDevUserIds } from "@/lib/dev-users";
import { NextResponse } from "next/server";

export async function GET() {
  try {
    const [usage, auth0Users, devUserIds] = await Promise.all([
      chatOrNull(listUsage()),
      listAllUsers(),
      getDevUserIds(),
    ]);
    if (!usage) return NextResponse.json(CHAT_UNAVAILABLE, { status: 503 });

    const emailMap = Object.fromEntries(auth0Users.map((u: any) => [u.user_id, u.email]));
    const rows = usage
      .filter((d) => !devUserIds.has(d.userId))
      .map((d) => ({ ...d, email: emailMap[d.userId] ?? d.userId }))
      // sort by cost desc
      .sort((a, b) => b.totalCostUsd - a.totalCostUsd);

    return NextResponse.json(rows);
  } catch (err) {
    console.error("GET /api/admin/usage error:", err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
