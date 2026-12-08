import { describe, expect, it } from "vitest";
import { chosenCount, chosenServices, defaultChoices, fileCount, importRows, serviceRows, type Current } from "@/lib/import/rows";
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
    { plugin: "supabase", pluginId: "supabase@m", server: { name: "supabase", url: "https://mcp.supabase.com/mcp", args: [], headers: {}, env: {} }, secrets: {}, needs: [] },
    { plugin: "context7", pluginId: "context7@m", server: { name: "context7", command: "npx", args: ["-y", "ctx"], headers: {}, env: { KEY: "{{lit-1}}" } }, secrets: { "lit-1": "x" }, needs: [] },
    { plugin: "supabase", pluginId: "supabase@m", server: { name: "supabase-2", url: "https://x/mcp", args: [], headers: {}, env: {} }, secrets: {}, needs: [] },
    { plugin: "context7", pluginId: "context7@m", server: { name: "taken", url: "https://y/mcp", args: [], headers: {}, env: {} }, secrets: {}, needs: [] },
  ],
  skills: [loose("tidy", { leftOut: [".env", "key.pem"] }), loose("big", { problem: "x is over 1 MB." })],
  agents: [],
  commands: [],
  rules: [{ path: "CLAUDE.md", text: "---\nx: 1\n---\nBe kind", imports: true }],
  projects: [{ folder: "C--code-Web", path: "C:\\code\\web", newest: 2, files: [] }],
};
const clots = [{ name: "Home", repository: null }, { name: "Web", repository: "me/web" }];
const current: Current = { plugins: [{ name: "pro", scope: "clot", clot: "Web", kind: "git", origin: "o/r", marketplace: "m" }], skills: [{ source: "imported", type: "skill", name: "tidy", scope: "all", description: "d" }], tools: [{ toolkit: "supabase", clot: null, shared: true }], mcpServers: [], rules: [] };
const rows = importRows(manifest, clots, current);
const row = (name: string) => rows.groups.flatMap((g) => g.rows).find((r) => r.name === name)!;

describe("importRows", () => {
  it("marks a plugin that is only a server as imported once that server is set up", () => {
    const only = { ...manifest, plugins: [{ ...manifest.plugins[0]!, name: "docs", id: "docs@m", mcp: true, empty: "nothing" as const, problem: undefined }], services: [{ plugin: "docs", pluginId: "docs@m", server: { name: "Docs MCP", url: "https://docs.test/mcp", args: [], headers: {}, env: {} }, secrets: {}, needs: [] }] };
    const notes = (over: Partial<Current>) => importRows(only, clots, { ...current, tools: [], plugins: [], ...over }).groups.find((g) => g.id === "services")!.rows[0]!.notes;
    expect(notes({})).not.toContain("Already imported");
    expect(notes({ mcpServers: [{ name: "docs-mcp", clot: null }] })).toContain("Already imported");
    expect(notes({ tools: [{ toolkit: "docs", clot: null, shared: true }] })).toContain("Already imported");
    // The row is for all Clots: what one Clot alone has does not serve it.
    expect(notes({ mcpServers: [{ name: "docs-mcp", clot: "Web" }] })).not.toContain("Already imported");
    expect(notes({ tools: [{ toolkit: "docs", clot: "Web", shared: false }] })).not.toContain("Already imported");
  });

  it("groups the rows, services apart", () => {
    expect(rows.groups.map((g) => g.title)).toEqual(["Plugins", "Services", "Skills", "Rules"]);
  });

  it("checks everything but snapshot plugins, plugins turned off, ones that would run a command and what cannot be imported", () => {
    expect(row("pro")).toMatchObject({ checked: true, scope: "Web", notes: ["Already imported"] });
    expect(row("snap")).toMatchObject({ checked: false, notes: ["Doesn't update"] });
    expect(row("off")).toMatchObject({ checked: false, notes: ["Its hooks are left out", "Off in your Claude Code"] });
    expect(row("hooks")).toMatchObject({ checked: false, disabled: "Nothing to import: it only has hooks" });
    expect(row("supabase")).toMatchObject({ checked: true, notes: ["Its skills come with it"], servers: ["Connects to https://mcp.supabase.com/mcp", "Connects to https://x/mcp"] });
    // A command runs on the server, so its plugin is ticked by hand; its line is the whole command.
    expect(row("context7")).toMatchObject({ checked: false, notes: [], servers: ["Runs in its own container on your Clots server: npx -y ctx (environment: KEY)", "Connects to https://y/mcp"] });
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
    expect(chosenCount(rows, defaultChoices(rows))).toBe(6);
  });

  it("names each project by its folder with the path above it, and one with no known path by its own name", () => {
    const named = importRows({ ...manifest, projects: [{ folder: "C--code-Web", path: "C:\\code\\web\\", newest: 2, files: [] }, { folder: "-srv-api", path: "/srv/api", newest: 1, files: [] }, { folder: "C--code-gone", newest: 0, files: [] }] }, clots, current);
    expect(named.memories[0]!.options).toEqual([
      { folder: "C--code-Web", name: "web", parent: "C:\\code" },
      { folder: "-srv-api", name: "api", parent: "/srv" },
      { folder: "C--code-gone", name: "C--code-gone", parent: "" },
    ]);
  });

  it("gives a service with nothing but servers a box too, ticked unless it would run a command or none can be set up", () => {
    const only = (service: Partial<Manifest["services"][number]> = {}) =>
      importRows({ ...manifest, plugins: [plugin("exa", { mcp: true, empty: "nothing" })], services: [{ plugin: "exa", pluginId: "exa@m", server: { name: "exa", url: "https://mcp.exa.ai/mcp", args: [], headers: {}, env: {} }, secrets: {}, needs: [], ...service }] }, clots, current).groups[0]!.rows[0]!;
    expect(only()).toMatchObject({ group: "services", checked: true, notes: [], servers: ["Connects to https://mcp.exa.ai/mcp"] });
    expect(only().disabled).toBeUndefined();
    expect(only({ problem: "It uses the sse transport, which Clots do not support." })).toMatchObject({ checked: false, disabled: "It uses the sse transport, which Clots do not support.", servers: ["exa can't be set up: It uses the sse transport, which Clots do not support."] });
  });

  it("tells two plugins of one name apart when it chooses their services", () => {
    const two = { ...manifest, plugins: [plugin("db", { mcp: true, id: "db@a" }), plugin("db", { mcp: true, id: "db@b" })] };
    expect([...chosenServices(two, { checked: { p0: false, p1: true }, scope: { p1: "Web" }, memories: {} })]).toEqual([["db@b", "Web"]]);
  });

  it("puts the plugins with nothing to import last, keeping their keys", () => {
    expect(rows.groups[0]!.rows.map((r) => [r.name, r.key])).toEqual([["pro", "p0"], ["snap", "p1"], ["off", "p2"], ["local", "p6"], ["hooks", "p3"]]);
  });
});

