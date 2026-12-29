import { NextResponse } from "next/server";
import { getSql } from "@/lib/db";
import { findCampaign, toAccessSummary, toCampaignView, toId, toSubmissionSummary } from "@/lib/preorder";
import { getMkCustomersByIds, effectiveCountryIso } from "@/lib/mk-customers";
import { computeConfirmedTotals, type LineStatus } from "@/types/preorder";
import { submissions as submissionTable } from "@/models/preorder-submission";
import { accessGrants } from "@/models/preorder-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string }> };

// GET /api/admin/preorder/campaigns/[id]/submissions — all partner responses for a
// campaign plus the partners who unlocked it without starting. No Metakocka calls:
// allocation figures come from the stored `mkOrder.lastSeen`, countries from the
// snapshot or the customer directory.
export async function GET(_req: Request, { params }: RouteParams) {
  const { id } = await params;
  const campaignId = toId(id);
  if (!campaignId) return NextResponse.json({ submissions: [], unlocked: [] });

  const sql = getSql();
  const [campaignDoc, docs, grants] = await Promise.all([
    findCampaign(campaignId),
    sql`SELECT * FROM preorder_submissions WHERE campaign_id = ${campaignId} ORDER BY updated_at DESC, id DESC`.then((r) => r.map(submissionTable.fromRow)),
    sql`SELECT * FROM preorder_access WHERE campaign_id = ${campaignId} ORDER BY granted_at DESC NULLS LAST, id DESC`.then((r) => r.map(accessGrants.fromRow)),
  ]);

  const view = campaignDoc ? toCampaignView(campaignDoc) : null;
  const directory = await getMkCustomersByIds([...docs.map((d) => d.partnerMkId), ...grants.map((g) => g.partnerMkId)]);
  const isoOf = (partnerMkId: string) => {
    const c = directory.get(partnerMkId);
    return c ? effectiveCountryIso(c) : null;
  };

  const submissions = docs.map((d) => {
    const summary = toSubmissionSummary(d, isoOf(d.partnerMkId));
    // Legacy submissions (no snapshot) still show admin-confirmed totals recomputed
    // from the campaign's current prices.
    if (!view || d.snapshot) return summary;
    const quantities: Record<string, number> = {};
    const fulfil: Record<string, { confirmedQty: number | null; lineStatus: LineStatus }> = {};
    for (const l of d.lines) {
      quantities[l.rowId] = l.qty;
      fulfil[l.rowId] = { confirmedQty: l.confirmedQty ?? null, lineStatus: (l.lineStatus ?? "pending") as LineStatus };
    }
    return { ...summary, confirmedTotals: computeConfirmedTotals(view, quantities, fulfil) };
  });

  // Partners who UNLOCKED the campaign (via the invite link) but haven't started a
  // submission yet — so the admin can see who has the link.
  const submittedPartners = new Set(docs.map((d) => d.partnerMkId));
  const unlocked = grants.filter((g) => !submittedPartners.has(g.partnerMkId)).map((g) => toAccessSummary(g, isoOf(g.partnerMkId)));

  return NextResponse.json({ submissions, unlocked });
}
