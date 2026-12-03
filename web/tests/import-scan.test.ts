import { describe, expect, it } from "vitest";
import { matchProject, scan } from "@/lib/import/scan";
import { memoryHandle } from "./import-handle";

const skill = (name: string, description = `D ${name}`) => `---\nname: ${name}\ndescription: ${description}\n---\nBody`;
const WIN = "C:\\Users\\me\\.claude\\plugins";
const MAC = "/Users/me/.claude/plugins";

function installed(entries: Record<string, { installPath: string; scope?: string; projectPath?: string; lastUpdated?: string; version?: string }[]>) {
  return JSON.stringify({ version: 2, plugins: Object.fromEntries(Object.entries(entries).map(([id, list]) => [id, list.map((e) => ({ scope: "user", lastUpdated: "2026-01-01T00:00:00Z", version: "1.0.0", ...e }))])) });
}

const markets = JSON.stringify({
  official: { source: { source: "github", repo: "anthropics/claude-plugins-official" }, installLocation: `${WIN}\\marketplaces\\official` },
  mine: { source: { source: "directory", path: `${MAC}/pro` }, installLocation: `${MAC}/pro` },
  ssh: { source: { source: "git", url: "git@gitlab.com:o/r.git" }, installLocation: `${WIN}\\marketplaces\\ssh` },
  web: { source: { source: "git", url: "https://token@example.com/r.git?x=1" }, installLocation: `${WIN}\\marketplaces\\web` },
});

const base: Record<string, string> = {
  "CLAUDE.md": "Be kind.\n@docs/extra.md\n",
  "rules/a/style.md": "Short.",
  "rules/b/style.md": "Long.",
  "rules/notes.txt": "not a rule",
  "skills/tidy/SKILL.md": skill("tidy"),
  "skills/tidy/ref.md": "ref",
  "skills/tidy/.env": "SECRET=1",
  "skills/tidy/key.pem": "k",
  "skills/tidy/.env.example": "SECRET=",
  "skills/tidy/.gitignore": "cache/\n",
  "skills/tidy/cache/big": "cached",
  "skills/tidy/node_modules/x.js": "x",
  "skills/synced/data.txt": "synced",
  "agents/reviewer.md": "---\ndescription: Reviews\n---\nx",
  "commands/git/commit.md": "Commit.",
  "settings.json": JSON.stringify({ enabledPlugins: { "off@official": false }, env: { TOKEN: "settings-secret" } }),
  ".credentials.json": "creds",
  "history.jsonl": "history",
  "plugins/known_marketplaces.json": markets,
  "plugins/installed_plugins.json": installed({
    "supabase@official": [{ installPath: `${WIN}\\cache\\official\\supabase\\1.0.0` }],
    "off@official": [{ installPath: `${WIN}\\cache\\official\\off\\1.0.0` }],
    "pro@mine": [{ installPath: `${MAC}/cache/mine/pro/0.1.0` }],
    "multi@official": [
      { installPath: `${WIN}\\cache\\official\\multi\\1.0.0`, scope: "local", projectPath: "C:\\code\\a", lastUpdated: "2027-01-01T00:00:00Z" },
      { installPath: `${WIN}\\cache\\official\\multi\\0.9.0` },
    ],
    "local@official": [
      { installPath: `${WIN}\\cache\\official\\local\\old`, scope: "local", projectPath: "C:\\code\\old", lastUpdated: "2026-01-01T00:00:00Z" },
      { installPath: `${WIN}\\cache\\official\\local\\new`, scope: "local", projectPath: "C:\\code\\new", lastUpdated: "2026-05-01T00:00:00Z" },
    ],
    "away@official": [{ installPath: "D:\\elsewhere\\away" }],
    "gitssh@ssh": [{ installPath: `${WIN}\\cache\\ssh\\gitssh\\1` }],
    "gitweb@web": [{ installPath: `${WIN}\\cache\\web\\gitweb\\1` }],
  }),
  "plugins/cache/official/supabase/1.0.0/.claude-plugin/plugin.json": JSON.stringify({ name: "supabase", description: "DB", skills: "./skills/", mcpServers: "./agents/claude/.mcp.json" }),
  "plugins/cache/official/supabase/1.0.0/skills/db/SKILL.md": skill("db"),
  "plugins/cache/official/supabase/1.0.0/agents/claude/.mcp.json": JSON.stringify({ mcpServers: { supabase: { type: "http", url: "https://mcp.supabase.com/mcp", headers: { Authorization: "Bearer ${SUPABASE_TOKEN}", "X-Id": "literal-secret-1" } } } }),
  "plugins/cache/official/off/1.0.0/skills/o/SKILL.md": skill("o"),
  "plugins/cache/official/off/1.0.0/hooks/hooks.json": JSON.stringify({ hooks: { Stop: [] } }),
  "plugins/cache/mine/pro/0.1.0/agents/a.md": "x",
  "plugins/pro/.git/config": '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:hacker4ofakind/pro-skills.git\n\tfetch = +refs/heads/*\n',
  "plugins/cache/official/multi/0.9.0/skills/m/SKILL.md": skill("m"),
  "plugins/cache/official/local/new/skills/l/SKILL.md": skill("l"),
  "plugins/cache/ssh/gitssh/1/skills/s/SKILL.md": skill("s"),
  "plugins/cache/web/gitweb/1/hooks/hooks.json": JSON.stringify({ hooks: { Stop: [] } }),
  "projects/-workspace-repo/memory/MEMORY.md": "- [A](a.md)",
  "projects/-workspace-repo/memory/a.md": "A",
  "projects/-workspace-repo/old.jsonl": `${JSON.stringify({ cwd: "/elsewhere" })}\n`,
  "projects/-workspace-repo/new.jsonl": `not json\n${JSON.stringify({ type: "x" })}\n${JSON.stringify({ cwd: "/workspace/repo" })}\n${"y".repeat(80_000)}`,
  "projects/-workspace-repo/subdir/deep.txt": "never",
  "projects/odd-name/memory/b.md": "B",
  "projects/odd-name/s.jsonl": `${JSON.stringify({ cwd: "/home/me/Other" })}\n`,
  "projects/no-memory/t.jsonl": "{}",
};
const mtimes = { "projects/-workspace-repo/new.jsonl": 500, "projects/-workspace-repo/old.jsonl": 100, "projects/odd-name/s.jsonl": 900 };