describe("what is ticked", () => {
  const ticked = (checked: Record<string, boolean>, scope: Record<string, string | null> = {}) => ({ checked, scope, memories: {} });

  it("chooses the services of the ticked plugins alone, each with its Clot from the table", () => {
    // p4 is supabase, p5 is context7 (nothing but servers).
    expect([...chosenServices(manifest, ticked({ p0: true, p4: true, p5: false }, { p4: "Web" }))]).toEqual([["supabase@m", "Web"]]);
    expect(chosenServices(manifest, ticked({ p0: true })).size).toBe(0);
  });

  it("counts no files for a plugin with nothing but servers", () => {
    expect(fileCount(manifest, ticked({ p4: true, p5: true }), 2)).toBe(1);
    expect(fileCount(manifest, ticked({ p5: true }), 1)).toBe(0);
  });
});

describe("serviceRows", () => {
  const match = { composio: true, matches: { "svc-0": { slug: "supabase", name: "Supabase" }, "svc-2": { slug: "supabase", name: "Supabase" } }, configured: ["taken"] };
  const both = new Map<string, string | null>([["supabase@m", null], ["context7@m", "Web"]]);

  it("makes one row of a toolkit's servers, marks one already connected, and says why one cannot be set up", () => {
    const list = serviceRows(manifest, match, both, current);
    expect(list.map((r) => [r.title, r.scope])).toEqual([["Composio: Supabase", null], ["MCP server: npx -y ctx", "Web"], ["MCP server: https://y/mcp", "Web"]]);
    expect(list[0]).toMatchObject({ notes: ["Already connected"], connected: true, plugins: ["supabase"] });
    expect(list[1]).toMatchObject({ envNames: ["KEY"], command: ["npx", "-y", "ctx"], notes: ["Runs in its own container on your Clots server"] });
    expect(list[2]).toMatchObject({ disabled: "A server named taken is already configured." });
  });

  it("counts a connection only for whom it serves", () => {
    const connected = (tools: Current["tools"], scope: string | null) => serviceRows(manifest, match, new Map([["supabase@m", scope]]), { ...current, tools }).map((r) => r.kind === "composio" && r.connected === true);
    const web = { toolkit: "supabase", clot: "Web", shared: false };
    expect(connected([web], "Web")).toEqual([true]);
    expect(connected([web], "Home")).toEqual([false]);
    expect(connected([web], null)).toEqual([false]);
    expect(connected([{ toolkit: "supabase", clot: null, shared: true }], "Home")).toEqual([true]);
  });

  it("has no row for a plugin that is not ticked", () => {
    expect(serviceRows(manifest, match, new Map([["supabase@m", null]]), current).map((r) => r.title)).toEqual(["Composio: Supabase"]);
    expect(serviceRows(manifest, match, new Map(), current)).toEqual([]);
  });

  it("makes every server an MCP row without a Composio key", () => {
    expect(serviceRows(manifest, { composio: false, matches: {}, configured: [] }, both, current).map((r) => r.kind)).toEqual(["mcp", "mcp", "mcp", "mcp"]);
  });
});
