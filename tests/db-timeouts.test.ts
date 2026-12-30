// A database that stops answering without closing its connections: requests fail in
// seconds instead of waiting. The server is reached through a relay that can fall silent.
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connect, errorText } from "@/lib/db";
import { createDatabase, dropDatabase, startDb, stopDb } from "./helpers/db";
import { Relay } from "./helpers/relay";

let direct = "";
let relay: Relay;
let relayed = "";
let silent = false;
let goodbyes = 0; // connections the client closed properly
const open: postgres.Sql[] = [];

beforeAll(async () => {
  await startDb();
  direct = await createDatabase();
  relay = new Relay(direct);
  relayed = await relay.start();
  relay.rule = (toServer, d) => {
    if (toServer && d[0] === 0x58) goodbyes++;
    return silent ? "drop" : "pass";
  };
});
afterAll(async () => {
  await Promise.all(open.map((sql) => sql.end({ timeout: 0 })));
  await relay.stop();
  await dropDatabase(direct);
  await stopDb();
});

function through(options: Parameters<typeof connect>[1]) {
  const sql = connect(relayed, options);
  open.push(sql);
  return sql;
}
const fails = async (work: Promise<unknown>) => {
  const from = Date.now();
  const err = await work.then(() => null, (e: Error & { code?: string }) => e);
  return { code: err?.code, seconds: (Date.now() - from) / 1000 };
};

describe("timeouts", () => {
  it("a statement that takes too long is ended by Postgres", async () => {
    const sql = through({ max: 1, statementSeconds: 1 });
    expect((await fails(sql`SELECT pg_sleep(4)`)).code).toBe("57014");
    expect(await sql`SELECT 1 AS n`).toMatchObject([{ n: 1 }]);
  });

  it("a silent server: statements, transactions and new connections fail, and it works again after", async () => {
    const sql = through({ max: 2, statementSeconds: 1 });
    await sql`SELECT 1`;
    let entered = () => {};
    const inside = new Promise<void>((r) => (entered = r));
    let go = () => {};
    const silence = new Promise<void>((r) => (go = r));
    const transaction = fails(sql.begin(async (tx) => {
      await tx`SELECT 1`;
      entered();
      await silence;
      await tx`SELECT 2`;
    }));
    await inside;
    silent = true;
    go();
    const [a, b] = await Promise.all([transaction, fails(sql`SELECT 3`)]);
    const lost = ["ETIMEDOUT", "CONNECTION_CLOSED", "CONNECT_TIMEOUT"];
    expect(lost).toContain(a.code);
    expect(lost).toContain(b.code);
    expect(Math.max(a.seconds, b.seconds)).toBeLessThan(12);
    expect(await fails(sql`SELECT 4`)).toMatchObject({ code: "CONNECT_TIMEOUT" });
    silent = false;
    await vi.waitFor(async () => expect(await sql`SELECT 5 AS n`).toMatchObject([{ n: 5 }]), { timeout: 10_000 });
  }, 60_000);

  it("a connection that is not used is closed, not dropped with an error", async () => {
    const sql = through({ max: 1, statementSeconds: 1 });
    await sql`SELECT 1`;
    const before = goodbyes;
    await vi.waitFor(() => expect(goodbyes).toBeGreaterThan(before), { timeout: 4000 });
    expect(await sql`SELECT 2 AS n`).toMatchObject([{ n: 2 }]);
  });
});

it("an error is logged as its code and message, without the values of the query", async () => {
  const sql = through({ max: 1 });
  await sql`CREATE TABLE logged (email text UNIQUE)`;
  await sql`INSERT INTO logged VALUES ('ana@example.com')`;
  const err = await sql`INSERT INTO logged VALUES (${"ana@example.com"})`.catch((e) => e);
  expect(errorText(err)).toBe('23505: duplicate key value violates unique constraint "logged_email_key"');
  expect(errorText("plain")).toBe("plain");
});
