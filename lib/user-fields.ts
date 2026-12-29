// lib/user-fields.ts — what the Users pages may send to Auth0 about a person. Only these
// fields go through; anything else is refused by name, so nothing is dropped silently.

type Check = (v: unknown) => string | null;
type Result = { ok: true; fields: Record<string, string | boolean> } | { ok: false; error: string };

const text = (max: number): Check => (v) =>
  typeof v === "string" && v.trim() !== "" && v.length <= max ? null : `must be a text of 1 to ${max} characters`;
const email: Check = (v) =>
  typeof v === "string" && v.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(v) ? null : "must be an email address";
const url: Check = (v) =>
  typeof v === "string" && v.length <= 2048 && /^https?:\/\/\S+$/i.test(v) ? null : "must be a web address";
const flag: Check = (v) => (typeof v === "boolean" ? null : "must be true or false");

function pick(body: unknown, allowed: Record<string, Check>, required: string[] = []): Result {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "body must be a JSON object" };
  const fields: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(body)) {
    if (!Object.hasOwn(allowed, key)) return { ok: false, error: `${key} can't be set here` };
    const problem = allowed[key](value);
    if (problem) return { ok: false, error: `${key} ${problem}` };
    fields[key] = value as string | boolean;
  }
  const missing = required.find((k) => !(k in fields));
  return missing ? { ok: false, error: `${missing} is required` } : { ok: true, fields };
}

/** PATCH /api/admin/users/[id] */
export const userChanges = (body: unknown) =>
  pick(body, { name: text(300), email, picture: url, password: text(500), blocked: flag });

/** POST /api/admin/users */
export const newUserFields = (body: unknown) =>
  pick(body, { name: text(300), username: text(128), email, password: text(500) }, ["email", "password"]);
