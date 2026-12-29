// The database connection breaks during a preorder submit, at every point of it. Whatever
// the moment: one preorder, one Metakocka order, and an answer that says how it stands.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSql, retryLost } from "@/lib/db";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import { toPortalSubmissionView } from "@/lib/preorder";
import { REGISTRATION_STALE_MS } from "@/types/preorder";
import { registerSalesOrder } from "@/lib/preorder-mk";
import { saveOrSubmitPreorder, type SubmitResult } from "@/lib/preorder-submit";
import { campaigns, type IPreorderCampaign } from "@/models/preorder-campaign";
import { submissions } from "@/models/preorder-submission";
import { buyerOrderKey } from "@/types/preorder";
import { clearDb, create, find as findRows, startDb, stopDb } from "./helpers/db";
import { baseCampaign, vatConfig } from "./helpers/fixtures";
import { MkFake, type FakeMode } from "./helpers/mk-fake";
import { Relay } from "./helpers/relay";

let relay: Relay;
beforeAll(async () => {
  await startDb();
  await closeSql();
  relay = new Relay(process.env.DATABASE_URL!);
  process.env.DATABASE_URL = await relay.start();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(async () => {
  await stopDb();
  await relay.stop();
});
afterEach(() => {
  relay.rule = () => "pass";
  relay.down = false;
});

// Looking at the result must not fail because of the break that was just made.
const find = () => retryLost(() => findRows(submissions));

let campaign: IPreorderCampaign;
let mk: MkFake;
beforeEach(() => reset());
async function reset(mode: FakeMode = "ok", draft = false) {
  await retryLost(clearDb);
  invalidateAuth0Cache();
  const c = baseCampaign();
  campaign = await create(campaigns, { title: c.title, season: c.season, currency: c.currency, status: "open", tabs: c.tabs, markets: c.markets, customerRules: c.customerRules, priceBooks: c.priceBooks, allowMultiplePreorders: true });
  mk = new MkFake();
  if (draft) await send("save");
  mk.mode = mode;
}
const ROW = baseCampaign().tabs[0].groups[0].rows[0].id;
function send(action: "save" | "submit"): Promise<SubmitResult> {
  return saveOrSubmitPreorder({
    campaignDoc: campaign, partner: { mkId: "p1", name: "Surf Shop X", email: "shop@example.com", mk: mk.partnerById },
    quantities: { [ROW]: 2 }, terms: { comment: "x" }, action, actor: { source: "customer" }, port: mk, vat: vatConfig,
  });
}

/** Everything is well in the end: retried once stale, there is one preorder with its one order. */
async function settles(where: string) {
  const [first, ...more] = await find();
  expect(more, where).toEqual([]);
  expect(first.status, where).toBe("submitted");
  expect(first.submitRevision, where).toBe(1);
  if (first.mkOrder!.state !== "created") {
    mk.mode = "ok";
    await registerSalesOrder(first._id, { source: "customer" }, { port: mk, partner: mk.partnerById, now: new Date(Date.now() + REGISTRATION_STALE_MS + 1000) });
  }
  const [doc] = await find();
  expect(doc.mkOrder, where).toMatchObject({ state: "created", buyerOrder: buyerOrderKey(doc._id, 1) });
  expect([...mk.orders.keys()], where).toEqual([doc.mkSalesOrder!.mkId]);
  expect(mk.creates.length, where).toBe(1);
}

/** Breaks the connection at the n-th piece of traffic; false when the submit has fewer. */
async function submitWithCutAt(n: number, how: "cut-before" | "cut-after"): Promise<{ hit: boolean; ordered: boolean; result: SubmitResult }> {
  let seen = 0;
  let hit = false;
  let ordered = false;
  relay.rule = () => {
    if (++seen !== n) return "pass";
    hit = true;
    ordered = mk.orders.size > 0;
    return how;
  };
  const result = await send("submit");
  relay.rule = () => "pass";
  await new Promise((r) => setTimeout(r, 30)); // a cut after the last piece is still to come
  return { hit, ordered, result };
}

describe.each([
  ["a new preorder", "ok", false],
  ["a saved draft", "ok", true],
  ["an order Metakocka took but answered with an error", "commit-then-throw", false],
] as [string, FakeMode, boolean][])("one break at every step: %s", (_name, mode, draft) => {
  it.each(["cut-before", "cut-after"] as const)("%s", async (how) => {
    const cuts = { before: 0, after: 0 };
    for (let n = 1; ; n++) {
      await reset(mode, draft);
      const { hit, ordered, result } = await submitWithCutAt(n, how);
      const where = `${how} ${n}, ${ordered ? "after" : "before"} the order`;
      expect(result.ok, `${where}: ${JSON.stringify(result)}`).toBe(true);
      // The connection is back at once, so the registration ends in the same request too.
      if (result.ok) expect(toPortalSubmissionView(result.doc).registration.state, where).toBe("done");
      await settles(where);
      if (!hit) break;
      cuts[ordered ? "after" : "before"]++;
    }
    expect(cuts.before).toBeGreaterThan(5);
    expect(cuts.after).toBeGreaterThan(1);
  }, 240_000);
});

describe("the database goes away during a submit and stays away", () => {
  it("before the order: nothing is sent, and it goes through later", async () => {
    const look = mk.getByBuyerOrder;
    mk.getByBuyerOrder = async (key) => {
      relay.down = true;
      relay.cut();
      return look(key);
    };
    const r = await send("submit");
    // Reading the campaign for the order fails, so no order is made.
    expect(mk.creates).toHaveLength(0);
    expect(r.ok && toPortalSubmissionView(r.doc).registration.state).toBe("pending");
    relay.down = false;
    mk.getByBuyerOrder = look;
    await settles("down before");
  }, 60_000);

  it("after the order: it reads as submitted, and the retry finds that order", async () => {
    const make = mk.create;
    mk.create = async (input) => {
      const res = await make(input);
      relay.down = true;
      relay.cut();
      return res;
    };
    const r = await send("submit");
    expect(r.ok && [r.doc.status, toPortalSubmissionView(r.doc).registration, r.register?.state]).toEqual(["submitted", { state: "pending", canRetry: false }, "pending"]);
    relay.down = false;
    // Too early for a retry: the first attempt still counts as running.
    const [doc] = await find();
    expect((await registerSalesOrder(doc._id, { source: "customer" }, { port: mk })).state).toBe("pending");
    await settles("down after");
  }, 60_000);

  it("while the submit is saved: the answer says that this is not known", async () => {
    await closeSql(); // on a new connection the statements are sent as text
    relay.rule = (toServer, d) => {
      if (!toServer || !d.toString("latin1").toLowerCase().includes("commit")) return "pass";
      relay.down = true;
      return "cut-after";
    };
    const r = await send("submit");
    expect(r).toMatchObject({ ok: false, status: 503, error: "unconfirmed" });
    relay.down = false;
    relay.rule = () => "pass";
    await settles("down while saving");
  }, 60_000);
});
