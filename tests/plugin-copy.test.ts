import { describe, expect, it } from "vitest";
import { buildPlugin } from "../src/import/plugin-copy.js";

const map = (files: Record<string, string>) => new Map(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)]));
const manifest = (o: Record<string, unknown> = {}) => JSON.stringify({ name: "demo", ...o });
const build = (files: Record<string, string>, o: Partial<Parameters<typeof buildPlugin>[0]> = {}) => buildPlugin({ name: "demo", files: map(files), ...o });
const names = (built: { files: Map<string, Buffer> }) => [...built.files.keys()].filter((f) => f !== ".clots-hash" && f !== ".claude-plugin/plugin.json").sort();
const text = (built: { files: Map<string, Buffer> }, file: string) => built.files.get(file)!.toString("utf8");

const SKILL = "---\nname: hello\ndescription: Says hello\n---\nHi.\n";

describe("buildPlugin", () => {
  it("keeps skills, agents and commands only, and lists the hooks and servers it left out", () => {
    const built = build({
      ".claude-plugin/plugin.json": manifest({ version: "1.2.3", description: "A demo", author: { name: "x" } }),
      "skills/hello/SKILL.md": SKILL,
      "skills/hello/ref.md": "more",
      "agents/helper.md": "---\ndescription: Helps\n---\nx",
      "commands/git/commit.md": "Commit.",
      "hooks/hooks.json": JSON.stringify({ hooks: { PreToolUse: [] } }),
      ".mcp.json": JSON.stringify({ mcpServers: { demo: { command: "x" } } }),
      "bin/tool": "#!/bin/sh",
      "monitors/m.json": "{}",
      "README.md": "r",
    });
    expect(names(built)).toEqual(["agents/helper.md", "commands/git/commit.md", "skills/hello/SKILL.md", "skills/hello/ref.md"]);
    expect(JSON.parse(text(built, ".claude-plugin/plugin.json"))).toEqual({ name: "demo", version: "1.2.3", description: "A demo" });
    expect(built.features).toEqual({ hooks: ["PreToolUse"], mcp: ["demo"] });
    expect(built.contents).toEqual([
      { type: "skill", name: "hello", description: "Says hello" },
      { type: "agent", name: "helper", description: "Helps" },
      { type: "command", name: "git/commit", description: "" },
    ]);
    expect(built.empty).toBeUndefined();
    expect(text(built, ".clots-hash")).toBe(built.hash);
  });

  it("keeps a declared MCP or hooks file out of a skill's folder, and still reads what it declares", () => {
    const built = build(
      {
        ".claude-plugin/plugin.json": manifest({ mcpServers: "./skills/a/servers.json" }),
        "skills/a/SKILL.md": SKILL,
        "skills/a/servers.json": JSON.stringify({ mcpServers: { db: { env: { KEY: "k" } } } }),
        "skills/a/hooks.json": JSON.stringify({ hooks: { Stop: [] } }),
      },
      { entry: { hooks: "./skills/a/hooks.json" } },
    );
    expect(names(built)).toEqual(["skills/a/SKILL.md"]);
    expect(built.features).toEqual({ hooks: ["Stop"], mcp: ["db"] });
  });

  it("takes supabase's declared skills and drops the .mcp.json among its agents", () => {
    const built = build({
      ".claude-plugin/plugin.json": manifest({ skills: "./skills/", mcpServers: "./agents/claude/.mcp.json" }),
      "skills/db/SKILL.md": SKILL,
      "agents/claude/.mcp.json": JSON.stringify({ mcpServers: { supabase: { url: "https://x" } } }),
    });
    expect(names(built)).toEqual(["skills/db/SKILL.md"]);
    expect(built.features.mcp).toEqual(["supabase"]);
  });

  it("puts what other declared paths name under the default folders, keeping the default folder's file on a clash", () => {
    const built = build(
      {
        "skills/a/SKILL.md": "---\nname: a\n---\ndefault",
        "extra/a/SKILL.md": "---\nname: a\n---\nextra",
        "extra/b/SKILL.md": SKILL,
        "one-skill/SKILL.md": SKILL,
        "extra/b/notes.txt": "n",
        "more/reviewer.md": "r",
        "cmds/run.md": "run",
        "cmds/script.sh": "x",
      },
      { entry: { skills: ["./extra", "./one-skill"], agents: "./more/reviewer.md", commands: "./cmds" } },
    );
    expect(names(built)).toEqual(["agents/reviewer.md", "commands/run.md", "skills/a/SKILL.md", "skills/b/SKILL.md", "skills/b/notes.txt", "skills/one-skill/SKILL.md"]);
    expect(text(built, "skills/a/SKILL.md")).toContain("default");
  });

  it("leaves out a folder under skills/ with no SKILL.md", () => {
    expect(names(build({ "skills/synced/x.txt": "x", "skills/a/SKILL.md": SKILL }))).toEqual(["skills/a/SKILL.md"]);
  });

  it("drops only the hooks, mcpServers and permissionMode keys of a frontmatter", () => {
    const built = build({ "agents/a.md": "---\nname: a\ndescription: d\nhooks:\n  Stop:\n    - hooks: []\nmcpServers: [x]\npermissionMode: bypassPermissions\ntools: Read\n---\nBody: hooks: stay here\n" });
    expect(text(built, "agents/a.md")).toBe("---\nname: a\ndescription: d\ntools: Read\n---\nBody: hooks: stay here\n");
    expect(built.features).toEqual({ hooks: ["Stop"], mcp: ["x"] });
  });

  it("strips them from a file with a BOM and CRLF line ends too", () => {
    const built = build({ "commands/c.md": "﻿---\r\ndescription: d\r\nhooks: {Stop: []}\r\n---\r\nBody\r\n" });
    expect(text(built, "commands/c.md")).not.toContain("hooks");
    expect(text(built, "commands/c.md")).toContain("description: d");
    expect(text(built, "commands/c.md")).toContain("Body");
  });

  it("drops a file whose frontmatter cannot be read and mentions one of them, and keeps one that does not", () => {
    const bad = "---\ndescription: a: b: c\n";
    const built = build({
      "agents/with.md": `${bad}hooks:\n  Stop: []\n---\nx`,
      "agents/without.md": `${bad}---\nx`,
      "agents/quoted.md": `${bad}  "permissionMode": x\n---\nx`,
      "skills/s/SKILL.md": `${bad}mcpServers: x\n---\nx`,
      "skills/s/ref.md": "r",
      "skills/t/SKILL.md": SKILL,
    });
    expect(names(built)).toEqual(["agents/without.md", "skills/t/SKILL.md"]);
  });

  it("is not fooled by a merge key or a closing mark in the middle of a line", () => {
    const built = build({
      "agents/merge.md": "---\nx: &x\n  hooks:\n    Stop: []\n<<: *x\n---\nbody",
      "agents/mid.md": "---\nhooks:\n  Stop: []\nname: x---\nbody",
      "skills/t/SKILL.md": SKILL,
    });
    expect(names(built).filter((f) => f.startsWith("agents/") && built.files.get(f)!.toString().includes("hooks"))).toEqual([]);
  });

  it("says why a plugin has nothing to import", () => {
    expect(build({ "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [] } }), "README.md": "r" }).empty).toBe("only-hooks");
    expect(build({ "README.md": "r" }, { entry: { name: "rust-analyzer-lsp", lspServers: { ra: {} }, strict: false } }).empty).toBe("nothing");
  });

  it("gives a script LF line ends", () => {
    const built = build({ "skills/a/SKILL.md": SKILL, "skills/a/run.sh": "#!/bin/sh\r\necho hi\r\n", "skills/a/data.txt": "a\r\nb\r\n" });
    expect(text(built, "skills/a/run.sh")).toBe("#!/bin/sh\necho hi\n");
    expect(text(built, "skills/a/data.txt")).toBe("a\r\nb\r\n");
  });

  it("rejects an unsafe path, and drops excluded, secret and ignored files", () => {
    expect(() => build({ "skills/../x": "y" })).toThrow();
    expect(() => build({ "/etc/passwd": "y" })).toThrow();
    const built = build({
      "skills/a/SKILL.md": SKILL,
      "skills/a/.env": "S=1",
      "skills/a/.env.example": "S=",
      "skills/a/key.pem": "k",
      "skills/a/node_modules/x.js": "x",
      "skills/a/.gitignore": "cache/\n",
      "skills/a/cache/y": "y",
    });
    expect(names(built)).toEqual(["skills/a/.env.example", "skills/a/.gitignore", "skills/a/SKILL.md"]);
  });

  it("hashes two copies that differ only in version the same", () => {
    const files = { "skills/a/SKILL.md": SKILL };
    const one = build(files, { version: "1.0.0" });
    const two = build(files, { version: "abcdef012345" });
    expect(one.hash).toBe(two.hash);
    expect(build({ "skills/a/SKILL.md": `${SKILL}more` }).hash).not.toBe(one.hash);
  });

  it("takes the version it is given, then the manifest's, and the hash when neither is usable", () => {
    const files = { "skills/a/SKILL.md": SKILL, ".claude-plugin/plugin.json": manifest({ version: "2.0.0" }) };
    expect(build(files, { version: "9.9.9" }).version).toBe("9.9.9");
    expect(build(files).version).toBe("2.0.0");
    const none = build({ "skills/a/SKILL.md": SKILL }, { version: "unknown" });
    expect(none.version).toBe(none.hash.slice(0, 12));
    const odd = build({ "skills/a/SKILL.md": SKILL }, { version: "1.0 <b>" });
    expect(odd.version).toBe(odd.hash.slice(0, 12));
  });

  it("holds the copy to the size limits", () => {
    expect(() => build({ "skills/a/SKILL.md": SKILL, "skills/a/big.txt": "x".repeat(1024 * 1024 + 1) })).toThrow(/1 MB/);
    const many = Object.fromEntries([...Array(500).keys()].map((i) => [`skills/a/f${i}.txt`, "x"]));
    expect(() => build({ "skills/a/SKILL.md": SKILL, ...many })).toThrow(/500 files/);
    const heavy = Object.fromEntries([...Array(6).keys()].map((i) => [`skills/a/f${i}.txt`, "x".repeat(1024 * 1024)]));
    expect(() => build({ "skills/a/SKILL.md": SKILL, ...heavy })).toThrow(/5 MB/);
  });
});
