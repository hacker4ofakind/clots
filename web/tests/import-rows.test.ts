import { describe, expect, it } from "vitest";
import { chosenCount, defaultChoices, importRows, serviceRows, type Current } from "@/lib/import/rows";
import type { Manifest, ScannedPlugin } from "@/lib/import/scan";

const plugin = (name: string, o: Partial<ScannedPlugin> = {}): ScannedPlugin => ({ id: `${name}@m`, name, marketplace: "m", kind: "git", source: { type: "github", repo: "o/r" }, description: `D ${name}`, hasHooks: false, mcp: false, off: false, leftOut: [], files: async () => [], ...o });
const loose = (name: string, o: object = {}) => ({ type: "skill" as const, name, description: "d", leftOut: [], files: async () => [], ...o });

const manifest: Manifest = {
  plugins: [
    plugin("pro"),
    plugin("snap", { kind: "snapshot", source: undefined }),
    plugin("off", { off: true, hasHooks: true }),
    plugin("hooks", { empty: "only-hooks" }),
    plugin("supabase", { mcp: true }),
    plugin("context7", { mcp: true, empty: "nothing" }),
    plugin("local", { projectPath: "C:\\code\\Web" }),
  ],
  services: [
    { plugin: "supabase", server: { name: "supabase", url: "https://mcp.supabase.com/mcp", args: [], headers: {}, env: {} }, secrets: {}, needs: [] },
    { plugin: "context7", server: { name: "context7", command: "npx", args: ["-y", "ctx"], headers: {}, env: { KEY: "{{lit-1}}" } }, secrets: { "lit-1": "x" }, needs: [] },
    { plugin: "supabase", server: { name: "supabase-2", url: "https://x/mcp", args: [], headers: {}, env: {} }, secrets: {}, needs: [] },
    { plugin: "context7", server: { name: "taken", url: "https://y/mcp", args: [], headers: {}, env: {} }, secrets: {}, needs: [] },
  ],
  skills: [loose("tidy", { leftOut: [".env", "key.pem"] }), loose("big", { problem: "x is over 1 MB." })],
  agents: [],
  commands: [],
  rules: [{ path: "CLAUDE.md", text: "---\nx: 1\n---\nBe kind", imports: true }],
  projects: [{ folder: "C--code-Web", path: "C:\\code\\web", newest: 2, files: [] }],
};
const clots = [{ name: "Home", repository: null }, { name: "Web", repository: "me/web" }];
const current: Current = { plugins: [{ name: "pro", scope: "clot", clot: "Web", kind: "git", origin: "o/r", marketplace: "m" }], skills: [{ source: "imported", type: "skill", name: "tidy", scope: "all", description: "d" }], tools: [{ toolkit: "supabase" }], rules: [] };
const rows = importRows(manifest, clots, current);
const row = (name: string) => rows.groups.flatMap((g) => g.rows).find((r) => r.name === name)!;

describe("importRows", () => {
  it("groups the rows, services apart", () => {
    expect(rows.groups.map((g) => g.title)).toEqual(["Plugins", "Services", "Skills", "Rules"]);
    expect(rows.services).toBe(true);
  });

  it("checks everything but snapshot plugins, plugins turned off, services and what cannot be imported", () => {
    expect(row("pro")).toMatchObject({ checked: true, scope: "Web", notes: ["Already imported"] });
    expect(row("snap")).toMatchObject({ checked: false, notes: ["Doesn't update"] });
    expect(row("off")).toMatchObject({ checked: false, notes: ["Its hooks are left out", "Off in your Claude Code"] });
    expect(row("hooks")).toMatchObject({ checked: false, disabled: "Nothing to import: it only has hooks" });
    expect(row("supabase")).toMatchObject({ checked: false, selectable: true, notes: ["Import its skills too"] });
    expect(row("context7")).toMatchObject({ selectable: false, checked: false });
    expect(row("local").scope).toBe("Web");
    expect(row("tidy")).toMatchObject({ checked: true, scope: null, notes: ["Already imported", "Left out: .env, key.pem"] });
    expect(row("big")).toMatchObject({ checked: false, disabled: "x is over 1 MB." });
    expect(row("CLAUDE.md")).toMatchObject({ scopeable: false, description: "Be kind", notes: ["Files it imports with @ are not brought over"] });
  });

  it("calls a plugin already imported only when it is the same one, and leaves another of its name unchecked", () => {
    const other = importRows(manifest, clots, { ...current, plugins: [{ ...current.plugins[0]!, marketplace: "elsewhere" }] });
    expect(other.groups[0]!.rows[0]).toMatchObject({ name: "pro", checked: false, scope: null, notes: ["A plugin named pro is already imported"] });
  });

  it("marks a rule that is already imported", () => {
    const again = importRows(manifest, clots, { ...current, rules: [{ path: "CLAUDE.md", firstLine: "Be kind" }] });
    expect(again.groups.at(-1)!.rows[0]).toMatchObject({ checked: true, notes: ["Already imported", "Files it imports with @ are not brought over"] });
  });

  it("offers each Clot the project memories, its repository's preselected", () => {
    expect(rows.memories.map((m) => [m.clot, m.folder])).toEqual([["Home", null], ["Web", "C--code-Web"]]);
    expect(chosenCount(rows, defaultChoices(rows))).toBe(5);
  });

  it("names each project by its folder with the path above it, and one with no known path by its own name", () => {
    const named = importRows({ ...manifest, projects: [{ folder: "C--code-Web", path: "C:\\code\\web\\", newest: 2, files: [] }, { folder: "-srv-api", path: "/srv/api", newest: 1, files: [] }, { folder: "C--code-gone", newest: 0, files: [] }] }, clots, current);
    expect(named.memories[0]!.options).toEqual([
      { folder: "C--code-Web", name: "web", parent: "C:\\code" },
      { folder: "-srv-api", name: "api", parent: "/srv" },
      { folder: "C--code-gone", name: "C--code-gone", parent: "" },
    ]);
  });

  it("says where a service with nothing to import is set up", () => {
    expect(row("context7").notes).toContain("Set up on the services step after the import");
    expect(row("supabase").notes).not.toContain("Set up on the services step after the import");
  });

  it("puts the plugins with nothing to import last, keeping their keys", () => {
    expect(rows.groups[0]!.rows.map((r) => [r.name, r.key])).toEqual([["pro", "p0"], ["snap", "p1"], ["off", "p2"], ["local", "p6"], ["hooks", "p3"]]);
  });
});

describe("serviceRows", () => {
  const match = { composio: true, matches: { "svc-0": { slug: "supabase", name: "Supabase" }, "svc-2": { slug: "supabase", name: "Supabase" } }, configured: ["taken"] };

  it("makes one row of a toolkit's servers, marks one already connected, and starts command servers unchecked", () => {
    const list = serviceRows(manifest, match, clots, current);
    expect(list.map((r) => r.title)).toEqual(["Composio: Supabase", "MCP server: npx -y ctx", "MCP server: https://y/mcp"]);
    expect(list[0]).toMatchObject({ notes: ["Already connected"], checked: false, plugins: ["supabase"] });
    expect(list[1]).toMatchObject({ checked: false, envNames: ["KEY"], command: ["npx", "-y", "ctx"], notes: ["Runs in its own container on your Clots server"] });
    expect(list[2]).toMatchObject({ checked: false, disabled: "A server named taken is already configured." });
  });

  it("makes every server an MCP row without a Composio key", () => {
    expect(serviceRows(manifest, { composio: false, matches: {}, configured: [] }, clots, current).map((r) => r.kind)).toEqual(["mcp", "mcp", "mcp", "mcp"]);
  });
});
