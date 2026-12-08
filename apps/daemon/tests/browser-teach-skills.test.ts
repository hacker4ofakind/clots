import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_SKILL_BYTES, SkillStore, hashOf, type SkillFolders, TaughtSkills, slugSkillName, validateSkill } from "../src/browser/teach/skills.js";

const md = (name: string, description = "Does a thing.") => `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\nSteps.\n`;
const files = (o: Record<string, string>) => new Map(Object.entries(o).map(([k, v]) => [k, Buffer.from(v)]));

describe("skill names and folders", () => {
  it("slugs a name to the allowed alphabet and length", () => {
    expect(slugSkillName("Book a Table!")).toBe("book-a-table");
    expect(slugSkillName("  --Ünï/../x--")).toBe("u-ni-x");
    expect(slugSkillName("a".repeat(80))).toHaveLength(48);
    expect(slugSkillName("!!!")).toBe("");
  });

  it("accepts a folder with SKILL.md and .md files", () => {
    const r = validateSkill(files({ "SKILL.md": md("Book a table", "Books a table at a restaurant."), "extra/notes.md": "# x" }));
    expect(r).toEqual({ ok: true, name: "book-a-table", description: "Books a table at a restaurant.", skillMd: md("Book a table", "Books a table at a restaurant.") });
  });

  it("refuses a folder with no SKILL.md, naming the reason", () => {
    const r = validateSkill(files({ "notes.md": "x" }));
    expect(r).toMatchObject({ ok: false });
    expect((r as { reason: string }).reason).toMatch(/SKILL\.md/);
  });

  it("refuses a SKILL.md with no name or description in its front matter", () => {
    expect(validateSkill(files({ "SKILL.md": "# just text" }))).toMatchObject({ ok: false });
    expect(validateSkill(files({ "SKILL.md": "---\nname: x\n---\nbody" }))).toMatchObject({ ok: false });
  });

  it("refuses a folder over 200 KB, other kinds of file, and paths that climb out", () => {
    const big = validateSkill(files({ "SKILL.md": md("x"), "big.md": "a".repeat(MAX_SKILL_BYTES) }));
    expect((big as { reason: string }).reason).toMatch(/200 KB/);
    expect(validateSkill(files({ "SKILL.md": md("x"), "run.sh": "rm -rf" }))).toMatchObject({ ok: false });
    expect(validateSkill(files({ "SKILL.md": md("x"), "../escape.md": "x" }))).toMatchObject({ ok: false });
    expect(validateSkill(files({ "SKILL.md": md("x"), "/abs.md": "x" }))).toMatchObject({ ok: false });
  });

  it("refuses a name that slugs to nothing", () => {
    expect(validateSkill(files({ "SKILL.md": md("!!!") }))).toMatchObject({ ok: false });
  });
});

describe("the skill store", () => {
  let root: string;
  let store: SkillStore;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-"));
    store = new SkillStore(root);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("keeps a skill under its Clot's folder or all/, and lists them", () => {
    store.save("my-shop", "book", files({ "SKILL.md": md("book") }));
    store.save("all", "pay", files({ "SKILL.md": md("pay") }));
    expect(fs.existsSync(path.join(root, "my-shop", "book", "SKILL.md"))).toBe(true);
    expect(store.list("my-shop").map((s) => s.name)).toEqual(["book"]);
    expect(store.list("all").map((s) => s.name)).toEqual(["pay"]);
    expect(store.list("other")).toEqual([]);
  });

  it("never builds a path outside its root, whatever the name or scope", () => {
    expect(() => store.save("my-shop", "../x", files({ "SKILL.md": md("x") }))).toThrow(/name/);
    expect(() => store.save("../evil", "x", files({ "SKILL.md": md("x") }))).toThrow(/scope/);
    expect(() => store.remove("my-shop", "..")).toThrow();
    expect(() => store.read("my-shop", "a/b")).toThrow();
  });

  it("a Clot named all does not share the folder of every Clot", () => {
    store.save(store.scopeOfClot("all"), "x", files({ "SKILL.md": md("x") }));
    expect(store.list("all")).toEqual([]);
    expect(store.list(store.scopeOfClot("all")).map((s) => s.name)).toEqual(["x"]);
  });

  it("moves a Clot's skill to all/, and refuses when all/ already has that name", () => {
    store.save("my-shop", "book", files({ "SKILL.md": md("book") }));
    expect(store.moveToAll("my-shop", "book")).toEqual({ ok: true });
    expect(store.list("my-shop")).toEqual([]);
    expect(store.list("all").map((s) => s.name)).toEqual(["book"]);
    store.save("my-shop", "book", files({ "SKILL.md": md("book") }));
    expect(store.moveToAll("my-shop", "book")).toMatchObject({ ok: false });
    expect(store.list("my-shop").map((s) => s.name)).toEqual(["book"]);
  });

  it("refuses an own skill name that would collide with an all skill's folder", () => {
    expect(() => store.save("my-shop", "all-pay", files({ "SKILL.md": md("all-pay") }))).toThrow(/all-/);
  });

  it("deletes a skill and reads back what was saved", () => {
    store.save("my-shop", "book", files({ "SKILL.md": md("book"), "sub/more.md": "m" }));
    expect([...store.read("my-shop", "book").keys()].sort()).toEqual(["SKILL.md", "sub/more.md"]);
    expect(store.remove("my-shop", "book")).toBe(true);
    expect(store.remove("my-shop", "book")).toBe(false);
  });
});

