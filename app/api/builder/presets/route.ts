import { NextResponse } from "next/server";
import { getSql } from "@/lib/db";
import { builderPresets } from "@/models/builder-preset";
import { VALID_BUILDERS, sessionActor, summaryView } from "./helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/builder/presets?builder=radar-chart — ALL saved builds (shared
// across everyone with builder access), newest-edited first.
export async function GET(request: Request) {
  const actor = await sessionActor();
  if (!actor) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const builder = new URL(request.url).searchParams.get("builder") || undefined;

  const sql = getSql();
  const rows = await sql`SELECT * FROM builder_presets WHERE ${builder ? sql`builder = ${builder}` : sql`true`} ORDER BY updated_at DESC, id DESC`;
  return NextResponse.json({ presets: rows.map((r) => summaryView(builderPresets.fromRow(r))) });
}

// POST /api/builder/presets — save the current build under a name.
export async function POST(request: Request) {
  const actor = await sessionActor();
  if (!actor) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = (await request.json().catch(() => ({}))) as {
    builder?: string;
    name?: string;
    config?: unknown;
    versionLabel?: string;
  };
  const builder = String(body.builder || "");
  const name = String(body.name || "").trim();
  const versionLabel = String(body.versionLabel || "").trim();
  if (!VALID_BUILDERS.has(builder))
    return NextResponse.json({ error: "Unknown builder" }, { status: 400 });
  if (!name) return NextResponse.json({ error: "Name is required" }, { status: 400 });
  if (!versionLabel)
    return NextResponse.json({ error: "Version name is required" }, { status: 400 });
  if (body.config == null) return NextResponse.json({ error: "Config is required" }, { status: 400 });

  const doc = await builderPresets.insert({
    userId: actor.id,
    userEmail: actor.email || null,
    userName: actor.name || null,
    builder,
    name,
    config: body.config,
    versionLabel,
    updatedBy: actor,
  });
  return NextResponse.json({ preset: summaryView(doc) }, { status: 201 });
}
