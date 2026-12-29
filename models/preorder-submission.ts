// models/preorder-submission.ts
//
// One partner's preorder in a campaign. Keyed uniquely by (campaignId, partnerMkId, seq):
// seq 1 is the first preorder; a campaign with `allowMultiplePreorders` lets the partner
// start preorder 2, 3, … once the previous one is submitted. The partner is
// always resolved from the session email server-side (never trusted from the client).
// Wire view is PreorderSubmission / PortalSubmission in types/preorder.ts.
//
// Lifecycle (lib/preorder-submit.ts + lib/preorder-mk.ts):
//   draft ──submit──▶ submitted (+ snapshot, mkOrder.state=pending)
//                        ├─ MK put_document ok   → mkSalesOrder ref, mkOrder.state=created
//                        └─ MK failed            → mkOrder.state=failed (retryable)
//   admin "Show order to customer" → resultPublishedToCustomer=true
//   admin unlock (→ draft) detaches the order into mkSalesOrderHistory.
//
// `mkSalesOrder` is the REFERENCE (unchanged legacy shape, only written once an order
// exists); `mkOrder` is the registration STATE. They are separate so a pending attempt
// never has to satisfy the reference's `required` fields — every later doc.save()
// on the legacy PATCH path still validates.
import { getSql, toId } from "@/lib/db";
import { boolean, date, list, number, record, text, textMap } from "@/lib/schema";
import { defineTable } from "@/lib/table";
import type { SubmissionStatus, LineStatus, MkOrderState, ConfigSource } from "@/types/preorder";
import type { IPreorderTier } from "@/models/preorder-campaign";

export interface ISubmissionLine {
  rowId: string;
  code: string;
  qty: number;
  confirmedQty?: number | null;
  lineStatus?: LineStatus;
}

export interface IPreorderTerms {
  invoiceAddress?: string;
  shippingAddress?: string;
  country?: string;
  phone?: string;
  deliveryDate?: Date | null;
  comment?: string;
}

export interface ISalesOrderRef {
  mkId: string;
  countCode: string;
  totalPrice?: string | null;
  createdAt?: Date | null;
  createdBy?: string | null;
}

export interface IMkOrderSync {
  state: MkOrderState;
  buyerOrder?: string | null;
  attempts: number;
  lastError?: string | null;
  lastAttemptAt?: Date | null;
  lockedAt?: Date | null;
  lastSeen?: {
    at: Date;
    sumAll?: string | null;
    statusDesc?: string | null;
    lineQty: number;
    hash: string;
  } | null;
}

export interface IDetachedOrder {
  mkId: string;
  countCode: string;
  buyerOrder?: string | null;
  detachedAt: Date;
  detachedBy?: string | null;
  deletedInMk: boolean;
  reason?: string | null;
}

export interface ISnapshotLine {
  rowId: string;
  code: string;
  name: string;
  variantLabel?: string | null;
  image?: string | null;
  tabId: string;
  tabName: string;
  groupId: string;
  groupName: string;
  qty: number;
  unitPrice: number;
  rrp?: number | null;
  partnerPrice?: number | null;
  taxCode?: string | null;
  priceSource: "sheet" | "manual" | "book" | "fallback" | "rrp";
  fixedPrice?: boolean;
  tierPct?: number | null;
  unitNet?: number | null;
  unitVat?: number | null;
  unitGross?: number | null;
  lineNet?: number | null;
  lineVat?: number | null;
  lineGross?: number | null;
}

// Frozen pricing decision of a submission (see types/preorder.ts SnapshotPricing).
export interface ISnapshotPricing {
  kind: "business" | "person";
  basis: "partner" | "rrp";
  countryIso?: string | null;
  vatRate: number;
  vatSource: "campaign" | "global" | "fallback" | "zero-rated" | "exempt" | "market" | "customer";
  mkTaxCode?: string | null;
  rrpDiscountPct?: number | null;
  totals: { net: number; vat: number; gross: number };
}

