import { NextResponse } from "next/server";
import { newId } from "@/lib/db";
import { builderPresets, findPreset } from "@/models/builder-preset";
import { sessionActor, detailView } from "../../helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string }> };

// POST /api/builder/presets/[id]/notes — add a note to a saved build. The
// author is stamped from the session (like partner/warranty notes).
export async function POST(request: Request, { params }: RouteParams) {
  const actor = await sessionActor();
  if (!actor) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;

  const body = (await request.json().catch(() => ({}))) as { text?: string };
  const text = String(body.text ?? "").trim();
  if (!text) return NextResponse.json({ error: "Note text is required" }, { status: 400 });
  if (text.length > 4000)
    return NextResponse.json({ error: "Note is too long" }, { status: 400 });

  const doc = await findPreset(id);
  if (!doc) return NextResponse.json({ error: "Not found" }, { status: 404 });

  await builderPresets.edit(doc, (d) => void d.notes.push({ _id: newId(), author: actor, text, createdAt: new Date() }));
  return NextResponse.json({ preset: detailView(doc) }, { status: 201 });
}
