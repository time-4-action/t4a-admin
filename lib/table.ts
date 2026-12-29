// lib/table.ts
//
// A table whose rows are documents: some fields are real columns, nested ones are json.
// It turns rows into documents (lib/schema.ts fills defaults and types) and back, and
// holds the one way to edit a document. The queries themselves are plain SQL in the
// code that needs them.
import type postgres from "postgres";
import { getSql, jsonParam, newId, type Sql } from "@/lib/db";
import { castFields, ValidationError, type Fields, type Issue } from "@/lib/schema";

type Doc = { _id: string; createdAt?: Date; updatedAt?: Date };
type Row = Record<string, unknown>;

export function defineTable<T extends Doc>(name: string, fields: Fields, jsonColumns: Partial<Record<keyof T & string, "json" | "jsonb">>) {
  const names = Object.keys(fields);

  /**
   * Cast the fields present in `data` for a write. Throws on a value of the wrong type;
   * with `validate` also on a missing required field, an unknown enum value or a number
   * out of range.
   */
  function cast(data: Row, validate = false): Row {
    const issues: Issue[] = [];
    const present = Object.fromEntries(names.filter((k) => data[k] !== undefined).map((k) => [k, fields[k]]));
    const out = castFields(present, data, "", issues);
    refuse(issues, validate);
    return out;
  }

  function refuse(issues: Issue[], validate: boolean) {
    const bad = issues.filter((i) => i.problem === "wrong type" || (validate && i.problem !== "unknown field"));
    if (bad.length) throw new ValidationError(bad);
  }

  /** Column values for `INSERT … ${sql(…)}` / `SET ${sql(…)}`. */
  function columns(sql: Sql, values: Row): Record<string, postgres.ParameterOrFragment<never>> {
    return Object.fromEntries(
      Object.entries(values)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, jsonColumns[k as keyof T & string] ? jsonParam(sql, v, jsonColumns[k as keyof T & string]) : v]),
    ) as Record<string, postgres.ParameterOrFragment<never>>;
  }

  function fromRow(row: Row): T {
    // SQL NULL is "not there": the field's default applies (null for most).
    const raw = Object.fromEntries(names.map((k) => [k, row[k] ?? undefined]));
    return { _id: row.id, ...castFields(fields, raw, "", []), createdAt: row.createdAt, updatedAt: row.updatedAt } as unknown as T;
  }

  return {
    name,
    fields,
    cast,
    columns,
    fromRow,

    async findById(id: string, sql: Sql = getSql()): Promise<T | null> {
      const [row] = await sql`SELECT * FROM ${sql(name)} WHERE id = ${id}`;
      return row ? fromRow(row) : null;
    },

    /** A complete new row: every default filled in, ready for `INSERT INTO … ${sql(…)}`. */
    newRow(sql: Sql, data: Row, o: { validate?: boolean; now?: Date } = {}) {
      const now = o.now ?? new Date();
      const issues: Issue[] = [];
      const full = castFields(fields, data, "", issues);
      refuse(issues, !!o.validate);
      return { id: newId(), ...columns(sql, full), createdAt: now, updatedAt: now };
    },

    async insert(data: Row, sql: Sql = getSql()): Promise<T> {
      const [row] = await sql`INSERT INTO ${sql(name)} ${sql(this.newRow(sql, data, { validate: true }))} RETURNING *`;
      return fromRow(row);
    },

    /**
     * Edit a document that was read earlier. The row is locked and `doc` is refreshed
     * from it before `change` runs, so an edit is always made on the current state and
     * two edits of one document never lose each other. Only the columns that changed are
     * written, and the default of a field that was never stored: from its first edit on, a
     * document holds it. `change` must be synchronous: the lock is held while it runs.
     */
    async edit<R>(doc: T, change: (doc: T) => R): Promise<R> {
      return (await getSql().begin(async (tx) => {
        const [row] = await tx`SELECT * FROM ${tx(name)} WHERE id = ${doc._id} FOR UPDATE`;
        if (!row) throw new Error(`${name}: ${doc._id} no longer exists`);
        replace(doc, fromRow(row));
        const before = Object.fromEntries(names.map((k) => [k, JSON.stringify((doc as Row)[k])]));
        const result = change(doc);
        const after = cast(doc as Row);
        const edited = names.filter((k) => JSON.stringify(after[k]) !== before[k]);
        const defaults = names.filter((k) => row[k] == null && after[k] != null);
        const changed = Object.fromEntries([...edited, ...defaults].map((k) => [k, after[k] ?? null]));
        if (Object.keys(changed).length) {
          cast(changed, true);
          const updatedAt = edited.length ? new Date() : doc.updatedAt!;
          await tx`UPDATE ${tx(name)} SET ${tx({ ...columns(tx, changed), updatedAt })} WHERE id = ${doc._id}`;
          replace(doc, { _id: doc._id, ...after, createdAt: doc.createdAt, updatedAt } as unknown as T);
        }
        return result;
      })) as R;
    },
  };
}

function replace(target: object, source: object) {
  for (const k of Object.keys(target)) delete (target as Row)[k];
  Object.assign(target, source);
}
