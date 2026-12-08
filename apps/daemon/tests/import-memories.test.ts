import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FolderChange, FolderState, MemoryFolders } from "../src/agent/memory-folder.js";
import { GlobalMemory } from "../src/global-memory.js";
import { HeldMemories, mergeMemories, type ProjectMemoryFolders } from "../src/import/memories.js";
import { isGlobalFile } from "../src/memory-index.js";
import { Store } from "../src/store.js";

const DEPLOY = "global-clot-deploy-days.md";
const deploy = "---\nname: Deploy days\ndescription: when the user deploys\n---\n\nFridays only.\n";

/** One memory folder per Clot, read by the global memory (its own files) and by the importer (all of them). */
class Folders implements MemoryFolders, ProjectMemoryFolders {
  folders = new Map<string, { files: Map<string, string>; index: string | null }>();
  failWrite = false;
  writes = 0;
  dirs: string[] = [];

  private get(clot: string) {
    const folder = this.folders.get(clot) ?? { files: new Map<string, string>(), index: null };
    this.folders.set(clot, folder);
    return folder;
  }

  async read(clot: string): Promise<FolderState | undefined> {
    const folder = this.folders.get(clot);
    return folder && { files: new Map([...folder.files].filter(([f]) => isGlobalFile(f))), index: folder.index };
  }

  async write(clot: string, change: FolderChange): Promise<void> {
    const folder = this.get(clot);
    for (const [file, text] of Object.entries(change.put)) folder.files.set(file, text);
    for (const file of change.remove) folder.files.delete(file);
    if (change.index !== undefined) folder.index = change.index;
  }

  async readAll(clot: string, dir: string) {
    this.dirs.push(dir);
    const folder = this.folders.get(clot);
    return folder && { files: new Map(folder.files), index: folder.index ?? "" };
  }

  async writeAll(clot: string, dir: string, change: { put: Record<string, string>; index: string }): Promise<void> {
    this.dirs.push(dir);
    if (this.failWrite) throw new Error("docker is not running");
    this.writes++;
    const folder = this.get(clot);
    for (const [file, text] of Object.entries(change.put)) {
      if (!/^[A-Za-z0-9._-]+\.md$/.test(file)) throw new Error(`unsafe name ${file}`);
      folder.files.set(file, text);
    }
    folder.index = change.index;
  }
}

