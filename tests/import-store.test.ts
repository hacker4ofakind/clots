import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildPlugin } from "../src/import/plugin-copy.js";
import type { ImportStore } from "../src/import/store.js";
import { Store } from "../src/store.js";

let root: string;
let store: Store;
let imports: ImportStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clots-import-"));
  store = new Store(":memory:", { importDir: root });
  imports = store.imports;
});
afterEach(() => {
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const skill = (name: string, text = "hi") => Buffer.from(`---\nname: ${name}\ndescription: Skill ${name}\n---\n${text}\n`);
const copy = (name: string, text = "hi") => buildPlugin({ name, files: new Map([[`skills/${name}/SKILL.md`, skill(name, text)]]) });

function add(name: string, o: { clot?: string | null; marketplace?: string | null; kind?: "git" | "snapshot"; explicit?: boolean; text?: string } = {}) {
  const built = copy(name, o.text);
  imports.put(
    {
      name,
      clot: o.clot ?? null,
      kind: o.kind ?? "git",
      marketplace: o.marketplace === undefined ? "mkt" : o.marketplace,
      source: { type: "github", repo: "o/r" },
      version: built.version,
      hash: built.hash,
      features: built.features,
      explicit: o.explicit ?? true,
    },
    built.files,
  );
}

const wanted = (clot: string) => imports.wantedFor(clot).map((p) => p.name);

describe("ImportStore", () => {
  it("keeps a copy under data/plugins and wants a global plugin in every Clot, a scoped one only in its own", () => {
    add("global");
    add("mine", { clot: "Test" });
    expect(fs.existsSync(path.join(root, "plugins", "global", "skills", "global", "SKILL.md"))).toBe(true);
    expect(wanted("Home")).toEqual(["global"]);
    expect(wanted("test")).toEqual(["global", "mine"]);
    expect(imports.wantedFor("Home")[0]).toMatchObject({ dir: path.join(root, "plugins", "global"), hash: copy("global").hash });
  });

  it("replaces the same plugin, leaving one folder, and refuses another of its name", () => {
    add("a", { text: "one" });
    const before = imports.revision();
    add("a", { text: "two" });
    expect(imports.revision()).toBeGreaterThan(before);
    expect(imports.list()).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, "plugins", "a", "skills", "a", "SKILL.md"), "utf8")).toContain("two");
    expect(fs.readdirSync(path.join(root, "plugins"))).toEqual(["a"]);
    expect(() => add("a", { marketplace: "other" })).toThrow("A plugin named a is already imported");
    expect(() => add("A")).toThrow("A plugin named A is already imported");
    // The same plugin uploaded, or fetched again, is not another one: the marketplace and the name say which it is.
    add("a", { kind: "snapshot" });
    add("a");
    expect(() => add("a", { kind: "snapshot", marketplace: null })).toThrow("already imported");
    for (const name of ["imported", "clots", "Imported-x", "a/b", "..", ""]) expect(() => add(name), name).toThrow();
  });

  it("removes a dependency nothing else needs, and keeps a shared or an explicitly imported one", () => {
    add("parent");
    add("other");
    add("only", { explicit: false });
    add("shared", { explicit: false });
    add("mine", { explicit: true });
    imports.setDependencies("parent", ["only", "shared", "mine"]);
    imports.setDependencies("other", ["shared"]);
    expect(imports.requiredBy("shared")).toEqual(["other", "parent"]);
    expect(imports.removalsOf("parent")).toEqual(["only"]);
    expect(imports.remove("parent").sort()).toEqual(["only", "parent"]);
    expect(imports.list().map((p) => p.name)).toEqual(["mine", "other", "shared"]);
    expect(fs.existsSync(path.join(root, "plugins", "only"))).toBe(false);
    expect(imports.remove("other").sort()).toEqual(["other", "shared"]);
  });

  it("gives a dependency its own scope joined with its dependants'", () => {
    add("parent", { clot: "Test" });
    add("dep", { explicit: false });
    imports.setDependencies("parent", ["dep"]);
    expect(wanted("Home")).toEqual([]);
    expect(wanted("Test")).toEqual(["dep", "parent"]);
    add("second", { clot: "Home" });
    imports.setDependencies("second", ["dep"]);
    expect(wanted("Home")).toEqual(["dep", "second"]);
    expect(imports.scopeOf("dep")).toEqual({ all: false, clots: ["Home", "Test"] });
    // Imported by the user as well: its own scope counts too.
    add("dep", { clot: null });
    expect(imports.scopeOf("dep")).toEqual({ all: true, clots: [] });
  });

  it("holds loose skills, agents and commands in the daemon-made plugin of their scope", () => {
    imports.putLoose(null, "skill", "tidy", new Map([["skills/tidy/SKILL.md", skill("tidy")], ["skills/tidy/ref.md", Buffer.from("r")]]));
    imports.putLoose("My Shop", "agent", "reviewer", new Map([["agents/reviewer.md", Buffer.from("---\ndescription: Reviews\n---\nx")]]));
    imports.putLoose("My Shop", "command", "git/commit", new Map([["commands/git/commit.md", Buffer.from("Commit")]]));
    expect(imports.listLoose()).toEqual([
      { clot: "My Shop", type: "agent", name: "reviewer", description: "Reviews" },
      { clot: "My Shop", type: "command", name: "git/commit", description: "" },
      { clot: null, type: "skill", name: "tidy", description: "Skill tidy" },
    ]);
    expect(wanted("Home")).toEqual(["imported"]);
    expect(wanted("My Shop")).toEqual(["imported", "imported-my-shop"]);
    expect(fs.existsSync(path.join(root, "plugins", "imported-my-shop", "commands", "git", "commit.md"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(root, "plugins", "imported", ".claude-plugin", "plugin.json"), "utf8")).name).toBe("imported");
  });

  it("moves a loose item imported again under another scope, and drops a plugin with nothing left", () => {
    imports.putLoose(null, "skill", "tidy", new Map([["skills/tidy/SKILL.md", skill("tidy")]]));
    imports.putLoose("Test", "skill", "tidy", new Map([["skills/tidy/SKILL.md", skill("tidy", "new")]]));
    expect(imports.listLoose()).toEqual([{ clot: "Test", type: "skill", name: "tidy", description: "Skill tidy" }]);
    expect(wanted("Home")).toEqual([]);
    expect(fs.existsSync(path.join(root, "plugins", "imported"))).toBe(false);
    expect(imports.removeLoose(null, "skill", "tidy")).toBe(false);
    expect(imports.removeLoose("Test", "skill", "tidy")).toBe(true);
    expect(wanted("Test")).toEqual([]);
    expect(fs.existsSync(path.join(root, "plugins", "imported-test"))).toBe(false);
  });

  it("refuses a loose item whose frontmatter cannot be made safe, keeping what was there", () => {
    imports.putLoose(null, "agent", "a", new Map([["agents/a.md", Buffer.from("fine")]]));
    expect(() => imports.putLoose(null, "agent", "b", new Map([["agents/b.md", Buffer.from("---\nd: a: b\nhooks:\n---\nx")]]))).toThrow(/frontmatter/);
    expect(imports.listLoose().map((i) => i.name)).toEqual(["a"]);
    expect(() => imports.putLoose(null, "skill", "../x", new Map([["skills/../x/SKILL.md", skill("x")]]))).toThrow();
  });

  it("keeps a held update beside the installed copy until it is applied", () => {
    add("a", { text: "one" });
    const next = copy("a", "two");
    imports.hold("a", { version: "2", hash: next.hash, features: { hooks: ["Stop"], mcp: [] }, asked: false }, next.files);
    expect(imports.get("a")!.held).toMatchObject({ version: "2", hash: next.hash, baseHash: copy("a", "one").hash, asked: false });
    expect(imports.wantedFor("Home")[0]!.hash).toBe(copy("a", "one").hash);
    expect(imports.applyHeld("a")).toBe(true);
    expect(imports.get("a")).toMatchObject({ version: "2", hash: next.hash, features: { hooks: ["Stop"], mcp: [] }, held: null });
    expect(imports.wantedFor("Home")[0]!.hash).toBe(next.hash);
    expect(fs.existsSync(path.join(root, "plugins-held", "a"))).toBe(false);
    expect(imports.applyHeld("a")).toBe(false);
  });

  it("clears a held update on a re-import and a removal", () => {
    add("a");
    const next = copy("a", "two");
    imports.hold("a", { version: "2", hash: next.hash, features: next.features, asked: true }, next.files);
    add("a", { text: "three" });
    expect(imports.get("a")!.held).toBeNull();
    expect(fs.existsSync(path.join(root, "plugins-held", "a"))).toBe(false);
  });

  it("removes what a stopped daemon left half written", () => {
    fs.mkdirSync(path.join(root, "plugins", ".x.tmp-12ab"), { recursive: true });
    new Store(":memory:", { importDir: root }).close();
    expect(fs.existsSync(path.join(root, "plugins", ".x.tmp-12ab"))).toBe(false);
  });

  it("keeps rules by path, up to 40 KB in all", () => {
    expect(imports.putRule("CLAUDE.md", "x".repeat(30 * 1024))).toBe(true);
    expect(imports.putRule("rules/a.md", "x".repeat(11 * 1024))).toBe(false);
    expect(imports.putRule("CLAUDE.md", "short")).toBe(true);
    expect(imports.putRule("rules/a.md", "x".repeat(11 * 1024))).toBe(true);
    expect(imports.rules().map((r) => r.path)).toEqual(["CLAUDE.md", "rules/a.md"]);
    expect(imports.removeRule("rules/a.md")).toBe(true);
    expect(imports.removeRule("rules/a.md")).toBe(false);
  });
});

describe("a replacement a stopped daemon left half done", () => {
  it("puts the previous copy back at the next start, and keeps a finished one", () => {
    add("a");
    add("b");
    const dir = imports.dirOf("a");
    const aside = (name: string) => path.join(root, "plugins", `.${name}.old-0a1b2c3d`);
    fs.renameSync(dir, aside("a"));
    fs.cpSync(imports.dirOf("b"), aside("b"), { recursive: true });
    // A plugin whose name looks like one of these folders is still a plugin.
    add("notes.old-deadbeef");
    store.close();
    store = new Store(":memory:", { importDir: root });
    expect(fs.existsSync(path.join(dir, "skills", "a", "SKILL.md"))).toBe(true);
    expect(fs.readdirSync(path.join(root, "plugins")).sort()).toEqual(["a", "b", "notes.old-deadbeef"]);
  });
});
