// The answer to a customer's unlock request is the customer's view of the preorder.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
vi.mock("@/lib/portal", () => ({ resolvePortalAccount: async () => ({ partner: { mkId: "p1", name: "Surf Shop" } }) }));

import { startMongo, stopMongo } from "./helpers/mongo";
import { PreorderSubmission, toObjectId } from "@/lib/preorder";
import { POST } from "@/app/api/portal/preorder/unlock-request/route";

beforeAll(startMongo);
afterAll(stopMongo);

it("records the request and answers with the portal view only", async () => {
  const campaignId = "65f000000000000000000001";
  const doc = await PreorderSubmission.create({
    campaignId: toObjectId(campaignId)!, partnerMkId: "p1", partnerName: "Surf Shop", status: "submitted",
    lines: [{ rowId: "r1", code: "SKU-1", qty: 3, confirmedQty: 1 }],
    mkOrder: { state: "failed", attempts: 2, lastError: "internal detail" },
    mkSalesOrderHistory: [{ mkId: "77", countCode: "PP-77", detachedAt: new Date(), detachedBy: "admin@example.com", reason: "note" }],
  });
  const res = await POST(new Request("http://portal.test/x", { method: "POST", body: JSON.stringify({ campaignId, note: "wrong sizes" }) }));
  expect(res.status).toBe(200);
  const { submission } = await res.json();
  expect(submission).toMatchObject({ id: String(doc._id), unlockRequest: { note: "wrong sizes" }, registration: { state: "failed" } });
  expect(submission.lines).toEqual([{ rowId: "r1", code: "SKU-1", qty: 3 }]);
  for (const k of ["mkOrder", "mkSalesOrder", "mkSalesOrderHistory", "confirmedTotals", "publishedHash", "resultPublishedBy"]) expect(submission).not.toHaveProperty(k);
  expect(JSON.stringify(submission)).not.toContain("internal detail");
});
