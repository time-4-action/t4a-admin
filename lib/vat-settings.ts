// lib/vat-settings.ts — read / write the global VAT rate table (models/vat-settings.ts).
import "server-only";
import { getSql } from "@/lib/db";
import { vatSettings } from "@/models/vat-settings";
import { normalizeTaxCodes, normalizeVatRate, normalizeVatRateMap, type VatConfig } from "@/lib/pricing";

export type VatSettingsView = VatConfig & { updatedAt: string | null; updatedBy: string | null };

const EMPTY: VatSettingsView = { rates: {}, fallbackRate: null, taxCodes: [], updatedAt: null, updatedBy: null };

// The current table. An absent row reads as "nothing configured" — the
// resolver then reports every consumer order as vat-missing rather than guessing.
export async function getVatSettings(): Promise<VatSettingsView> {
  const [row] = await getSql()`SELECT * FROM vat_settings WHERE key = 'vat'`;
  if (!row) return EMPTY;
  const doc = vatSettings.fromRow(row);
  return {
    rates: normalizeVatRateMap(doc.rates),
    fallbackRate: normalizeVatRate(doc.fallbackRate),
    taxCodes: normalizeTaxCodes(doc.taxCodes),
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
    updatedBy: doc.updatedBy ?? null,
  };
}

// Full replace (PUT semantics): a country left out of `rates` loses its rate;
// invalid entries are dropped, not "fixed". `taxCodes` (the Metakocka code per rate,
// no longer edited in the UI — MK_ZERO_TAX_CODE / tax_factor cover the lines) is
// only replaced when the caller sends it.
export async function saveVatSettings(
  input: { rates: unknown; fallbackRate: unknown; taxCodes?: unknown },
  updatedBy: string | null,
): Promise<VatSettingsView> {
  const rates = normalizeVatRateMap(input.rates);
  const sql = getSql();
  const values = {
    rates: Object.keys(rates)
      .sort()
      .map((iso) => ({ iso, rate: rates[iso] })),
    fallbackRate: normalizeVatRate(input.fallbackRate),
    ...(input.taxCodes !== undefined ? { taxCodes: normalizeTaxCodes(input.taxCodes) } : {}),
    updatedBy,
  };
  await sql`
    INSERT INTO vat_settings ${sql(vatSettings.newRow(sql, values))}
    ON CONFLICT (key) DO UPDATE SET ${sql({ ...vatSettings.columns(sql, vatSettings.cast(values)), updatedAt: new Date() })}`;
  return getVatSettings();
}
