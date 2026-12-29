// lib/schema.ts
//
// What a stored record looks like: field types, defaults and limits, applied both when
// a record is written and when it is read back. Rules (the ones the stored data was
// written with):
//
//   • a missing field gets its default; `null` stays null; an empty string is null for
//     numbers and dates; "12" is 12 for a number field;
//   • fields a schema does not name are dropped;
//   • a write with a value that cannot be cast is refused. A write that is also
//     *validated* (a campaign, a preorder edit, a saved build) is refused for a missing
//     required field, an unknown enum value or a number out of range too;
//   • a read never fails: a bad value falls back to the default.
//
// `undefined` defaults matter: in a market / customer config "absent" means inherit and
// null or [] is an override, so absent fields must stay absent.

export type Issue = {
  path: string;
  problem: "unknown field" | "wrong type" | "missing" | "not allowed" | "out of range";
  value?: unknown;
};

export type Field = (value: unknown, path: string, issues: Issue[]) => unknown;

export class ValidationError extends Error {
  constructor(public issues: Issue[]) {
    super(`Validation failed: ${issues.slice(0, 5).map((i) => `${i.path}: ${i.problem}`).join(", ")}`);
    this.name = "ValidationError";
  }
}

type Options = {
  default?: unknown; // a function is called for every record
  required?: boolean; // null, absent and "" are refused
  oneOf?: readonly string[];
  min?: number;
  max?: number;
};

const BAD = Symbol("uncastable");

// Postgres text cannot hold a NUL or half a surrogate pair.
export function cleanText(s: string): string {
  const t = s.includes("\u0000") ? s.replaceAll("\u0000", "") : s;
  return t.isWellFormed() ? t : t.toWellFormed();
}

function toText(v: unknown): unknown {
  if (typeof v === "string") return cleanText(v);
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  if (v instanceof Date) return v.toString();
  // An ObjectId in the old database.
  if (v && typeof v === "object" && "toHexString" in v) return String(v);
  return BAD;
}

function toNumber(v: unknown): unknown {
  if (v === "") return null;
  if (typeof v === "object" && (Array.isArray(v) || typeof (v as object).valueOf() === "object")) {
    // Long / Decimal128 / Int32 in the old database.
    const n = "_bsontype" in (v as object) ? Number(String(v)) : NaN;
    return Number.isNaN(n) ? BAD : n;
  }
  const n = Number(v);
  return Number.isNaN(n) ? BAD : n;
}

function toBoolean(v: unknown): unknown {
  if (v === true || v === "true" || v === 1 || v === "1" || v === "yes") return true;
  if (v === false || v === "false" || v === 0 || v === "0" || v === "no") return false;
  return BAD;
}

function toDate(v: unknown): unknown {
  if (v === "") return null;
  if (typeof v !== "string" && typeof v !== "number" && !(v instanceof Date)) return BAD;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? BAD : d;
}

function scalar(cast: (v: unknown) => unknown) {
  return (o: Options = {}): Field =>
    (value, path, issues) => {
      const fallback = () => (typeof o.default === "function" ? (o.default as () => unknown)() : o.default);
      let v = value === undefined ? fallback() : value === null ? null : cast(value);
      if (v === BAD) {
        issues.push({ path, problem: "wrong type", value });
        v = fallback();
      } else if (o.required && (v == null || v === "")) issues.push({ path, problem: "missing" });
      else if (v != null && o.oneOf && !o.oneOf.includes(v as string)) issues.push({ path, problem: "not allowed", value });
      else if (typeof v === "number" && ((o.min != null && v < o.min) || (o.max != null && v > o.max))) issues.push({ path, problem: "out of range", value });
      return v;
    };
}

export const text = scalar(toText);
export const number = scalar(toNumber);
export const boolean = scalar(toBoolean);
export const date = scalar(toDate);
/** Stored and returned exactly as given. */
export const verbatim = scalar((v) => v);

/** A list. Absent (or null) is [], or stays absent with `{ optional: true }`. */
export function list(item: Field, o: { optional?: boolean } = {}): Field {
  return (value, path, issues) => {
    if (value == null) return o.optional && value === undefined ? undefined : [];
    return (Array.isArray(value) ? value : [value]).map((v, i) => item(v, `${path}[${i}]`, issues));
  };
}

export type Fields = Record<string, Field>;

/** A nested record. Absent is `default` (undefined = {} with its own defaults filled in). */
export function record(fields: Fields, o: { default?: null; required?: boolean } = {}): Field {
  return (value, path, issues) => {
    if (value == null) {
      if (o.required) issues.push({ path, problem: "missing" });
      if ("default" in o) return null;
      return castFields(fields, {}, path, issues);
    }
    if (typeof value !== "object" || Array.isArray(value)) {
      issues.push({ path, problem: "wrong type", value });
      return "default" in o ? null : castFields(fields, {}, path, []);
    }
    return castFields(fields, value as Record<string, unknown>, path, issues);
  };
}

/** string → string */
export const textMap: Field = (value, path, issues) => {
  if (value == null) return {};
  const entries = value instanceof Map ? [...value] : typeof value === "object" ? Object.entries(value) : null;
  if (!entries) {
    issues.push({ path, problem: "wrong type", value });
    return {};
  }
  return Object.fromEntries(entries.map(([k, v]) => [k, text()(v, `${path}.${k}`, issues)]));
};

export function castFields(fields: Fields, raw: Record<string, unknown>, path: string, issues: Issue[]): Record<string, unknown> {
  const at = path ? `${path}.` : "";
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(fields)) {
    const v = field(raw[key], at + key, issues);
    if (v !== undefined) out[key] = v;
  }
  for (const key of Object.keys(raw)) if (!(key in fields) && raw[key] !== undefined) issues.push({ path: at + key, problem: "unknown field", value: raw[key] });
  return out;
}
