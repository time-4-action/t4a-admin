import { NextResponse } from "next/server";
import { auth0 } from "@/lib/auth";
import { getSql } from "@/lib/db";
import { submissionCountsByCampaign, toCampaignSummary, toCampaignAdminView, genShareToken } from "@/lib/preorder";
import { campaigns as campaignTable } from "@/models/preorder-campaign";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/admin/preorder/campaigns — list all campaigns (newest first) with counts.
export async function GET() {
  const docs = (await getSql()`SELECT * FROM preorder_campaigns ORDER BY updated_at DESC, id DESC`).map(campaignTable.fromRow);
  const counts = await submissionCountsByCampaign(docs.map((d) => d._id));
  const campaigns = docs.map((d) => toCampaignSummary(d, counts[d._id] ?? 0));
  return NextResponse.json({ campaigns });
}

// POST /api/admin/preorder/campaigns — create a new (draft) campaign.
export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as {
    title?: string;
    season?: string;
    currency?: string;
    deadline?: string | null;
  };
  const title = (body.title || "").trim();
  if (!title) {
    return NextResponse.json({ error: "Title is required" }, { status: 400 });
  }
  const session = await auth0.getSession();
  const doc = await campaignTable.insert({
    title,
    season: body.season?.trim() || null,
    currency: body.currency?.trim() || "EUR",
    deadline: body.deadline ? new Date(body.deadline) : null,
    status: "draft",
    tabs: [],
    shareToken: genShareToken(),
    createdBy: session?.user?.email ?? null,
  });
  return NextResponse.json({ campaign: toCampaignAdminView(doc) }, { status: 201 });
}
