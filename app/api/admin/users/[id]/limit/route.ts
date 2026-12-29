import { CHAT_UNAVAILABLE, ChatUnavailable, saveLimit } from "@/lib/chat-db";
import { NextRequest, NextResponse } from "next/server";

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { limitUsd, period }: { limitUsd: number; period: string } = await req.json();
  const { id } = await params;
  const userId = decodeURIComponent(id);
  try {
    await saveLimit(userId, limitUsd, period);
  } catch (err) {
    if (err instanceof ChatUnavailable) return NextResponse.json(CHAT_UNAVAILABLE, { status: 503 });
    throw err;
  }
  return NextResponse.json({ ok: true });
}