let root: string;
let store: Store;
let folders: Folders;
let busy: boolean;
let held: HeldMemories;
let repo: boolean;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clots-mem-"));
  store = new Store(":memory:", { importDir: root });
  folders = new Folders();
  busy = false;
  repo = true;
  held = new HeldMemories({ store, dir: path.join(root, "import", "memory"), folders, cwdOf: () => (repo ? "/workspace/repo" : "/workspace"), isBusy: () => busy, log: () => undefined });
});
afterEach(() => {
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const heldFiles = (clot = "test") => (fs.existsSync(path.join(root, "import", "memory", clot)) ? fs.readdirSync(path.join(root, "import", "memory", clot)) : []);
const file = (name: string, text: string, folder = "-p") => ({ name, text, source: `${folder}/${name}` });
const clotFiles = (clot = "Test") => [...(folders.folders.get(clot)?.files.keys() ?? [])].sort();
const index = (clot = "Test") => folders.folders.get(clot)?.index ?? "";

describe("mergeMemories", () => {
  it("renames what differs, keeps the Clot's own lines, appends the new ones and follows renames in links", () => {
    const merged = mergeMemories(
      { files: new Map([["notes.md", "mine"], ["same.md", "s"]]), index: "- [Own](notes.md)\n- [Same](same.md)\n" },
      {
        files: [{ name: "notes.md", text: "theirs" }, { name: "same.md", text: "s" }, { name: "my day.md", text: "d" }, { name: "global-clot-x.md", text: "g" }],
        index: "# Memory\n- [Notes](notes.md) — n\n- [Same](same.md)\n- [Day](my%20day.md)\n- [X](global-clot-x.md)\n",
      },
    );
    expect(merged.put).toEqual({ "notes-imported.md": "theirs", "my-day.md": "d", "imported-global-clot-x.md": "g" });
    expect(merged.index).toBe("- [Own](notes.md)\n- [Same](same.md)\n# Memory\n- [Notes](notes-imported.md) — n\n- [Day](my-day.md)\n- [X](imported-global-clot-x.md)\n");
  });

  it("skips a text an -imported sibling already holds, and numbers the next one", () => {
    const existing = { files: new Map([["a.md", "one"], ["a-imported.md", "two"]]), index: "" };
    expect(mergeMemories(existing, { files: [{ name: "a.md", text: "two" }] }).put).toEqual({});
    expect(mergeMemories(existing, { files: [{ name: "a.md", text: "three" }] }).put).toEqual({ "a-imported-2.md": "three" });
  });

  it("never writes the index file as a memory, and gives two names that meet different files", () => {
    const merged = mergeMemories({ files: new Map(), index: "" }, { files: [{ name: "MEMORY.md", text: "x" }, { name: "a b.md", text: "1" }, { name: "a-b.md", text: "2" }] });
    expect(merged.put).toEqual({ "a-b.md": "1", "a-b-imported.md": "2" });
  });
});

describe("HeldMemories", () => {
  it("writes into the memory folder of the Clot's working directory, and removes the held copy", async () => {
    held.hold("Test", [file("a.md", "A")], "- [A](a.md)");
    expect(heldFiles()).toHaveLength(1);
    await held.apply("Test");
    expect(clotFiles()).toEqual(["a.md"]);
    expect(folders.dirs).toContain("/home/clot/.claude/projects/-workspace-repo/memory");
    expect(heldFiles()).toEqual([]);
    repo = false;
    held.hold("Test", [file("b.md", "B")]);
    await held.apply("Test");
    expect(folders.dirs).toContain("/home/clot/.claude/projects/-workspace/memory");
  });

  it("keeps approved global memories in every Clot when it makes a memory folder (the trap)", async () => {
    const memory = new GlobalMemory({ store, folders, clots: ["Home", "Test"], say: async () => undefined, isBusy: () => false, asks: { open: async () => "", withdraw: async () => true } });
    store.applyMemoryChange(DEPLOY, deploy, "Home");
    folders.folders.set("Home", { files: new Map([[DEPLOY, deploy]]), index: null });
    held.hold("Test", [file("a.md", "A")], "- [A](a.md)");
    await held.apply("Test");
    await memory.afterTurn("Test");
    await memory.afterTurn("Home");
    expect(store.approvedMemories().get(DEPLOY)).toBe(deploy);
    expect(folders.folders.get("Test")!.files.get(DEPLOY)).toBe(deploy);
    expect(folders.folders.get("Home")!.files.get(DEPLOY)).toBe(deploy);
    expect(index()).toContain("- [A](a.md)");
    expect(index()).toContain(DEPLOY);
  });

  it("keeps the held copy for a busy Clot and after a failed write", async () => {
    held.hold("Test", [file("a.md", "A")]);
    busy = true;
    await held.apply("Test");
    expect(folders.writes).toBe(0);
    expect(heldFiles()).toHaveLength(1);
    busy = false;
    folders.failWrite = true;
    await expect(held.apply("Test")).resolves.toBe(0);
    expect(heldFiles()).toHaveLength(1);
    folders.failWrite = false;
    await held.apply("Test");
    expect(clotFiles()).toEqual(["a.md"]);
    expect(heldFiles()).toEqual([]);
  });

  it("writes nothing new when the same memories are imported again, though the Clot changed its copy", async () => {
    folders.folders.set("Test", { files: new Map([["a.md", "own"]]), index: "- [Own](a.md)\n" });
    const incoming = [file("a.md", "A"), file("b.md", "B")];
    const theirs = "# Notes\n- [A](a.md)\n- [B](b.md)\n";
    held.hold("Test", incoming, theirs);
    await held.apply("Test");
    expect(clotFiles()).toEqual(["a-imported.md", "a.md", "b.md"]);
    folders.folders.get("Test")!.files.set("b.md", "B changed by the Clot");
    folders.folders.get("Test")!.files.set("a-imported.md", "changed too");
    folders.folders.get("Test")!.index = "- [Own](a.md)\n";
    const writes = folders.writes;
    held.hold("Test", incoming, theirs);
    await held.apply("Test");
    expect(folders.writes).toBe(writes);
    expect(clotFiles()).toEqual(["a-imported.md", "a.md", "b.md"]);
    expect(index()).toBe("- [Own](a.md)\n");
    expect(heldFiles()).toEqual([]);
  });

  it("imports a source file again when its text changed on the user's computer", async () => {
    held.hold("Test", [file("a.md", "one")]);
    await held.apply("Test");
    held.hold("Test", [file("a.md", "two")]);
    await held.apply("Test");
    expect(clotFiles()).toEqual(["a-imported.md", "a.md"]);
  });

  it("links a revised memory's new file, though the source's index did not change", async () => {
    const theirs = "- [A](a.md) the a\n- [B](b.md)\n";
    held.hold("Test", [file("a.md", "one"), file("b.md", "B")], theirs);
    await held.apply("Test");
    held.hold("Test", [file("a.md", "two"), file("b.md", "B")], theirs);
    await held.apply("Test");
    expect(index()).toBe("- [A](a.md) the a\n- [B](b.md)\n- [A](a-imported.md) the a\n");
  });

  it("links a revised memory that shares its index line with an unchanged one", async () => {
    const theirs = "- [A](a.md), see [B](b.md)\n";
    held.hold("Test", [file("a.md", "one"), file("b.md", "B")], theirs);
    await held.apply("Test");
    held.hold("Test", [file("a.md", "two"), file("b.md", "B")], theirs);
    await held.apply("Test");
    expect(index()).toBe("- [A](a.md), see [B](b.md)\n- [A](a-imported.md), see [B](b.md)\n");
  });

  it("says how many imported memories are beyond what Claude Code reads of MEMORY.md", async () => {
    folders.folders.set("Test", { files: new Map(), index: Array.from({ length: 198 }, (_, i) => `line ${i}`).join("\n") });
    held.hold("Test", [file("a.md", "A"), file("b.md", "B"), file("c.md", "C")], "- [A](a.md)\n- [B](b.md)\n- [C](c.md)");
    expect(await held.apply("Test")).toBe(1);
    expect(index().split("\n").filter(Boolean)).toHaveLength(201);
  });
});
