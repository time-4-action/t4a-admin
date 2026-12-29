// Rows for the behaviour tests, written the way the app stores them. The tests only
// use these helpers and the app's own routes / services, so they do not depend on the
// database behind them.
import { PreorderCampaign } from "@/models/preorder-campaign";
import { PreorderSubmission } from "@/models/preorder-submission";
import { PreorderAccess } from "@/models/preorder-access";
import { MkCustomer } from "@/models/mk-customer";
import { UserUsage } from "@/models/user-usage";
import { UserLimit } from "@/models/user-limit";
import { Conversation } from "@/models/conversation";
import { COUNTRY_RESOLVER_VERSION } from "@/lib/countries";

type Data = Record<string, unknown>;

export async function seedCampaign(data: Data): Promise<string> {
  return String((await PreorderCampaign.create(data))._id);
}
export async function seedSubmission(data: Data): Promise<string> {
  return String((await PreorderSubmission.create(data))._id);
}
export async function seedAccess(data: Data): Promise<void> {
  await PreorderAccess.create(data);
}
export async function seedCustomer(data: Data): Promise<void> {
  await MkCustomer.create({ mkSyncedAt: new Date(), lastSeenInMk: new Date(), countryResolverVersion: COUNTRY_RESOLVER_VERSION, ...data });
}
export async function seedUsage(rows: Data[]): Promise<void> {
  await UserUsage.create(rows);
}
export async function seedLimit(data: Data): Promise<void> {
  await UserLimit.create(data);
}
export async function seedConversation(data: Data): Promise<string> {
  const { insertedId } = await Conversation.collection.insertOne({ createdAt: new Date(), updatedAt: new Date(), ...data });
  return String(insertedId);
}
