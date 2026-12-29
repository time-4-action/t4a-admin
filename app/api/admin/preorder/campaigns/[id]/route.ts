import { NextResponse } from "next/server";
import { editCampaign, findCampaign, sanitizeTiers, toCampaignAdminView } from "@/lib/preorder";
import { deleteCampaign } from "@/models/preorder-campaign";
import type { CampaignStatus, PreorderTab } from "@/types/preorder";
import { normalizeVatOverrides } from "@/lib/pricing";
import { applyCampaignStatus } from "@/lib/preorder-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string }> };

// GET /api/admin/preorder/campaigns/[id] — full campaign sheet (builder + preview).
export async function GET(_req: Request, { params }: RouteParams) {
  const { id } = await params;
  const doc = await findCampaign(id);
  if (!doc) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ campaign: toCampaignAdminView(doc) });
}

// PATCH /api/admin/preorder/campaigns/[id] — the builder's save. Accepts any subset
// of the editable fields; `tabs` replaces the whole sheet structure.
export async function PATCH(request: Request, { params }: RouteParams) {
  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as {
    title?: string;
    season?: string | null;
    currency?: string;
    status?: CampaignStatus;
    deadline?: string | null;
    rrpPricelist?: string | null;
    partnerPricelist?: string | null;
    tabs?: PreorderTab[];
    vatOverrides?: unknown;
    allowMultiplePreorders?: boolean;
  };
  const doc = await findCampaign(id);
  if (!doc) return NextResponse.json({ error: "not found" }, { status: 404 });

  // Only the fields sent are touched, on the campaign as it is now: markets and customer
  // rules may be edited while the builder autosaves the sheet.
  await editCampaign(doc, (doc) => {
    if (typeof body.title === "string" && body.title.trim()) doc.title = body.title.trim();
    if ("season" in body) doc.season = body.season?.trim() || null;
    if (typeof body.currency === "string" && body.currency.trim()) {
      doc.currency = body.currency.trim();
    }
    applyCampaignStatus(doc, body);
    if ("rrpPricelist" in body) doc.rrpPricelist = body.rrpPricelist?.trim() || null;
    if ("partnerPricelist" in body) doc.partnerPricelist = body.partnerPricelist?.trim() || null;
    if (Array.isArray(body.tabs)) {
      // Trust the admin-authored structure; it is cast and validated on save. The
      // volume-discount ladder is the one part that carries range-checked numbers, so
      // it is normalized rather than trusted.
      doc.tabs = body.tabs.map((t) => ({
        ...t,
        tiers: sanitizeTiers(t?.tiers),
      })) as unknown as typeof doc.tabs;
    }
    if (typeof body.allowMultiplePreorders === "boolean") doc.allowMultiplePreorders = body.allowMultiplePreorders;
    // Per-country VAT overrides: replaced wholesale, invalid entries dropped.
    if (Array.isArray(body.vatOverrides)) doc.vatOverrides = normalizeVatOverrides(body.vatOverrides);
  });
  return NextResponse.json({ campaign: toCampaignAdminView(doc) });
}

// DELETE /api/admin/preorder/campaigns/[id] — remove a campaign and its submissions.
export async function DELETE(_req: Request, { params }: RouteParams) {
  const { id } = await params;
  if (!(await deleteCampaign(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
