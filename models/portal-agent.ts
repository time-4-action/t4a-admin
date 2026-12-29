// models/portal-agent.ts
//
// A portal AGENT: a Metakocka partner (logging in to the portal with their own
// email, like any customer) who may also see — and place preorders for — a set of
// assigned CLIENT partners. Keyed by the agent's own partner id, so the identity
// stays "session email → Metakocka partner" and an admin "viewing as" that partner
// sees exactly the agent view. A client may be assigned to several agents.
import { date, list, record, text } from "@/lib/schema";
import { defineTable } from "@/lib/table";

export interface IPortalAgentClient {
  partnerMkId: string;
  partnerName: string;
  addedAt: Date;
  addedBy?: string | null;
}

export interface IPortalAgent {
  _id: string;
  partnerMkId: string;
  partnerName: string;
  clients: IPortalAgentClient[];
  note?: string | null;
  createdBy?: string | null;
  updatedBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export const portalAgents = defineTable<IPortalAgent>(
  "portal_agents",
  {
    partnerMkId: text({ required: true }),
    partnerName: text({ required: true }),
    clients: list(
      record({
        partnerMkId: text({ required: true }),
        partnerName: text({ required: true }),
        addedAt: date({ default: () => new Date() }),
        addedBy: text({ default: null }),
      }),
    ),
    note: text({ default: null }),
    createdBy: text({ default: null }),
    updatedBy: text({ default: null }),
  },
  { clients: "jsonb" },
);
