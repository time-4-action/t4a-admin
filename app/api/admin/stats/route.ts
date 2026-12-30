import { CHAT_UNAVAILABLE, chatOrNull, countConversations, listUsage, startOfToday } from "@/lib/chat-db";
import { listAllUsers } from "@/lib/auth0-mgmt";
import { getDevUserIds } from "@/lib/dev-users";
import { NextResponse } from "next/server";

export async function GET() {
  const [auth0Users, devUserIds, chat] = await Promise.all([
    listAllUsers(),
    getDevUserIds(),
    chatOrNull(Promise.all([listUsage(), countConversations({ since: startOfToday() })])),
  ]);
  if (!chat) return NextResponse.json(CHAT_UNAVAILABLE, { status: 503 });
  const emailMap = Object.fromEntries(auth0Users.map((u: any) => [u.user_id, u.email]));

  const [allUsage, convToday] = chat;
  const usage = allUsage.filter((u) => !devUserIds.has(u.userId));
  const costBy = (key: "userId" | "modelId") => {
    const sums = new Map<string, number>();
    for (const u of usage) sums.set(u[key], (sums.get(u[key]) ?? 0) + u.totalCostUsd);
    return [...sums].sort((a, b) => b[1] - a[1]);
  };
  const byUser = costBy("userId");

  return NextResponse.json({
    totalCostUsd: usage.reduce((sum, u) => sum + u.totalCostUsd, 0),
    activeUsers: byUser.length,
    convToday,
    byUser: byUser.slice(0, 10).map(([userId, costUsd]) => ({ userId, name: emailMap[userId] ?? userId, costUsd })),
    byModel: costBy("modelId").map(([modelId, costUsd]) => ({ modelId, costUsd })),
  });
}
