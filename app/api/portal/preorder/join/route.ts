import { NextResponse } from "next/server";
import { getPortalAccess, isAgentAccess, resolvePortalAccount } from "@/lib/portal";
import { getSql } from "@/lib/db";
import { grantAccess } from "@/models/preorder-access";
import { campaigns } from "@/models/preorder-campaign";
import { upsertMkCustomer } from "@/lib/mk-customers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/portal/preorder/join { token } — unlock a campaign for the logged-in
// customer via its magic invite link. Boundary 1: requires a matched Metakocka
// partner (session email). Boundary 2: a valid, non-draft campaign token. Idempotent.
// A portal agent first picks which of their accounts to unlock it for: without an
// `account` the route answers `{ choose: true, accounts }` and grants nothing.
export async function POST(request: Request) {
  const access = await getPortalAccess();
  if (!access.partner) return NextResponse.json({ error: "no-account" }, { status: 403 });

  const body = (await request.json().catch(() => ({}))) as { token?: string; account?: string };
  const token = (body.token || "").trim();
  if (!token) return NextResponse.json({ error: "invalid" }, { status: 400 });

  const [row] = await getSql()`SELECT * FROM preorder_campaigns WHERE share_token = ${token} ORDER BY created_at, id LIMIT 1`;
  const campaign = row ? campaigns.fromRow(row) : null;
  // A draft campaign isn't shareable yet; unknown token → invalid.
  if (!campaign || campaign.status === "draft") {
    return NextResponse.json({ error: "invalid" }, { status: 404 });
  }

  if (isAgentAccess(access) && !body.account) {
    return NextResponse.json({ choose: true, campaignId: campaign._id, title: campaign.title, accounts: access.accounts });
  }
  const resolved = await resolvePortalAccount(body.account, access);
  if (!resolved) return NextResponse.json({ error: "no-account" }, { status: 403 });
  const { partner } = resolved;

  // Grant access (idempotent — re-opening the link just refreshes the partner label).
  await grantAccess(campaign._id, { mkId: partner.mkId, name: partner.name, email: partner.emails?.[0] });

  // Keep the customer directory warm (country for the markets view).
  void upsertMkCustomer(partner).catch(() => undefined);

  return NextResponse.json({ campaignId: campaign._id, title: campaign.title, account: resolved.account });
}
