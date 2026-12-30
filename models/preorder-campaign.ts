// models/preorder-campaign.ts
//
// The admin-authored order sheet: tabs → groups → product rows. Template and campaign
// in one row of `preorder_campaigns`: the sheet is one json column (hundreds of rows,
// always read whole), so builder + fill reads are single-fetch. Wire view is
// PreorderCampaign / PreorderCampaignAdmin in types/preorder.ts.
//
// The inheritance configuration (markets, customer rules, price books) sits in columns
// of its own next to the sheet: there is ONE master campaign, and these small arrays decide what each partner
// effectively sees (lib/preorder-effective.ts). Older campaigns simply read as empty
// arrays ⇒ "campaign default only".
import { getSql, jsonParam, toId, type Sql } from "@/lib/db";
import { boolean, date, list, number, record, text } from "@/lib/schema";
import { defineTable } from "@/lib/table";
import type { CampaignStatus, MarketColor, RowSource, RowTag } from "@/types/preorder";

// A volume-discount tier on a tab (see PreorderTier in types/preorder.ts): reach
// `minAmount` of ordered value inside the tab and every line in it drops by `discountPct`.
export interface IPreorderTier {
  id: string;
  name: string;
  minAmount: number;
  discountPct: number;
}

export interface IPreorderRow {
  id: string;
  source: RowSource;
  code: string;
  ean?: string | null;
  name: string;
  variantLabel?: string | null;
  size?: string | null;
  tag?: RowTag;
  tagColor?: string | null;
  rrp?: number | null;
  partnerPrice?: number | null;
  discountedPrice?: number | null;
  image?: string | null;
  order: number;
  restricted?: boolean;
  fixedPrice?: boolean;
  taxCode?: string | null;
}

export interface IPreorderGroup {
  id: string;
  name: string;
  order: number;
  parentCode?: string | null;
  description?: string | null;
  images?: string[];
  rows: IPreorderRow[];
}

export interface IPreorderTab {
  id: string;
  name: string;
  order: number;
  discountNote?: string | null;
  tiers?: IPreorderTier[];
  tiersLocked?: boolean;
  groups: IPreorderGroup[];
}

// A config layer (market or customer). Absent field = inherit. Arrays default to
// `undefined` on purpose — an empty array is a meaningful override.
export interface ICommercialConfig {
  partnerPricelist?: string | null;
  currency?: string | null;
  deadline?: Date | null;
  note?: string | null;
  minOrderAmount?: number | null;
  hiddenIds?: string[];
  exposedIds?: string[];
  tiersByTab?: { tabId: string; tiers: IPreorderTier[] }[];
  vatMode?: "country" | "exempt" | "fixed" | null;
  vatRate?: number | null;
  vatCompanies?: boolean | null;
  priceMode?: "partner" | "rrp" | null;
  rrpDiscountPct?: number | null;
}

export interface IPreorderMarket {
  id: string;
  name: string;
  color: MarketColor;
  countries: string[];
  kinds?: ("business" | "person")[];
  config: ICommercialConfig;
  updatedAt?: Date | null;
}

export interface ICustomerRule {
  partnerMkId: string;
  partnerName: string;
  marketId?: string | null;
  countryIso?: string | null;
  config: ICommercialConfig;
  note?: string | null;
  updatedAt?: Date | null;
  updatedBy?: string | null;
}

export interface IPriceBook {
  pricelist: string;
  currency?: string | null;
  fetchedAt?: Date | null;
  entries: { code: string; net: number | null; taxCode?: string | null }[];
  missing: number;
}

// A per-country VAT rate that beats the global VAT settings for this campaign.
export interface IVatOverride {
  iso: string; // ISO 3166-1 alpha-2
  rate: number; // percent
}

