import { componentPaths, declaredFeatures, emptyReason, excludedFiles, importItemSchema, isReservedPluginName, isSafeRelativePath, marketplaceSourceSchema, mcpServerName, memoryFolderName, PLUGIN_NAME, serviceProblem, type ServiceServer } from "@clots/ui-api-schemas";
import { describe, expect, it } from "vitest";
import { legacyMemoryDir } from "../src/agent/memory-folder.js";

describe("memoryFolderName", () => {
  it("names a folder as Claude Code does", () => {
    expect(memoryFolderName("/workspace/repo/")).toBe("-workspace-repo");
    expect(memoryFolderName("C:\\Users\\Sam P\\Documents\\clots")).toBe("C--Users-Sam-P-Documents-clots");
    expect(memoryFolderName("C:\\Users\\Sam P\\Documents\\clots\\")).toBe("C--Users-Sam-P-Documents-clots");
  });

  it("names the folders memory was in before the daemon owned it, for both working directories", () => {
    expect(legacyMemoryDir("/workspace/repo")).toBe("/home/clot/.claude/projects/-workspace-repo/memory");
    expect(legacyMemoryDir("/workspace")).toBe("/home/clot/.claude/projects/-workspace/memory");
  });
});

describe("names and paths", () => {
  it("accepts a plain relative path", () => {
    for (const ok of ["SKILL.md", "references/a b.md", ".claude-plugin/plugin.json"]) expect(isSafeRelativePath(ok)).toBe(true);
  });

  it("refuses a path that means something else on some host", () => {
    for (const bad of ["", "..", "a/../b", "./a", "a//b", "/etc/passwd", "C:/x", "c:x", "a\\b", "a:b", "a.", "dir /b", "a/b\u0001", "a/."]) expect(isSafeRelativePath(bad), bad).toBe(false);
  });

  it("knows the plugin names the daemon keeps for itself", () => {
    for (const name of ["clots", "Clots", "imported", "Imported-web", "imported-"]) expect(isReservedPluginName(name)).toBe(true);
    for (const name of ["pro-skills", "importer"]) expect(isReservedPluginName(name)).toBe(false);
    expect(PLUGIN_NAME.test("rust-analyzer-lsp")).toBe(true);
    expect(PLUGIN_NAME.test("-x")).toBe(false);
    expect(PLUGIN_NAME.test("a/b")).toBe(false);
  });

  it("accepts a github repository or a clean https git address, and nothing that could carry a token", () => {
    expect(marketplaceSourceSchema.safeParse({ type: "github", repo: "anthropics/claude-plugins-official" }).success).toBe(true);
    expect(marketplaceSourceSchema.safeParse({ type: "git", url: "https://gitlab.com/o/r.git", ref: "v1.2" }).success).toBe(true);
    for (const url of ["https://token@github.com/o/r.git", "https://u:p@example.com/r.git", "ssh://git@github.com/o/r.git", "git@github.com:o/r.git", "http://example.com/r.git", "https://example.com/r.git?token=x", "https://example.com/r.git#main"]) {
      expect(marketplaceSourceSchema.safeParse({ type: "git", url }).success, url).toBe(false);
    }
    expect(marketplaceSourceSchema.safeParse({ type: "github", repo: "o/r", ref: "--upload-pack=x" }).success).toBe(false);
    expect(marketplaceSourceSchema.safeParse({ type: "github", repo: "o/r/x" }).success).toBe(false);
  });

  it("checks an item's names", () => {
    expect(importItemSchema.safeParse({ kind: "command", key: "c1", name: "git/commit", clot: null }).success).toBe(true);
    expect(importItemSchema.safeParse({ kind: "skill", key: "s1", name: "a/b", clot: null }).success).toBe(false);
    expect(importItemSchema.safeParse({ kind: "agent", key: "s1", name: "..", clot: null }).success).toBe(false);
    expect(importItemSchema.safeParse({ kind: "skill", key: "S1", name: "a", clot: null }).success).toBe(false);
  });
});

