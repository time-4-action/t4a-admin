import { CHAT_UNAVAILABLE, chatOrNull, listConversations } from "@/lib/chat-db";
import { NextResponse } from "next/server";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: userId } = await params;
    const docs = await chatOrNull(listConversations(userId));
    if (!docs) return NextResponse.json(CHAT_UNAVAILABLE, { status: 503 });

    const conversations = docs.map((d) => {
      const messages = Array.isArray(d.messages) ? d.messages : [];
      return {
        id: d.id,
        title: d.title ?? "Untitled",
        model: d.model ?? "",
        totalCostUsd: d.totalCostUsd ?? 0,
        createdAt: d.createdAt ?? null,
        updatedAt: d.updatedAt ?? null,
        messageCount: messages.length,
        messages: messages.map((m) => ({
          role: m.role,
          content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
          createdAt: m.createdAt ?? null,
        })),
      };
    });

    return NextResponse.json(conversations);
  } catch (err) {
    console.error("GET /api/admin/users/[id]/conversations error:", err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