export interface IPreorderCampaign {
  _id: string;
  title: string;
  season?: string | null;
  currency: string;
  status: CampaignStatus;
  deadline?: Date | null;
  // Metakocka price-list titles that feed the two price columns when catalogue
  // products are added/repriced (matched against ProductPrice.name). Null → fall
  // back to the built-in name heuristic in products/resolve.
  rrpPricelist?: string | null;
  partnerPricelist?: string | null;
  // Secret token for the customer invite ("magic") link. A partner who opens the
  // link is granted access to this campaign. Generated at create, backfilled lazily.
  shareToken?: string | null;
  tabs: IPreorderTab[];
  markets: IPreorderMarket[];
  customerRules: ICustomerRule[];
  priceBooks: IPriceBook[];
  vatOverrides: IVatOverride[];
  // A customer may place another preorder after submitting one (each priced on its own).
  allowMultiplePreorders?: boolean;
  createdBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const orNull = { default: null };
const need = { required: true };

const row = record({
  id: text(need),
  source: text({ ...need, oneOf: ["catalogue", "manual"] }),
  code: text(need),
  ean: text(orNull),
  name: text(need),
  variantLabel: text(orNull),
  size: text(orNull),
  tag: text(orNull),
  tagColor: text(orNull),
  rrp: number(orNull),
  partnerPrice: number(orNull),
  discountedPrice: number(orNull),
  image: text(orNull),
  order: number({ default: 0 }),
  restricted: boolean({ default: false }),
  // No volume (tier) discount on this row — see PreorderRow.fixedPrice.
  fixedPrice: boolean({ default: false }),
  taxCode: text(orNull),
});

const group = record({
  id: text(need),
  name: text(need),
  order: number({ default: 0 }),
  parentCode: text(orNull),
  description: text(orNull),
  images: list(text(), { optional: true }),
  rows: list(row),
});

const tier = record({
  id: text(need),
  name: text({ default: "" }),
  minAmount: number({ default: 0, min: 0 }),
  discountPct: number({ default: 0, min: 0, max: 100 }),
});

const tab = record({
  id: text(need),
  name: text(need),
  order: number({ default: 0 }),
  discountNote: text(orNull),
  tiers: list(tier),
  tiersLocked: boolean({ default: false }),
  groups: list(group),
});

// No field has a default: "not set" must survive a round trip (an empty list or a null
// would turn inherit into override).
const commercialConfig = record({
  partnerPricelist: text(),
  currency: text(),
  deadline: date(),
  note: text(),
  minOrderAmount: number(),
  hiddenIds: list(text(), { optional: true }),
  exposedIds: list(text(), { optional: true }),
  tiersByTab: list(record({ tabId: text(need), tiers: list(tier) }), { optional: true }),
  vatMode: text({ oneOf: ["country", "exempt", "fixed"] }),
  vatRate: number(),
  vatCompanies: boolean(),
  priceMode: text({ oneOf: ["partner", "rrp"] }),
  rrpDiscountPct: number(),
});

const market = record({
  id: text(need),
  name: text(need),
  color: text({ default: "sky", oneOf: ["sky", "violet", "amber", "rose", "emerald", "indigo", "fuchsia", "teal"] }),
  countries: list(text()),
  kinds: list(text({ oneOf: ["business", "person"] })),
  config: commercialConfig,
  updatedAt: date(orNull),
});

const customerRule = record({
  partnerMkId: text(need),
  partnerName: text({ default: "" }),
  marketId: text(orNull),
  countryIso: text(orNull),
  config: commercialConfig,
  note: text(orNull),
  updatedAt: date(orNull),
  updatedBy: text(orNull),
});

const priceBook = record({
  pricelist: text(need),
  currency: text(orNull),
  fetchedAt: date(orNull),
  entries: list(record({ code: text(need), net: number(orNull), taxCode: text(orNull) })),
  missing: number({ default: 0 }),
});

const vatOverride = record({ iso: text(need), rate: number({ ...need, min: 0, max: 100 }) });

export const campaigns = defineTable<IPreorderCampaign>(
  "preorder_campaigns",
  {
    title: text(need),
    season: text(orNull),
    currency: text({ default: "EUR" }),
    status: text({ default: "draft", oneOf: ["draft", "open", "closed"] }),
    deadline: date(orNull),
    rrpPricelist: text(orNull),
    partnerPricelist: text(orNull),
    shareToken: text(orNull),
    tabs: list(tab),
    markets: list(market),
    customerRules: list(customerRule),
    priceBooks: list(priceBook),
    vatOverrides: list(vatOverride),
    allowMultiplePreorders: boolean({ default: false }),
    createdBy: text(orNull),
  },
  { tabs: "jsonb", markets: "jsonb", customerRules: "jsonb", priceBooks: "jsonb", vatOverrides: "jsonb" },
);

/** One campaign; null for an unknown or malformed id. */
export async function findCampaign(id: string): Promise<IPreorderCampaign | null> {
  const key = toId(id);
  return key ? campaigns.findById(key) : null;
}

/** Change a campaign that was read earlier: see `edit` in lib/table.ts. */
export function editCampaign<R>(doc: IPreorderCampaign, change: (doc: IPreorderCampaign) => R): Promise<R> {
  return campaigns.edit(doc, change);
}

/** Replace the price books only. The builder autosaves the sheet at the same time. */
export async function savePriceBooks(doc: IPreorderCampaign, books: IPriceBook[], sql: Sql = getSql()): Promise<void> {
  const { priceBooks } = campaigns.cast({ priceBooks: books });
  await sql`UPDATE preorder_campaigns SET price_books = ${jsonParam(sql, priceBooks)}, updated_at = ${new Date()} WHERE id = ${doc._id}`;
  doc.priceBooks = priceBooks as IPriceBook[];
}

/** Remove a campaign with its preorders and grants, all or nothing. */
export async function deleteCampaign(id: string): Promise<boolean> {
  const key = toId(id);
  if (!key) return false;
  return (await getSql().begin(async (tx) => {
    const gone = await tx`DELETE FROM preorder_campaigns WHERE id = ${key}`;
    if (!gone.count) return false;
    await tx`DELETE FROM preorder_submissions WHERE campaign_id = ${key}`;
    await tx`DELETE FROM preorder_access WHERE campaign_id = ${key}`;
    return true;
  })) as boolean;
}
