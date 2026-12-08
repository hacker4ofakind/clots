import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SkillStore } from "../src/browser/teach/skills.js";
import { registerSkillRoutes } from "../src/ui-api/routes/skills.js";
import { registerTeachRoutes } from "../src/ui-api/routes/teach.js";
import { ApiError } from "../src/ui-api/server.js";

const md = (name: string) => `---\nname: ${name}\ndescription: Does ${name}.\n---\n# ${name}\n`;
const save = (store: SkillStore, scope: string, name: string) => store.save(scope, name, new Map([["SKILL.md", Buffer.from(md(name))]]));

let root: string;
let skills: SkillStore;
let routes: Map<string, (req: { params: Record<string, string>; body: unknown }) => unknown>;
let calls: string[];
let nextFail: string | undefined;

const call = async (key: string, params: Record<string, string> = {}, body: unknown = {}) => routes.get(key)!({ params, body });
const status = async (p: Promise<unknown>) => p.then(() => 200, (e: unknown) => (e instanceof ApiError ? e.status : 500));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "teach-routes-"));
  skills = new SkillStore(root);
  routes = new Map();
  calls = [];
  nextFail = undefined;
  const result = <T>(name: string, extra: T) => async (...a: unknown[]) => (calls.push(`${name} ${a.join(" ")}`), nextFail ? { ok: false as const, reason: nextFail } : { ok: true as const, ...extra });
  const api = { route: (m: string, p: string, h: never) => void routes.set(`${m} ${p}`, h) } as never;
  const names = () => ["Graphite", "My Shop"];
  registerSkillRoutes(api, { skills, imports: { listLoose: () => [], removeLoose: () => false }, names });
  registerTeachRoutes(api, {
    teach: { start: result("start", { id: "r1" }), stop: result("stop", {}), save: result("save", { name: "book" }), redo: result("redo", { id: "r2" }), discard: result("discard", {}) } as never,
    names,
  });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("the Teach routes", () => {
  it("start takes a scope and nothing else (no name: the Teach worker names the task)", async () => {
    expect(await call("POST /clots/:clot/browser/teach/start", { clot: "graphite" }, { scope: "all" })).toEqual({ id: "r1" });
    expect(calls).toEqual(["start Graphite all"]);
    expect(await status(call("POST /clots/:clot/browser/teach/start", { clot: "graphite" }, { scope: "everyone" }))).toBe(400);
    expect(await status(call("POST /clots/:clot/browser/teach/start", { clot: "nope" }, { scope: "clot" }))).toBe(404);
  });

  it("stop, save, redo and discard answer with the reason as a 409 when refused", async () => {
    expect(await call("POST /teach/:id/save", { id: "r1" })).toEqual({ ok: true, name: "book" });
    expect(await call("POST /teach/:id/redo", { id: "r1" })).toEqual({ id: "r2" });
    expect(await call("POST /teach/:id/discard", { id: "r1" })).toEqual({ ok: true });
    expect(await call("POST /clots/:clot/browser/teach/stop", { clot: "graphite" })).toEqual({ ok: true });
    nextFail = "That recording is already saved.";
    for (const key of ["POST /teach/:id/save", "POST /teach/:id/redo", "POST /teach/:id/discard"]) {
      expect(await status(call(key, { id: "r1" }))).toBe(409);
    }
    await expect(call("POST /teach/:id/save", { id: "r1" })).rejects.toThrow("already saved");
  });

  it("lists every skill: each Clot's own, named by the Clot, and every Clot's", async () => {
    save(skills, "graphite", "book");
    save(skills, skills.scopeOfClot("My Shop"), "refund");
    save(skills, "all", "pay");
    const { skills: list } = (await call("GET /skills")) as { skills: { scope: string; clot?: string; name: string }[] };
    expect(list.map((s) => `${s.scope}:${s.clot ?? ""}:${s.name}`)).toEqual(["all::pay", "clot:Graphite:book", "clot:My Shop:refund"]);
  });

  it("delete removes a Clot's skill, or an all skill, and says so when there is none", async () => {
    save(skills, "graphite", "book");
    save(skills, "all", "pay");
    expect(await call("DELETE /clots/:clot/skills/:name", { clot: "graphite", name: "book" })).toEqual({ ok: true });
    expect(await call("DELETE /skills/all/:name", { name: "pay" })).toEqual({ ok: true });
    expect(skills.list("graphite")).toEqual([]);
    expect(skills.list("all")).toEqual([]);
    expect(await status(call("DELETE /skills/all/:name", { name: "pay" }))).toBe(404);
    expect(await status(call("DELETE /clots/:clot/skills/:name", { clot: "graphite", name: "../x" }))).toBe(404);
  });
});