describe("excludedFiles", () => {
  const files = (list: string[], ignores: Record<string, string> = {}) => [...list.map((path) => ({ path })), ...Object.entries(ignores).map(([path, text]) => ({ path, text }))];

  it("leaves out tool folders, system files and secrets, and names the secrets", () => {
    const got = excludedFiles(
      files(["SKILL.md", ".git/config", "node_modules/x/index.js", "a/__pycache__/x.pyc", ".venv/bin/python", ".DS_Store", "x/Thumbs.db", ".env", ".env.local", ".env.example", ".env.sample", "x.pem", "keys/server.key", "id_rsa", "id_ed25519.pub", ".credentials.json", ".mcp.json", "node_modules/y/.env"]),
    );
    expect(got.kept).toEqual(["SKILL.md", ".env.example", ".env.sample"]);
    expect(got.secrets).toEqual([".env", ".env.local", "x.pem", "keys/server.key", "id_rsa", "id_ed25519.pub", ".credentials.json", ".mcp.json"]);
  });

  it("applies each .gitignore to its own subtree, parents first, with negations", () => {
    const got = excludedFiles(
      files(["a.log", "keep.log", "sub/b.log", "sub/b.txt", "sub/deep/c.tmp", "other/c.tmp"], { ".gitignore": "*.log\n!keep.log\n", "sub/.gitignore": "*.txt\n!b.log\ndeep/*.tmp\n" }),
    );
    expect(got.kept).toEqual(["keep.log", "sub/b.log", "other/c.tmp", ".gitignore", "sub/.gitignore"]);
  });

  it("cannot re-include a file under an ignored folder", () => {
    const got = excludedFiles(files(["cache/x.md", "cache/keep.md", "src/cache/y.md", "ok.md"], { ".gitignore": "cache/\n!cache/keep.md\n" }));
    expect(got.kept).toEqual(["ok.md", ".gitignore"]);
  });
});

describe("what a plugin declares", () => {
  it("merges the default folders with the manifest's and the entry's, dropping unsafe paths", () => {
    expect(componentPaths({ skills: "./skills/", agents: ["./extra/a.md", "../out"] }, { commands: ["./more/", "/abs", 3], skills: ["./other"] })).toEqual({
      skills: ["skills", "other"],
      agents: ["agents", "extra/a.md"],
      commands: ["commands", "more"],
    });
    expect(componentPaths(undefined, undefined)).toEqual({ skills: ["skills"], agents: ["agents"], commands: ["commands"] });
  });

  it("collects hook events and server names wherever they are declared", () => {
    expect(
      declaredFeatures({
        manifest: { mcpServers: { inline: { url: "x" } }, hooks: "./hooks/extra.json" },
        entry: { hooks: { Stop: [] } },
        mcpJson: [{ mcpServers: { wrapped: {} } }, { flat: { command: "x" } }],
        hooksJson: [{ hooks: { PreToolUse: [] } }, { SessionStart: [] }],
        frontmatters: [{ hooks: { PostToolUse: [] }, mcpServers: ["front"] }, { name: "x" }],
      }),
    ).toEqual({ hooks: ["PostToolUse", "PreToolUse", "SessionStart", "Stop"], mcp: ["flat", "front", "inline", "wrapped"] });
  });

  it("says why a plugin has nothing to import", () => {
    expect(emptyReason(["hooks/hooks.json"], true)).toBe("Nothing to import: it only has hooks");
    expect(emptyReason([".claude-plugin/plugin.json"], false)).toBe("Nothing to import: it has no skills, agents or commands");
    expect(emptyReason(["skills/a/SKILL.md"], true)).toBeUndefined();
    expect(emptyReason(["skills/synced/file.txt"], false)).toBeDefined();
  });
});

