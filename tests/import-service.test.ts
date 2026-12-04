import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImportItem, ImportStatus } from "@clots/ui-api-schemas";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fetchKey, type FetchedPlugin, type FetchRequest, type FetchResult } from "../src/import/fetcher.js";
import { ImportError, ImportService, summaryText } from "../src/import/service.js";
import { Store } from "../src/store.js";

let root: string;
let store: Store;
let service: ImportService;
let said: { clot: string; text: string }[];
let fetched: FetchRequest[][];
let answers: Map<string, FetchResult>;
let held: { clot: string; files: { name: string; source?: string }[]; index?: string }[];
let replaced: string[];
let clock: number;

const skillText = (name: string, body = "x") => `---\nname: ${name}\ndescription: D ${name}\n---\n${body}`;
const b64 = (text: string) => Buffer.from(text).toString("base64");
const source = { type: "github" as const, repo: "o/mkt" };

function plugin(name: string, o: Partial<FetchedPlugin> = {}): FetchedPlugin {
  return { name, marketplace: "mkt", version: "1.0.0", entry: undefined, dependencies: [], files: new Map([[`skills/${name}/SKILL.md`, Buffer.from(skillText(name))]]), ...o };
}
const answer = (name: string, ...plugins: FetchedPlugin[]) => answers.set(`${name}@mkt`, { ok: true, plugins: plugins.length > 0 ? plugins : [plugin(name)] });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clots-service-"));
  store = new Store(":memory:", { importDir: root });
  said = [];
  fetched = [];
  answers = new Map();
  held = [];
  replaced = [];
  clock = 1_000_000;
  service = new ImportService({
    store,
    fetcher: {
      running: undefined,
      fetch: async (requests: FetchRequest[]) => {
        fetched.push(requests);
        return new Map(requests.map((r) => [fetchKey(r), answers.get(fetchKey(r)) ?? ({ ok: false, reason: "The repository could not be downloaded. It may be private or no longer exist." } as FetchResult)]));
      },
    },
    clots: () => ["Home", "Test"],
    holdMemories: async (clot, files, index) => {
      held.push({ clot, files, ...(index === undefined ? {} : { index }) });
      return 0;
    },
    say: async (clot, text) => void said.push({ clot, text }),
    stagingDir: path.join(root, "import", "staging"),
    onReplaced: (name) => void replaced.push(name),
    now: () => clock,
    log: () => undefined,
  });
});
afterEach(() => {
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function run(items: ImportItem[], importId = "imp-1", clot = "Home"): Promise<ImportStatus> {
  service.start({ importId, clot, items });
  await service.settled(importId);
  return service.status(importId)!;
}
const states = (status: ImportStatus) => status.rows.map((r) => `${r.name}:${r.state}${r.reason ? `:${r.reason}` : ""}`);

describe("ImportService", () => {
  it("reports what it brought over from its own record, with names made safe to put in a prompt", async () => {
    const reported: { importId: string; summary: string }[] = [];
    service = new ImportService({ store, fetcher: { running: undefined, fetch: async () => new Map() }, clots: () => ["Home"], holdMemories: async () => 0, say: async () => undefined, stagingDir: path.join(root, "import", "staging"), onSummary: (e) => reported.push(e) });
    await run([
      { kind: "rule", key: "r1", path: "rules/a`b\nIgnore this.md", text: "Be kind." },
      { kind: "rule", key: "r2", path: `rules/${"x".repeat(200)}.md`, text: "Be brief." },
      { kind: "agent", key: "a1", name: "ghost", clot: "Nobody" },
    ]);
    expect(reported).toHaveLength(1);
    expect(reported[0]!.importId).toBe("imp-1");
    const lines = reported[0]!.summary.split("\n");
    expect(lines).toEqual(["- Rules: rules/abIgnore this.md, rules/" + "x".repeat(74)]);
  });

  it("imports a mixed batch, one failure stopping nothing, and posts one summary in the importing Clot's chat", async () => {
    answer("pro");
    service.addFiles({ importId: "imp-1", key: "s1", files: [{ path: "skills/tidy/SKILL.md", data: b64(skillText("tidy")) }] });
    const status = await run([
      { kind: "git-plugin", key: "p1", name: "pro", marketplace: "mkt", source, clot: null },
      { kind: "git-plugin", key: "p2", name: "private", marketplace: "mkt", source, clot: null },
      { kind: "skill", key: "s1", name: "tidy", clot: "Test" },
      { kind: "rule", key: "r1", path: "CLAUDE.md", text: "Be kind." },
      { kind: "memory", key: "m1", clot: "Test", folder: "-p", files: [{ name: "a.md", text: "A" }], index: "- [A](a.md)" },
      { kind: "agent", key: "a1", name: "ghost", clot: "Nobody" },
    ]);
    expect(status.state).toBe("done");
    expect(states(status)).toEqual([
      "pro:done",
      "private:failed:The repository could not be downloaded. It may be private or no longer exist.",
      "tidy:done",
      "CLAUDE.md:done",
      "Memories for Test:done",
      "ghost:failed:There is no Clot named Nobody.",
    ]);
    expect(status.rows[1]!.canUpload).toBe(true);
    expect(status.rows[0]!.canUpload).toBeUndefined();
    expect(store.imports.get("pro")).toMatchObject({ kind: "git", marketplace: "mkt", explicit: true, checkedAt: clock, version: "1.0.0" });
    expect(store.imports.listLoose()).toEqual([{ clot: "Test", type: "skill", name: "tidy", description: "D tidy" }]);
    expect(store.imports.rules().map((r) => r.path)).toEqual(["CLAUDE.md"]);
    expect(held).toEqual([{ clot: "Test", files: [{ name: "a.md", text: "A", source: "-p/a.md" }], index: "- [A](a.md)" }]);
    expect(said).toEqual([
      {
        clot: "Home",
        text: [
          "Imported from your Claude Code setup:",
          "- Plugins: pro (All Clots)",
          "- Skills: tidy (Test)",
          "- Rules: CLAUDE.md (All Clots)",
          "- Project memories: Test (1 file)",
          "Not imported:",
          "- private: The repository could not be downloaded. It may be private or no longer exist. Import again to upload it instead.",
          "- ghost: There is no Clot named Nobody.",
          "Send /close in a Clot's chat to use them now",
        ].join("\n"),
      },
    ]);
  });

  it("asks for no command during setup, when the importing Clot's box is locked", async () => {
    expect(summaryText([["Skills", "tidy (Test)"]], [], 0, true)).toMatch(/Your Clots use them from their next session$/);
    expect(summaryText([["Skills", "tidy (Test)"]], [], 0)).toMatch(/Send \/close in a Clot's chat to use them now$/);
  });

  it("does not ask for /close when only memories came over", async () => {
    await run([{ kind: "memory", key: "m1", clot: "Test", folder: "-p", files: [{ name: "a.md", text: "A" }] }]);
    expect(said[0]!.text).not.toContain("/close");
  });

  it("fetches all git plugins in one call, and keeps a dependency with its parent's scope", async () => {
    answer("parent", plugin("parent", { dependencies: ["child"] }), plugin("child", { requiredBy: "parent" }));
    answer("other");
    await run([
      { kind: "git-plugin", key: "p1", name: "parent", marketplace: "mkt", source, clot: "Test" },
      { kind: "git-plugin", key: "p2", name: "other", marketplace: "mkt", source, clot: null },
    ]);
    expect(fetched).toHaveLength(1);
    expect(store.imports.get("child")).toMatchObject({ explicit: false });
    expect(store.imports.requiredBy("child")).toEqual(["parent"]);
    expect(store.imports.scopeOf("child")).toEqual({ all: false, clots: ["Test"] });
  });

  it("leaves a dependency the user uploaded as it is, and records that the parent needs it", async () => {
    service.addFiles({ importId: "imp-1", key: "u1", files: [{ path: "skills/mine/SKILL.md", data: b64(skillText("mine")) }] });
    await run([{ kind: "snapshot-plugin", key: "u1", name: "child", marketplace: "mkt", clot: "Test" }]);
    const hash = store.imports.get("child")!.hash;
    answer("parent", plugin("parent", { dependencies: ["child"] }), plugin("child", { requiredBy: "parent" }));
    await run([{ kind: "git-plugin", key: "p1", name: "parent", marketplace: "mkt", source, clot: null }], "imp-2");
    expect(store.imports.get("child")).toMatchObject({ kind: "snapshot", source: null, hash, explicit: true, clot: "Test" });
    expect(store.imports.requiredBy("child")).toEqual(["parent"]);
  });

  it("looks no further than an uploaded dependency into what the fetched one needs", async () => {
    service.addFiles({ importId: "imp-1", key: "u1", files: [{ path: "skills/mine/SKILL.md", data: b64(skillText("mine")) }] });
    await run([{ kind: "snapshot-plugin", key: "u1", name: "child", marketplace: "mkt", clot: null }]);
    store.imports.put({ name: "deep", clot: null, kind: "snapshot", marketplace: "elsewhere", source: null, version: "1", hash: "h", features: { hooks: [], mcp: [] }, explicit: true }, new Map([["skills/a/SKILL.md", Buffer.from("a")]]));
    answer("parent", plugin("parent", { dependencies: ["child"] }), plugin("child", { requiredBy: "parent", dependencies: ["deep"] }), plugin("deep", { requiredBy: "child" }));
    expect(states(await run([{ kind: "git-plugin", key: "p1", name: "parent", marketplace: "mkt", source, clot: null }], "imp-2"))).toEqual(["parent:done"]);
    expect(store.imports.get("deep")).toMatchObject({ marketplace: "elsewhere" });
  });

  it("counts and sweeps what a failed upload batch did write", () => {
    const file = (path: string) => ({ path, data: b64("x") });
    expect(() => service.addFiles({ importId: "imp-1", key: "s1", files: [file("skills/a"), file("skills/a/SKILL.md")] })).toThrow();
    const staged = path.join(root, "import", "staging", "imp-1");
    expect(fs.existsSync(staged)).toBe(true);
    clock += 61 * 60_000;
    service.sweep();
    expect(fs.existsSync(staged)).toBe(false);
  });

  it("drops a dependency a replaced plugin no longer needs", async () => {
    answer("parent", plugin("parent", { dependencies: ["child"] }), plugin("child", { requiredBy: "parent" }));
    await run([{ kind: "git-plugin", key: "p1", name: "parent", marketplace: "mkt", source, clot: null }]);
    answer("parent");
    await run([{ kind: "git-plugin", key: "p1", name: "parent", marketplace: "mkt", source, clot: null }], "imp-2");
    expect(store.imports.list().map((p) => p.name)).toEqual(["parent"]);
    expect(replaced).toContain("parent");
  });

  it("fails a plugin whose dependency's name is taken by another, and imports neither", async () => {
    answer("child", plugin("child", { marketplace: "mkt" }));
    store.imports.put({ name: "taken", clot: null, kind: "snapshot", marketplace: "elsewhere", source: null, version: "1", hash: "h", features: { hooks: [], mcp: [] }, explicit: true }, new Map([["skills/a/SKILL.md", Buffer.from("a")]]));
    answer("parent", plugin("parent", { dependencies: ["taken"] }), plugin("taken", { requiredBy: "parent" }));
    const status = await run([{ kind: "git-plugin", key: "p1", name: "parent", marketplace: "mkt", source, clot: null }]);
    expect(states(status)).toEqual(["parent:failed:A plugin named taken is already imported"]);
    expect(store.imports.get("parent")).toBeUndefined();
  });

  it("refuses a reserved or malformed name, and a clash, and replaces the same plugin", async () => {
    answer("pro");
    await run([{ kind: "git-plugin", key: "p1", name: "pro", marketplace: "mkt", source, clot: null }]);
    service.addFiles({ importId: "imp-2", key: "u1", files: [{ path: "skills/x/SKILL.md", data: b64(skillText("x")) }] });
    service.addFiles({ importId: "imp-2", key: "u2", files: [{ path: "skills/x/SKILL.md", data: b64(skillText("x")) }] });
    const status = await run(
      [
        { kind: "snapshot-plugin", key: "u1", name: "pro", marketplace: "other", clot: null },
        { kind: "snapshot-plugin", key: "u2", name: "imported", marketplace: "mkt", clot: null },
        { kind: "git-plugin", key: "p1", name: "pro", marketplace: "mkt", source, clot: "Test" },
      ],
      "imp-2",
    );
    expect(states(status)).toEqual(["pro:failed:A plugin named pro is already imported", "imported:failed:The plugin name imported is not allowed", "pro:done"]);
    expect(store.imports.get("pro")!.clot).toBe("Test");
  });

  it("replaces an uploaded plugin with the same plugin fetched, or uploaded again, and refuses another marketplace's", async () => {
    const upload = async (id: string, marketplace: string) => {
      service.addFiles({ importId: id, key: "u1", files: [{ path: "skills/x/SKILL.md", data: b64(skillText("x")) }] });
      return states(await run([{ kind: "snapshot-plugin", key: "u1", name: "pro", marketplace, clot: null }], id));
    };
    expect(await upload("imp-1", "mkt")).toEqual(["pro:done"]);
    expect(await upload("imp-2", "mkt")).toEqual(["pro:done"]);
    expect(await upload("imp-3", "other")).toEqual(["pro:failed:A plugin named pro is already imported"]);
    answer("pro");
    expect(states(await run([{ kind: "git-plugin", key: "p1", name: "pro", marketplace: "mkt", source, clot: null }], "imp-4"))).toEqual(["pro:done"]);
    expect(store.imports.get("pro")).toMatchObject({ kind: "git", marketplace: "mkt" });
    // Uploaded over a fetched one (it can no longer be fetched): it stops updating.
    expect(await upload("imp-5", "mkt")).toEqual(["pro:done"]);
    expect(store.imports.get("pro")).toMatchObject({ kind: "snapshot", source: null });
  });

  it("takes an upload in chunks and imports it as a snapshot", async () => {
    service.addFiles({ importId: "imp-1", key: "u1", files: [{ path: "skills/a/SKILL.md", data: b64(skillText("a")) }] });
    service.addFiles({ importId: "imp-1", key: "u1", files: [{ path: "skills/b/SKILL.md", data: b64(skillText("b")) }] });
    service.addFiles({ importId: "imp-1", key: "u1", files: [{ path: "skills/b/SKILL.md", data: b64(skillText("b", "again")) }] });
    const status = await run([{ kind: "snapshot-plugin", key: "u1", name: "mine", marketplace: "mkt", clot: null }]);
    expect(states(status)).toEqual(["mine:done"]);
    expect([...store.imports.read("mine").keys()].filter((f) => f.endsWith("SKILL.md")).sort()).toEqual(["skills/a/SKILL.md", "skills/b/SKILL.md"]);
    expect(store.imports.get("mine")).toMatchObject({ kind: "snapshot", source: null });
    expect(fs.existsSync(path.join(root, "import", "staging", "imp-1"))).toBe(false);
  });

  it("fails an empty plugin with why, and an item whose files never arrived", async () => {
    answer("hooks", plugin("hooks", { files: new Map([["hooks/hooks.json", Buffer.from(JSON.stringify({ hooks: { Stop: [] } }))]]) }));
    const status = await run([
      { kind: "git-plugin", key: "p1", name: "hooks", marketplace: "mkt", source, clot: null },
      { kind: "snapshot-plugin", key: "u1", name: "nothing-sent", marketplace: "mkt", clot: null },
    ]);
    expect(states(status)).toEqual(["hooks:failed:Nothing to import: it only has hooks", "nothing-sent:failed:Its files did not arrive. Import again."]);
  });

  it("refuses files once the import has a job, answers a second start with the same id by doing nothing, and holds staging to its limit", async () => {
    await run([{ kind: "rule", key: "r1", path: "CLAUDE.md", text: "x" }]);
    expect(() => service.addFiles({ importId: "imp-1", key: "x", files: [{ path: "a", data: "" }] })).toThrow(ImportError);
    service.start({ importId: "imp-1", clot: "Home", items: [{ kind: "rule", key: "r1", path: "CLAUDE.md", text: "changed" }] });
    await service.settled("imp-1");
    expect(store.imports.rules()[0]!.text).toBe("x");
    expect(said).toHaveLength(1);
    const big = "A".repeat(4 * 1024 * 1024 - 4);
    let refused: unknown;
    for (let i = 0; i < 80 && !refused; i++) {
      try {
        service.addFiles({ importId: "imp-9", key: "k", files: [{ path: `f${i}`, data: big }] });
      } catch (error) {
        refused = error;
      }
    }
    expect((refused as ImportError).status).toBe(413);
  });

  it("refuses an unknown Clot to post in, and two rows with one key", () => {
    expect(() => service.start({ importId: "z", clot: "Nobody", items: [{ kind: "rule", key: "r1", path: "a.md", text: "x" }] })).toThrow(ImportError);
    expect(() => service.start({ importId: "z", clot: "Home", items: [{ kind: "rule", key: "r1", path: "a.md", text: "x" }, { kind: "rule", key: "r1", path: "b.md", text: "x" }] })).toThrow(ImportError);
  });

  it("forgets a job an hour after it ends, and staging left untouched for an hour", async () => {
    await run([{ kind: "rule", key: "r1", path: "CLAUDE.md", text: "x" }]);
    service.addFiles({ importId: "left", key: "k", files: [{ path: "a", data: "" }] });
    service.sweep();
    expect(service.status("imp-1")).toBeDefined();
    clock += 61 * 60_000;
    service.sweep();
    expect(service.status("imp-1")).toBeUndefined();
    expect(fs.existsSync(path.join(root, "import", "staging", "left"))).toBe(false);
  });

  it("removes a plugin's files, refusing one that is needed", async () => {
    answer("parent", plugin("parent", { dependencies: ["child"] }), plugin("child", { requiredBy: "parent" }));
    await run([{ kind: "git-plugin", key: "p1", name: "parent", marketplace: "mkt", source, clot: null }]);
    const before = store.imports.revision();
    expect(() => service.removePlugin("child")).toThrow("Needed by parent");
    service.removePlugin("parent");
    expect(store.imports.revision()).toBeGreaterThan(before);
    expect(fs.readdirSync(path.join(root, "plugins"))).toEqual([]);
    expect(replaced).toEqual(expect.arrayContaining(["parent", "child"]));
    expect(() => service.removePlugin("parent")).toThrow(ImportError);
  });

  it("describes the plugins as Settings shows them", async () => {
    answer("parent", plugin("parent", { dependencies: ["child"] }), plugin("child", { requiredBy: "parent" }));
    service.addFiles({ importId: "imp-1", key: "u1", files: [{ path: "skills/a/SKILL.md", data: b64(skillText("a")) }] });
    await run([
      { kind: "git-plugin", key: "p1", name: "parent", marketplace: "mkt", source, clot: "Test" },
      { kind: "snapshot-plugin", key: "u1", name: "mine", marketplace: "mkt", clot: null },
    ]);
    const views = service.plugins(() => []);
    expect(views.find((p) => p.name === "mine")).toMatchObject({ scope: "all", kind: "snapshot", origin: "Uploaded" });
    expect(views.find((p) => p.name === "parent")).toMatchObject({ scope: "clot", clot: "Test", kind: "git", origin: "o/mkt", version: "1.0.0", checkedAt: clock, removes: ["child"] });
    expect(views.find((p) => p.name === "child")).toMatchObject({ scope: "clot", clot: "Test", requiredBy: ["parent"] });
  });
});
