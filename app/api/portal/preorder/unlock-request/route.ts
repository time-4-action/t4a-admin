import { NextResponse } from "next/server";
import { resolvePortalAccount } from "@/lib/portal";
import { getSql } from "@/lib/db";
import { toId, toPortalSubmissionView } from "@/lib/preorder";
import { submissions } from "@/models/preorder-submission";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/portal/preorder/unlock-request — a customer asks an admin to unlock their
// submitted preorder so they can edit it, with an optional note explaining why.
// Body: { campaignId, submissionId?, note } — absent submissionId = the latest locked one.
export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { account?: string; campaignId?: string; submissionId?: string; note?: string };
  const resolved = await resolvePortalAccount(body.account);
  if (!resolved) return NextResponse.json({ error: "no-account" }, { status: 404 });
  const { partner } = resolved;
  const campaignId = toId((body.campaignId || "").trim());
  if (!campaignId) return NextResponse.json({ error: "invalid campaign" }, { status: 400 });

  const subId = toId(body.submissionId);
  const sql = getSql();
  const [row] = await sql`
    SELECT * FROM preorder_submissions
    WHERE campaign_id = ${campaignId} AND partner_mk_id = ${partner.mkId} AND ${subId ? sql`id = ${subId}` : sql`true`}
    ORDER BY seq DESC LIMIT 1`;
  const doc = row ? submissions.fromRow(row) : null;
  if (!doc) return NextResponse.json({ error: "not found" }, { status: 404 });

  // Only a locked (submitted/confirmed) preorder can be requested to unlock. Checked on
  // the current record: an admin may be unlocking it at this moment.
  const requested = await submissions.edit(doc, (d) => {
    if (d.status !== "submitted" && d.status !== "confirmed") return false;
    d.unlockRequestNote = (body.note || "").trim().slice(0, 2000) || null;
    d.unlockRequestedAt = new Date();
    return true;
  });
  if (!requested) return NextResponse.json({ error: "not locked" }, { status: 400 });

  return NextResponse.json({ submission: toPortalSubmissionView(doc) });
}
