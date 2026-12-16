import { describe, expect, it } from "vitest";
import { FolderLocks, legacyMemoryDir, memoryDir, parseRead, writeRequest } from "../src/agent/memory-folder.js";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

describe("memoryDir", () => {
  it("is one root-owned folder for a Clot, outside its home", () => {
    expect(memoryDir()).toBe("/var/lib/clots/memory");
  });

  it("knows where memory was before, the way Claude Code named it from the directory a turn starts in", () => {
    expect(legacyMemoryDir("/workspace/repo")).toBe("/home/clot/.claude/projects/-workspace-repo/memory");
    expect(legacyMemoryDir("/workspace")).toBe("/home/clot/.claude/projects/-workspace/memory");
  });
});

describe("parseRead", () => {
  it("reads every memory and the index", () => {
    const state = parseRead(JSON.stringify({ files: { "global-clot-a.md": b64("Teal — the user's colour.\n"), "notes.md": "" }, index: b64("- [A](global-clot-a.md)\n") }));
    expect([...state.files]).toEqual([
      ["global-clot-a.md", "Teal — the user's colour.\n"],
      ["notes.md", ""],
    ]);
    expect(state.index).toBe("- [A](global-clot-a.md)\n");
  });

  it("gives no index when there is none, and leaves out what is not a memory", () => {
    expect(parseRead(JSON.stringify({ files: { "MEMORY.md": b64("x"), "../x.md": b64("x") }, index: null }))).toEqual({ files: new Map(), index: null });
  });
});

describe("writeRequest", () => {
  it("carries the texts, the removals, the index and the epoch", () => {
    expect(JSON.parse(writeRequest({ put: { "a.md": "é\n" }, remove: ["b.md"], index: "" }, 7))).toEqual({ op: "write", epoch: 7, put: { "a.md": b64("é\n") }, remove: ["b.md"], index: "" });
    expect(JSON.parse(writeRequest({ put: {}, remove: [] }, 8)).index).toBeNull();
  });

  it("refuses to touch anything but a memory file", () => {
    for (const name of ["MEMORY.md", "../x.md", "a/b.md", ".hidden.md", "a.txt", "-x.sh"]) {
      expect(() => writeRequest({ put: { [name]: "x" }, remove: [] }, 1)).toThrow("not a memory name");
      expect(() => writeRequest({ put: {}, remove: [name] }, 1)).toThrow("not a memory name");
    }
  });
});

describe("FolderLocks", () => {
  it("runs one Clot's steps one at a time and others alongside, and survives a failed step", async () => {
    const locks = new FolderLocks();
    const order: string[] = [];
    let release!: () => void;
    const held = locks.run("home", () => new Promise<void>((resolve) => (release = resolve)).then(() => void order.push("first")));
    const next = locks.run("home", async () => void order.push("second"));
    await locks.run("graphite", async () => void order.push("other"));
    expect(order).toEqual(["other"]);
    release();
    await Promise.all([held, next]);
    expect(order).toEqual(["other", "first", "second"]);
    await expect(locks.run("home", async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    await expect(locks.run("home", async () => 1)).resolves.toBe(1);
  });
});
