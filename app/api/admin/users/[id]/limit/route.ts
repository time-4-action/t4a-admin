import { connectDB } from "@/lib/mongodb";
import { UserLimit } from "@/models/user-limit";
import { requireSection } from "@/lib/route-guard";
import { NextRequest, NextResponse } from "next/server";

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireSection("general", "ai");
  if (caller instanceof NextResponse) return caller;
  const { limitUsd, period }: { limitUsd: number; period: string } = await req.json();
  const { id } = await params;
  const userId = decodeURIComponent(id);
  await connectDB();

  await UserLimit.findOneAndUpdate(
    { userId },
    {
      $set: {
        limitUsd,
        period,
        updatedAt: new Date(),
      },
      $setOnInsert: {
        currentSpendUsd: 0,
        periodStart: new Date(),
      },
    },
    { upsert: true }
  );

  return NextResponse.json({ ok: true });
}
