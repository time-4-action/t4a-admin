// Saved Section Builder builds (/api/builder/presets): what the routes store and answer.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ user: { sub: "auth0|a", name: "Ana", email: "ana@example.com" } as Record<string, string> | null }));
vi.mock("@/lib/auth", () => ({ auth0: { getSession: async () => (h.user ? { user: h.user } : null) } }));

import { startMongo, stopMongo, clearMongo } from "./helpers/mongo";
import * as list from "@/app/api/builder/presets/route";
import * as one from "@/app/api/builder/presets/[id]/route";
import * as notes from "@/app/api/builder/presets/[id]/notes/route";
import * as note from "@/app/api/builder/presets/[id]/notes/[noteId]/route";
import * as revert from "@/app/api/builder/presets/[id]/revert/route";

const ANA = { sub: "auth0|a", name: "Ana", email: "ana@example.com" };
const BOR = { sub: "auth0|b", name: "Bor", email: "bor@example.com" };
const UNKNOWN = "64b000000000000000000001";

function req(body?: unknown, url = "http://admin.test/api/builder/presets") {
  return new Request(url, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
}
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
async function json(res: Response) {
  return { status: res.status, text: await res.clone().text(), body: await res.json() };
}
async function create(name: string, config: unknown = { a: 1 }, versionLabel = "v1") {
  return (await json(await list.POST(req({ builder: "radar-chart", name, config, versionLabel })))).body.preset;
}
const patch = async (id: string, body: unknown) => json(await one.PATCH(req(body), ctx({ id })));
const get = async (id: string) => json(await one.GET(req(), ctx({ id })));
const tick = () => new Promise((r) => setTimeout(r, 5));

beforeAll(startMongo);
afterAll(stopMongo);
beforeEach(async () => {
  await clearMongo();
  h.user = ANA;
});

describe("saved builds", () => {
  it("creates a build and answers its summary with a 24-hex id", async () => {
    const r = await json(await list.POST(req({ builder: "radar-chart", name: " Wave ", config: { mode: "single" }, versionLabel: " first " })));
    expect(r.status).toBe(201);
    const actor = { id: "auth0|a", name: "Ana", email: "ana@example.com" };
    expect(r.body.preset).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{24}$/), builder: "radar-chart", name: "Wave", config: { mode: "single" }, versionLabel: "first",
      createdAt: expect.stringMatching(/^\d{4}-.*Z$/), updatedAt: expect.stringMatching(/^\d{4}-.*Z$/), createdBy: actor, updatedBy: actor, noteCount: 0, versionCount: 0,
    });
    expect(r.body.preset.createdAt).toBe(r.body.preset.updatedAt);
  });

  it("keeps the config verbatim, key order included (the builder compares the JSON text)", async () => {
    const config = { zeta: 1, alpha: { y: null, x: [3, { b: 1, a: 2 }] }, "10": "ten", mid: 0.1, on: false, none: [] };
    const p = await create("Order", config);
    const r = await get(p.id);
    expect(JSON.stringify(r.body.preset.config)).toBe(JSON.stringify(config));
  });

  it("refuses bad input and unknown ids", async () => {
    const post = async (b: unknown) => (await json(await list.POST(req(b)))).status;
    expect(await post({ builder: "nope", name: "x", config: {}, versionLabel: "v" })).toBe(400);
    expect(await post({ builder: "layout", name: " ", config: {}, versionLabel: "v" })).toBe(400);
    expect(await post({ builder: "layout", name: "x", config: {} })).toBe(400);
    expect(await post({ builder: "layout", name: "x", versionLabel: "v" })).toBe(400);
    expect((await get("nope")).status).toBe(404);
    expect((await get(UNKNOWN)).status).toBe(404);
    expect((await patch(UNKNOWN, { name: "x" })).status).toBe(404);
    expect((await json(await one.DELETE(req(), ctx({ id: UNKNOWN })))).status).toBe(404);
    h.user = null;
    expect((await json(await list.GET(req()))).status).toBe(401);
  });

  it("finds a build by an upper-case id too", async () => {
    const p = await create("Case");
    expect((await get(p.id.toUpperCase())).body.preset.id).toBe(p.id);
  });

  it("lists newest-edited first, per builder", async () => {
    const a = await create("A");
    await tick();
    await create("B");
    await tick();
    await json(await list.POST(req({ builder: "layout", name: "L", config: {}, versionLabel: "v" })));
    await tick();
    await patch(a.id, { name: "A2" });
    const names = async (qs = "") => (await json(await list.GET(req(undefined, `http://admin.test/api/builder/presets${qs}`)))).body.presets.map((p: { name: string }) => p.name);
    expect(await names()).toEqual(["A2", "L", "B"]);
    expect(await names("?builder=layout")).toEqual(["L"]);
  });

  it("an overwrite keeps the previous state in the history, a rename does not", async () => {
    const p = await create("A", { v: 1 }, "one");
    h.user = BOR;
    const renamed = await patch(p.id, { name: "A2" });
    expect(renamed.body.preset).toMatchObject({ name: "A2", versionCount: 0, updatedBy: { name: "Bor" }, createdBy: { name: "Ana" } });
    const saved = (await patch(p.id, { config: { v: 2 }, versionLabel: "two" })).body.preset;
    expect(saved).toMatchObject({ config: { v: 2 }, versionLabel: "two", versionCount: 1 });
    expect(saved.versions).toEqual([
      { id: expect.stringMatching(/^[0-9a-f]{24}$/), config: { v: 1 }, label: "one", savedBy: { id: "auth0|b", name: "Bor", email: "bor@example.com" }, savedAt: renamed.body.preset.updatedAt },
    ]);
    expect((await patch(p.id, { config: { v: 3 } })).status).toBe(400); // a version needs a name
    expect((await patch(p.id, {})).status).toBe(400);
  });

  it("caps the history at 30 versions, dropping the oldest", async () => {
    const p = await create("A", { v: 0 }, "v0");
    for (let i = 1; i <= 32; i++) await patch(p.id, { config: { v: i }, versionLabel: `v${i}` });
    const labels = (await get(p.id)).body.preset.versions.map((v: { label: string }) => v.label);
    expect(labels).toHaveLength(30);
    expect([...labels].sort()).toEqual(Array.from({ length: 30 }, (_, i) => `v${i + 2}`).sort());
  });

  it("restores a version, and the restore itself is revertible", async () => {
    const p = await create("A", { v: 1 }, "one");
    const v = (await patch(p.id, { config: { v: 2 }, versionLabel: "two" })).body.preset.versions[0];
    const back = await json(await revert.POST(req({ versionId: v.id }), ctx({ id: p.id })));
    expect(back.body.preset).toMatchObject({ config: { v: 1 }, versionLabel: "Restored · one", versionCount: 2 });
    expect(back.body.preset.versions.map((x: { label: string }) => x.label).sort()).toEqual(["one", "two"]);
    expect((await json(await revert.POST(req({ versionId: UNKNOWN }), ctx({ id: p.id })))).status).toBe(404);
    expect((await json(await revert.POST(req({ versionId: "x" }), ctx({ id: p.id })))).status).toBe(400);
  });

  it("notes: anyone adds, only the author deletes", async () => {
    const p = await create("A");
    const added = await json(await notes.POST(req({ text: " looks good " }), ctx({ id: p.id })));
    expect(added.status).toBe(201);
    const n = added.body.preset.notes[0];
    expect(n).toEqual({ id: expect.stringMatching(/^[0-9a-f]{24}$/), author: { id: "auth0|a", name: "Ana", email: "ana@example.com" }, text: "looks good", createdAt: expect.any(String) });
    expect((await json(await notes.POST(req({ text: " " }), ctx({ id: p.id })))).status).toBe(400);
    expect((await json(await notes.POST(req({ text: "x".repeat(4001) }), ctx({ id: p.id })))).status).toBe(400);
    const del = async (noteId: string) => json(await note.DELETE(req(), ctx({ id: p.id, noteId })));
    h.user = BOR;
    expect((await del(n.id)).status).toBe(403);
    h.user = ANA;
    expect((await del(UNKNOWN)).status).toBe(404);
    expect((await del(n.id)).body.preset.notes).toEqual([]);
  });

  it("deletes a build", async () => {
    const p = await create("A");
    expect((await json(await one.DELETE(req(), ctx({ id: p.id })))).body).toEqual({ ok: true });
    expect((await get(p.id)).status).toBe(404);
  });
});