export interface ICommercialSnapshot {
  resolvedAt: Date;
  countryIso?: string | null;
  market?: { id: string; name: string } | null;
  marketSource?: "country" | "manual" | null;
  partnerPricelist?: string | null;
  currency: string;
  deadline?: Date | null;
  note?: string | null;
  sources: {
    pricelist: ConfigSource;
    currency: ConfigSource;
    deadline: ConfigSource;
    note: ConfigSource;
    minOrderAmount: ConfigSource;
    vat?: ConfigSource;
    priceMode?: ConfigSource;
    tiers: Record<string, ConfigSource>;
  };
  tabs: { tabId: string; tabName: string; tiers: IPreorderTier[] }[];
  lines: ISnapshotLine[];
  pricing?: ISnapshotPricing | null;
}

export interface IPreorderSubmission {
  _id: string;
  campaignId: string;
  partnerMkId: string;
  partnerName: string;
  partnerEmail?: string;
  status: SubmissionStatus;
  terms: IPreorderTerms;
  lines: ISubmissionLine[];
  // `amount` = gross line sum, `discount` = Σ per-tab volume discounts, `net` = payable.
  totals: { qty: number; amount: number; discount?: number; net?: number };
  // Value/qty of the lines an admin has actually CONFIRMED (legacy review flow).
  confirmedTotals: { qty: number; amount: number; discount?: number; net?: number };
  submittedAt?: Date | null;
  firstSubmittedAt?: Date | null;
  submitRevision: number;
  // Which of this partner's preorders in the campaign (1 = the first).
  seq: number;
  submitSource?: "customer" | "admin" | null;
  submittedBy?: string | null;
  // The fill form that last wrote it, so a repeated submit is recognised.
  formKey?: string | null;
  // Customer-initiated request to unlock a submitted preorder for further edits.
  unlockRequestNote?: string | null;
  unlockRequestedAt?: Date | null;
  // The Metakocka sales order currently linked to this submission (reference).
  mkSalesOrder?: ISalesOrderRef | null;
  // Registration state of that order (absent on legacy, hand-pushed submissions).
  mkOrder?: IMkOrderSync | null;
  mkSalesOrderHistory: IDetachedOrder[];
  resultPublishedToCustomer: boolean;
  resultPublishedAt?: Date | null;
  resultPublishedBy?: string | null;
  publishedHash?: string | null;
  snapshot?: ICommercialSnapshot | null;
  createdAt: Date;
  updatedAt: Date;
}

const orNull = { default: null };
const need = { required: true };
const zero = { default: 0 };
const campaignSource = text({ default: "campaign" });

const line = record({
  rowId: text(need),
  code: text(need),
  qty: number({ ...need, min: 0 }),
  confirmedQty: number(orNull),
  lineStatus: text({ default: "pending", oneOf: ["pending", "confirmed", "backorder", "cancelled"] }),
});

const terms = record({
  invoiceAddress: text(),
  shippingAddress: text(),
  country: text(),
  phone: text(),
  deliveryDate: date(orNull),
  comment: text(),
});

const totals = record({ qty: number(zero), amount: number(zero), discount: number(zero), net: number(zero) });

const salesOrderRef = record(
  { mkId: text(need), countCode: text(need), totalPrice: text(orNull), createdAt: date(orNull), createdBy: text(orNull) },
  { default: null },
);

const mkOrder = record(
  {
    state: text({ oneOf: ["pending", "created", "failed"] }),
    buyerOrder: text(orNull),
    attempts: number(zero),
    lastError: text(orNull),
    lastAttemptAt: date(orNull),
    lockedAt: date(orNull),
    lastSeen: record(
      { at: date(need), sumAll: text(orNull), statusDesc: text(orNull), lineQty: number(zero), hash: text({ default: "" }) },
      { default: null },
    ),
  },
  { default: null },
);

const detachedOrder = record({
  mkId: text(need),
  countCode: text({ default: "" }),
  buyerOrder: text(orNull),
  detachedAt: date(need),
  detachedBy: text(orNull),
  deletedInMk: boolean({ default: false }),
  reason: text(orNull),
});

