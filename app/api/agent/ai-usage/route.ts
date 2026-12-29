import { agentError, agentJson, agentRoute } from "@/lib/agent-api";
import { loadAgentAiUsage } from "@/lib/agent-ai-usage";
import { CHAT_UNAVAILABLE, chatOrNull } from "@/lib/chat-db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/agent/ai-usage?userId= — AI cost / token totals by model and by user
// (dev users excluded like the AI dashboard), user limits, conversations today. 503 when
// the chat app's database is not available.
export const GET = agentRoute(async (req) => {
  const usage = await chatOrNull(loadAgentAiUsage({ userId: new URL(req.url).searchParams.get("userId") }));
  return usage ? agentJson(usage) : agentError(CHAT_UNAVAILABLE.message, 503);
});