/** An in-memory stand-in for a container's ~/.claude/skills. */
class FakeFolders implements SkillFolders {
  folders = new Map<string, Map<string, Buffer>>();
  async hashes() {
    return new Map([...this.folders].filter(([k]) => k.startsWith("taught-")).map(([k, v]) => [k, hashOf(v)]));
  }
  async write(_clot: string, folder: string, f: Map<string, Buffer>) {
    this.folders.set(folder, new Map(f));
  }
  async remove(_clot: string, folder: string) {
    this.folders.delete(folder);
  }
}

describe("copying taught skills into the containers before a turn", () => {
  let root: string;
  let store: SkillStore;
  const containers = new Map<string, FakeFolders>();
  let taught: TaughtSkills;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-"));
    store = new SkillStore(root);
    containers.clear();
    taught = new TaughtSkills({ store, scopeOf: (clot) => store.scopeOfClot(clot.toLowerCase()), folders: (clot) => containers.get(clot) ?? (containers.set(clot, new FakeFolders()), containers.get(clot)!) });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("this Clot's skill reaches only that Clot's container, an all skill every container", async () => {
    store.save("alpha", "book", files({ "SKILL.md": md("book") }));
    store.save("all", "pay", files({ "SKILL.md": md("pay") }));
    await taught.beforeTurn("Alpha");
    await taught.beforeTurn("Beta");
    expect([...containers.get("Alpha")!.folders.keys()].sort()).toEqual(["taught-all-pay", "taught-book"]);
    expect([...containers.get("Beta")!.folders.keys()]).toEqual(["taught-all-pay"]);
  });

  it("a skill deleted from the store goes at the next turn's copy-in, and folders that are not taught are left alone", async () => {
    store.save("alpha", "book", files({ "SKILL.md": md("book") }));
    await taught.beforeTurn("Alpha");
    const c = containers.get("Alpha")!;
    c.folders.set("my-own-skill", new Map());
    store.remove("alpha", "book");
    await taught.beforeTurn("Alpha");
    expect([...c.folders.keys()]).toEqual(["my-own-skill"]);
  });

  it("the daemon's copy wins over one the Clot changed", async () => {
    store.save("alpha", "book", files({ "SKILL.md": md("book") }));
    await taught.beforeTurn("Alpha");
    const c = containers.get("Alpha")!;
    c.folders.get("taught-book")!.set("SKILL.md", Buffer.from("tampered"));
    await taught.beforeTurn("Alpha");
    expect(c.folders.get("taught-book")!.get("SKILL.md")!.toString()).toBe(md("book"));
  });

  it("a copy-in that fails is logged and never throws", async () => {
    const failing = new TaughtSkills({ store, scopeOf: () => "alpha", folders: () => ({ hashes: async () => { throw new Error("docker down"); }, write: async () => undefined, remove: async () => undefined }), log: () => undefined });
    await expect(failing.beforeTurn("Alpha")).resolves.toBeUndefined();
  });
});
