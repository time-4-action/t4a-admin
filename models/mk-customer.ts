// models/mk-customer.ts
//
// A local directory of Metakocka partners ("customers" in the admin UI), campaign-
// independent. Populated by the explicit "Sync from Metakocka" action (every partner in
// one pull), and kept warm by cheap upserts whenever a partner passes through the
// preorder flow (invite join, portal load, admin picker). It exists so the Markets &
// Customers views never fan out to MK on render: country, address and the (manual)
// coordinates are all here.
//
// MK carries no coordinates. `manualGeo` is the only per-customer position — set by an
// admin in the customer drawer; everyone else is placed on their country's centroid
// client-side. `countryIso` is resolved from MK's localized country NAME
// (lib/countries.ts); `countryIsoManual` lets an admin fix an unresolvable one.
import { boolean, date, list, number, record, text } from "@/lib/schema";
import { defineTable } from "@/lib/table";

export interface IMkCustomer {
  _id: string;
  partnerMkId: string;
  countCode?: string | null;
  name: string;
  emails: string[];
  phone?: string | null;
  taxId?: string | null;
  businessEntity?: boolean | null;
  foreignCountry?: boolean | null;
  address: { street?: string | null; postNumber?: string | null; city?: string | null; countryRaw?: string | null };
  countryIso?: string | null; // resolved from MK
  countrySource?: "mk" | "home-fallback" | null;
  countryResolverVersion?: number | null; // lib/countries COUNTRY_RESOLVER_VERSION at resolve time
  countryIsoManual?: string | null; // admin override
  manualGeo?: { lat: number; lng: number; setBy?: string | null; setAt: Date } | null;
  mkSyncedAt: Date;
  lastSeenInMk: Date;
  stale: boolean; // not returned by the last full sync
  createdAt: Date;
  updatedAt: Date;
}

const orNull = { default: null };
const need = { required: true };

export const mkCustomers = defineTable<IMkCustomer>(
  "mk_customers",
  {
    partnerMkId: text(need),
    countCode: text(orNull),
    name: text(need),
    emails: list(text()),
    phone: text(orNull),
    taxId: text(orNull),
    businessEntity: boolean(orNull),
    foreignCountry: boolean(orNull),
    address: record({ street: text(orNull), postNumber: text(orNull), city: text(orNull), countryRaw: text(orNull) }),
    countryIso: text(orNull),
    countrySource: text(orNull),
    countryResolverVersion: number(orNull),
    countryIsoManual: text(orNull),
    manualGeo: record({ lat: number(need), lng: number(need), setBy: text(orNull), setAt: date(need) }, { default: null }),
    mkSyncedAt: date(need),
    lastSeenInMk: date(need),
    stale: boolean({ default: false }),
  },
  { address: "jsonb", manualGeo: "jsonb" },
);

// One row (id "mk-customers"): the state of the last full sync.
export interface IMkCustomerSyncState {
  _id: string;
  running: boolean;
  startedAt?: Date | null;
  finishedAt?: Date | null;
  ok?: boolean | null;
  count: number;
  error?: string | null;
}

export const mkCustomerSyncState = defineTable<IMkCustomerSyncState>(
  "mk_customer_sync_state",
  {
    running: boolean({ default: false }),
    startedAt: date(orNull),
    finishedAt: date(orNull),
    ok: boolean(orNull),
    count: number({ default: 0 }),
    error: text(orNull),
  },
  {},
);

export const MK_CUSTOMER_SYNC_ID = "mk-customers";
