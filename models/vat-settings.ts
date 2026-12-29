// models/vat-settings.ts
//
// The GLOBAL VAT rate table (Admin → Settings → VAT rates): one singleton document
// keyed "vat" holding a rate per country (any country, not only the EU) plus an
// optional fallback rate for countries without one. Read by the preorder pricing
// resolver (lib/pricing.ts resolveVatRate) — a campaign can override single
// countries (PreorderCampaign.vatOverrides). Never hardcode a rate elsewhere.
import { list, number, record, text } from "@/lib/schema";
import { defineTable } from "@/lib/table";

export interface IVatSettings {
  _id: string;
  key: "vat";
  rates: { iso: string; rate: number }[];
  fallbackRate: number | null;
  // Metakocka tax code per VAT rate (account-specific, e.g. 22 → "EX4", 0 → "000").
  taxCodes: { rate: number; code: string }[];
  updatedBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const rate = number({ required: true, min: 0, max: 100 });

export const vatSettings = defineTable<IVatSettings>(
  "vat_settings",
  {
    key: text({ required: true, default: "vat" }),
    rates: list(record({ iso: text({ required: true }), rate })),
    fallbackRate: number({ default: null, min: 0, max: 100 }),
    taxCodes: list(record({ rate, code: text({ required: true }) })),
    updatedBy: text({ default: null }),
  },
  { rates: "jsonb", taxCodes: "jsonb" },
);
