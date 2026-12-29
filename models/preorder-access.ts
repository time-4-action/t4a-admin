// models/preorder-access.ts
//
// A partner's ACCESS to a preorder campaign, granted when they open the campaign's
// magic invite link while logged in (their session email matched a Metakocka partner).
// Campaigns are NOT visible to every logged-in customer — a partner sees a campaign
// only once they hold an access grant (this) or already have a submission on it.
// Keyed uniquely by (campaignId, partnerMkId).
import { getSql, newId } from "@/lib/db";
import { date, text } from "@/lib/schema";
import { defineTable } from "@/lib/table";

export interface IPreorderAccess {
  _id: string;
  campaignId: string;
  partnerMkId: string;
  partnerName: string;
  partnerEmail?: string;
  grantedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export const accessGrants = defineTable<IPreorderAccess>(
  "preorder_access",
  {
    campaignId: text({ required: true }),
    partnerMkId: text({ required: true }),
    partnerName: text({ required: true }),
    partnerEmail: text(),
    grantedAt: date({ default: () => new Date() }),
  },
  {},
);

/**
 * Unlock a campaign for a partner. Repeating it refreshes the name (and the email, when
 * there is one) and keeps the first grant's date.
 */
export async function grantAccess(campaignId: string, partner: { mkId: string; name: string; email?: string | null }): Promise<void> {
  const now = new Date();
  await getSql()`
    INSERT INTO preorder_access (id, campaign_id, partner_mk_id, partner_name, partner_email, granted_at, created_at, updated_at)
    VALUES (${newId()}, ${campaignId}, ${partner.mkId}, ${partner.name}, ${partner.email ?? null}, ${now}, ${now}, ${now})
    ON CONFLICT (campaign_id, partner_mk_id) DO UPDATE SET
      partner_name = excluded.partner_name,
      partner_email = coalesce(excluded.partner_email, preorder_access.partner_email),
      updated_at = excluded.updated_at`;
}

export async function hasAccessGrant(campaignId: string, partnerMkId: string): Promise<boolean> {
  const [r] = await getSql()`SELECT 1 FROM preorder_access WHERE campaign_id = ${campaignId} AND partner_mk_id = ${partnerMkId}`;
  return !!r;
}