const snapshotLine = record({
  rowId: text(need),
  code: text(need),
  name: text({ default: "" }),
  variantLabel: text(orNull),
  image: text(orNull),
  tabId: text(need),
  tabName: text({ default: "" }),
  groupId: text(need),
  groupName: text({ default: "" }),
  qty: number(need),
  unitPrice: number(need),
  rrp: number(orNull),
  partnerPrice: number(orNull),
  taxCode: text(orNull),
  priceSource: text({ default: "sheet", oneOf: ["sheet", "manual", "book", "fallback", "rrp"] }),
  fixedPrice: boolean({ default: false }),
  tierPct: number(orNull),
  unitNet: number(orNull),
  unitVat: number(orNull),
  unitGross: number(orNull),
  lineNet: number(orNull),
  lineVat: number(orNull),
  lineGross: number(orNull),
});

const snapshot = record(
  {
    resolvedAt: date(need),
    countryIso: text(orNull),
    market: record({ id: text(), name: text() }, { default: null }),
    marketSource: text(orNull),
    partnerPricelist: text(orNull),
    currency: text(need),
    deadline: date(orNull),
    note: text(orNull),
    sources: record({
      pricelist: campaignSource,
      currency: campaignSource,
      deadline: campaignSource,
      note: campaignSource,
      minOrderAmount: campaignSource,
      vat: campaignSource,
      priceMode: campaignSource,
      tiers: textMap,
    }),
    tabs: list(
      record({
        tabId: text(need),
        tabName: text({ default: "" }),
        tiers: list(record({ id: text(need), name: text({ default: "" }), minAmount: number(zero), discountPct: number(zero) })),
      }),
    ),
    lines: list(snapshotLine),
    pricing: record(
      {
        kind: text({ ...need, oneOf: ["business", "person"] }),
        basis: text({ ...need, oneOf: ["partner", "rrp"] }),
        countryIso: text(orNull),
        vatRate: number(need),
        vatSource: text({ ...need, oneOf: ["campaign", "global", "fallback", "zero-rated", "exempt", "market", "customer"] }),
        mkTaxCode: text(orNull),
        rrpDiscountPct: number(orNull),
        totals: record({ net: number(zero), vat: number(zero), gross: number(zero) }),
      },
      { default: null },
    ),
  },
  { default: null },
);

export const submissions = defineTable<IPreorderSubmission>(
  "preorder_submissions",
  {
    campaignId: text(need),
    partnerMkId: text(need),
    partnerName: text(need),
    partnerEmail: text(),
    status: text({ default: "draft", oneOf: ["draft", "submitted", "confirmed", "closed"] }),
    terms,
    lines: list(line),
    totals,
    confirmedTotals: totals,
    submittedAt: date(orNull),
    firstSubmittedAt: date(orNull),
    submitRevision: number(zero),
    seq: number({ default: 1 }),
    submitSource: text(orNull),
    submittedBy: text(orNull),
    formKey: text(orNull),
    unlockRequestNote: text(orNull),
    unlockRequestedAt: date(orNull),
    mkSalesOrder: salesOrderRef,
    mkOrder,
    mkSalesOrderHistory: list(detachedOrder),
    resultPublishedToCustomer: boolean({ default: false }),
    resultPublishedAt: date(orNull),
    resultPublishedBy: text(orNull),
    publishedHash: text(orNull),
    snapshot,
  },
  { terms: "jsonb", lines: "jsonb", totals: "jsonb", confirmedTotals: "jsonb", mkSalesOrder: "jsonb", mkOrder: "jsonb", mkSalesOrderHistory: "jsonb", snapshot: "jsonb" },
);

/** One preorder; null for an unknown or malformed id. */
export async function findSubmission(id: string): Promise<IPreorderSubmission | null> {
  const key = toId(id);
  return key ? submissions.findById(key) : null;
}

/** Set whole fields of a preorder, whatever its state. Null when it no longer exists. */
export async function updateSubmission(id: string, set: Partial<IPreorderSubmission>): Promise<IPreorderSubmission | null> {
  const sql = getSql();
  const values = { ...submissions.columns(sql, submissions.cast(set)), updatedAt: new Date() };
  const [r] = await sql`UPDATE preorder_submissions SET ${sql(values)} WHERE id = ${id} RETURNING *`;
  return r ? submissions.fromRow(r) : null;
}