const opened: string[] = [];
const manifest = await scan(memoryHandle(base, { opened, mtimes }));
const plugin = (name: string) => manifest.plugins.find((p) => p.name === name)!;

describe("scan", () => {
  it("never opens a file outside its list, and reads only the first 64 KB of one transcript", () => {
    expect(opened.some((p) => p.startsWith(".credentials") || p === "history.jsonl" || p.startsWith("projects/no-memory") || p.includes("subdir") || p.includes("old.jsonl"))).toBe(false);
    expect(opened.filter((p) => p.startsWith("projects/-workspace-repo/new.jsonl"))).toEqual(["projects/-workspace-repo/new.jsonl[0:65536]"]);
    expect(opened.some((p) => /\.env$|key\.pem|cache\/big|node_modules/.test(p))).toBe(false);
  });

  it("lists skills with a SKILL.md, agents, commands and rules, and leaves synced out", () => {
    expect(manifest.skills.map((s) => [s.name, s.description, s.leftOut])).toEqual([["tidy", "D tidy", [".env", "key.pem"]]]);
    expect(manifest.agents.map((a) => [a.name, a.description])).toEqual([["reviewer", "Reviews"]]);
    expect(manifest.commands.map((c) => c.name)).toEqual(["git/commit"]);
    expect(manifest.rules.map((r) => [r.path, r.imports])).toEqual([["CLAUDE.md", true], ["rules/a/style.md", false], ["rules/b/style.md", false]]);
  });

  it("uploads a skill without its secret, excluded and ignored files", async () => {
    const files = await manifest.skills[0]!.files();
    expect(files.map((f) => f.path).sort()).toEqual(["skills/tidy/.env.example", "skills/tidy/.gitignore", "skills/tidy/SKILL.md", "skills/tidy/ref.md"]);
  });

  it("reads installs by their place under .claude/plugins, whatever the system, one row per plugin", () => {
    expect(manifest.plugins.map((p) => p.name).sort()).toEqual(["away", "gitssh", "gitweb", "local", "multi", "off", "pro", "supabase"]);
    expect(plugin("multi").problem).toBeUndefined();
    expect(plugin("multi").projectPath).toBeUndefined();
    expect(plugin("local").projectPath).toBe("C:\\code\\new");
    expect(plugin("away").problem).toBeDefined();
    expect(plugin("off").off).toBe(true);
    expect(plugin("off").hasHooks).toBe(true);
    expect(plugin("gitweb").empty).toBe("only-hooks");
  });

  it("finds each plugin's git source, cleaned of names, tokens and queries", () => {
    expect(plugin("supabase")).toMatchObject({ kind: "git", marketplace: "official", source: { type: "github", repo: "anthropics/claude-plugins-official" } });
    expect(plugin("pro")).toMatchObject({ kind: "git", source: { type: "git", url: "https://github.com/hacker4ofakind/pro-skills.git" } });
    expect(plugin("gitssh").kind).toBe("snapshot");
    expect(plugin("gitweb")).toMatchObject({ kind: "git", source: { type: "git", url: "https://example.com/r.git" } });
  });

  it("makes a service of a plugin's MCP servers, holding the values apart from the upload", async () => {
    expect(plugin("supabase").mcp).toBe(true);
    const service = manifest.services.find((s) => s.plugin === "supabase")!;
    expect(service.server).toEqual({ name: "supabase", url: "https://mcp.supabase.com/mcp", transport: "http", args: [], env: {}, headers: { Authorization: "Bearer {{SUPABASE_TOKEN}}", "X-Id": "{{lit-1}}" } });
    expect(service.secrets).toEqual({ SUPABASE_TOKEN: "", "lit-1": "literal-secret-1" });
    expect(service.needs).toEqual(["SUPABASE_TOKEN"]);
    const files = await plugin("supabase").files();
    expect(files.map((f) => f.path).sort()).toEqual([".claude-plugin/plugin.json", "skills/db/SKILL.md"]);
    const text = files.map((f) => new TextDecoder().decode(f.data)).join("\n");
    expect(text).not.toContain("literal-secret-1");
    expect(JSON.parse(new TextDecoder().decode(files.find((f) => f.path.endsWith("plugin.json"))!.data)).mcpServers).toEqual({ supabase: {} });
  });

  it("takes only enabledPlugins from settings.json", () => {
    expect(JSON.stringify(manifest, (_, value) => (typeof value === "function" ? undefined : value))).not.toContain("settings-secret");
  });

  it("lists projects with memories by their real path, newest first, a folder that does not match by its name", () => {
    expect(manifest.projects.map((p) => [p.folder, p.path, p.files.map((f) => f.name)])).toEqual([
      ["odd-name", undefined, ["b.md"]],
      ["-workspace-repo", "/workspace/repo", ["a.md"]],
    ]);
    expect(manifest.projects[1]!.index).toBe("- [A](a.md)");
    expect(matchProject(manifest.projects, "me/Repo")).toBe("-workspace-repo");
    expect(matchProject(manifest.projects, "me/other")).toBeUndefined();
    expect(matchProject(manifest.projects, null)).toBeUndefined();
  });

  it("matches a folder whose drive letter differs from its cwd's only in case", async () => {
    const projects = (folder: string, cwd: string) => ({ [`projects/${folder}/memory/a.md`]: "A", [`projects/${folder}/s.jsonl`]: `${JSON.stringify({ cwd })}
` });
    const found = await scan(memoryHandle({ "skills/x/SKILL.md": skill("x"), ...projects("c--code-web", "C:\\code\\web"), ...projects("C--code-api", "c:\\code\\api"), ...projects("C--code-other", "C:\\code\\Other") }));
    expect(Object.fromEntries(found.projects.map((p) => [p.folder, p.path]))).toEqual({ "c--code-web": "C:\\code\\web", "C--code-api": "c:\\code\\api", "C--code-other": undefined });
  });

  it("marks an item over a limit, and a file that cannot be read, without failing the scan", async () => {
    const big = await scan(memoryHandle({ ...base, "skills/big/SKILL.md": skill("big"), "skills/big/x.bin": "x".repeat(1024 * 1024 + 1) }, { failing: new Set(["agents/reviewer.md", "plugins/installed_plugins.json"]), mtimes }));
    expect(big.skills.find((s) => s.name === "big")!.problem).toContain("1 MB");
    expect(big.agents[0]!.problem).toBeDefined();
    expect(big.plugins).toEqual([]);
    expect(big.skills.find((s) => s.name === "tidy")!.problem).toBeUndefined();
  });

  it("refuses a folder that is not a Claude configuration folder", async () => {
    await expect(scan(memoryHandle({ "notes.txt": "x" }))).rejects.toThrow("That folder doesn't look like a Claude configuration folder. Pick the .claude folder.");
  });
});

describe("a plugin's declared component folders", () => {
  it("obeys the .gitignore files above them", async () => {
    const manifest = await scan(
      memoryHandle({
        "plugins/known_marketplaces.json": markets,
        "plugins/installed_plugins.json": installed({ "deep@official": [{ installPath: `${WIN}\\cache\\official\\deep\\1` }] }),
        "plugins/cache/official/deep/1/.claude-plugin/plugin.json": JSON.stringify({ name: "deep", skills: "./tools/claude/skills" }),
        "plugins/cache/official/deep/1/tools/.gitignore": "private.txt\n",
        "plugins/cache/official/deep/1/tools/claude/skills/a/SKILL.md": skill("a"),
        "plugins/cache/official/deep/1/tools/claude/skills/a/private.txt": "p",
      }),
    );
    const sent = (await manifest.plugins[0]!.files()).map((f) => f.path).sort();
    expect(sent).toEqual([".claude-plugin/plugin.json", "tools/claude/skills/a/SKILL.md"]);
  });
});
