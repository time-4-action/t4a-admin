import { NextResponse } from "next/server";
import { toId } from "@/lib/db";
import { builderPresets, findPreset, MAX_PRESET_VERSIONS } from "@/models/builder-preset";
import { sessionActor, detailView, snapshotCurrent } from "../../helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string }> };

// POST /api/builder/presets/[id]/revert — restore a version from the history.
// The current config is snapshotted first, so a revert is itself revertible.
export async function POST(request: Request, { params }: RouteParams) {
  const actor = await sessionActor();
  if (!actor) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;

  const body = (await request.json().catch(() => ({}))) as { versionId?: string };
  const versionId = toId(body.versionId);
  if (!versionId)
    return NextResponse.json({ error: "versionId is required" }, { status: 400 });

  const doc = await findPreset(id);
  if (!doc) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const version = doc.versions.find((v) => v._id === versionId);
  if (!version) return NextResponse.json({ error: "Version not found" }, { status: 404 });

  await builderPresets.edit(doc, (d) => {
    snapshotCurrent(d, MAX_PRESET_VERSIONS);
    d.config = version.config;
    d.versionLabel = version.label ? `Restored · ${version.label}` : "Restored version";
    d.updatedBy = actor;
  });
  return NextResponse.json({ preset: detailView(doc) });
}