describe("serviceProblem", () => {
  const server = (o: Partial<ServiceServer>): ServiceServer => ({ name: "demo", args: [], headers: {}, env: {}, ...o });

  it("names a server as a configuration key", () => {
    expect(mcpServerName("Linear MCP")).toBe("linear-mcp");
    expect(mcpServerName("@scope/Thing_2")).toBe("scope-thing-2");
    expect(mcpServerName("***")).toBe("server");
  });

  it("accepts a plain URL or command server", () => {
    expect(serviceProblem(server({ url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer {{TOKEN}}" } }), [])).toBeUndefined();
    expect(serviceProblem(server({ command: "npx", args: ["-y", "@upstash/context7-mcp@1.0.0", "--transport", "stdio"], env: { DEMO_KEY: "{{lit-1}}" } }), [])).toBeUndefined();
    expect(serviceProblem(server({ url: "http://127.0.0.1:3000/mcp", headers: { "X-A": "{{lit-1}}" } }), [])).toBeUndefined();
  });

  it.each<[string, Partial<ServiceServer>]>([
    ["a plugin file", { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] }],
    ["a variable in the URL", { url: "https://${HOST}/mcp" }],
    ["a HOME reference in env", { command: "npx", args: ["x"], env: { DIR: "{{HOME}}" } }],
    ["the sse transport", { url: "https://a.com/sse", transport: "sse" }],
    ["nothing to run", {}],
    ["a secret flag", { command: "npx", args: ["x", "--api-key", "abc123"] }],
    ["a secret flag with =", { command: "npx", args: ["x", "--token=abc123"] }],
    ["a NAME=value pair", { command: "npx", args: ["x", "API_KEY=abc"] }],
    ["a known key prefix", { command: "npx", args: ["x", "sk-abcdef123456"] }],
    ["Bearer text", { command: "npx", args: ["x", "--header", "Authorization: Bearer abc"] }],
    ["userinfo in the URL", { url: "https://me:pw@a.com/mcp" }],
    ["a secret query name", { url: "https://a.com/mcp?api_key=abc" }],
    ["a random path segment", { url: "https://a.com/mcp/a8Fk29dLq0Zx7Pm3Rt5Yw1Nb6" }],
    ["a header over plain http", { url: "http://a.com/mcp", headers: { "X-A": "{{lit-1}}" } }],
    ["PATH", { command: "npx", args: ["x"], env: { path: "{{lit-1}}" } }],
    ["NODE_OPTIONS", { command: "npx", args: ["x"], env: { NODE_OPTIONS: "{{lit-1}}" } }],
    ["LD_PRELOAD", { command: "npx", args: ["x"], env: { LD_PRELOAD: "{{lit-1}}" } }],
    ["DOCKER_HOST", { url: "https://a.com/mcp", env: { DOCKER_HOST: "{{lit-1}}" } }],
    ["a proxy for a command", { command: "npx", args: ["x"], env: { https_proxy: "{{lit-1}}" } }],
    ["XDG for a command", { command: "npx", args: ["x"], env: { XDG_CONFIG_HOME: "{{lit-1}}" } }],
    ["npm_config", { command: "npx", args: ["x"], env: { npm_config_registry: "{{lit-1}}" } }],
    ["a bad env name", { command: "npx", args: ["x"], env: { "A-B": "{{lit-1}}" } }],
    ["docker", { command: "/usr/bin/docker", args: ["run", "x"] }],
    ["a relative script", { command: "node", args: ["server.js"] }],
    ["a relative command", { command: "./bin/server", args: [] }],
  ])("refuses %s", (_, o) => {
    expect(serviceProblem(server(o), [])).toMatch(/\.$/);
  });

  it("refuses a name already configured, and a reference hidden in a value", () => {
    expect(serviceProblem(server({ url: "https://a.com/mcp" }), ["demo"])).toBe("A server named demo is already configured.");
    expect(serviceProblem(server({ command: "npx", args: ["x"], env: { A: "{{lit-1}}" } }), [], { "lit-1": "$HOME/x" })).toBeDefined();
  });
});
