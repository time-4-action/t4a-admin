import { agentError, agentJson, agentWriteRoute } from "@/lib/agent-api";
import { getAgentCampaign } from "@/lib/agent-preorders";
import { applyCampaignStatus, CAMPAIGN_STATUSES } from "@/lib/preorder-admin";
import { editCampaign, findCampaign } from "@/lib/preorder";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

// POST /api/agent/preorders/campaigns/:id/status
//   { actor, status: "draft" | "open" | "closed", deadline?: ISO date | null }
// Open / close / back-to-draft a campaign (and optionally move its deadline), the
// same change as the campaign builder's save (applyCampaignStatus). The admin UI
// records no acting user on a campaign, so the actor is only in the audit log line.
// → 200 { campaign } (the summary of GET /api/agent/preorders/campaigns/:id).
export const POST = agentWriteRoute<Ctx>("PATCH /api/admin/preorder/campaigns/[id]", async (w, { params }) => {
  const { id } = await params;
  w.target = id;
  const { status, deadline } = w.body;
  const details: string[] = [];
  if (typeof status !== "string" || !(CAMPAIGN_STATUSES as string[]).includes(status)) {
    details.push(`status must be one of ${CAMPAIGN_STATUSES.join(", ")}`);
  }
  const hasDeadline = "deadline" in w.body;
  if (hasDeadline && deadline !== null && (typeof deadline !== "string" || Number.isNaN(Date.parse(deadline)))) {
    details.push("deadline must be an ISO date string or null");
  }
  if (details.length) return agentError("invalid request", 400, details);

  const doc = await findCampaign(id);
  if (!doc) return agentError("campaign not found", 404);
  await editCampaign(doc, (d) => applyCampaignStatus(d, hasDeadline ? { status, deadline: deadline as string | null } : { status }));

  const data = await getAgentCampaign(id);
  return data ? agentJson({ campaign: data.campaign }) : agentError("campaign not found", 404);
});
