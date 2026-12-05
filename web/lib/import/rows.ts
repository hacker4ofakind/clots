import { EMPTY_REASONS, mcpServerName, type McpServerView, type PluginView, type RuleView, type ServiceMatchResponse, type SkillView, type ToolView } from "@clots/ui-api-schemas";
import { matchProject, type Manifest, type ScannedPlugin, type ScannedService } from "./scan";

/** What the import dialog shows of a scan: groups, rows, their defaults and notes, and why a row cannot be chosen. Pure. */

export interface ImportClot {
  name: string;
  /** owner/name, or null. */
  repository: string | null;
}

export interface Current {
  plugins: PluginView[];
  skills: SkillView[];
  tools: Pick<ToolView, "toolkit" | "clot" | "shared">[];
  /** The MCP servers in the configuration. */
  mcpServers: Pick<McpServerView, "name" | "clot">[];
  rules: RuleView[];
}

export type GroupId = "plugins" | "services" | "skills" | "agents" | "commands" | "rules" | "memories";

export interface ImportRow {
  key: string;
  group: Exclude<GroupId, "memories">;
  name: string;
  description: string;
  notes: string[];
  /** A service plugin's servers, a line each: what ticking it connects or runs. Never cut. */
  servers?: string[];
  /** Why it cannot be chosen. */
  disabled?: string;
  checked: boolean;
  /** The Clot it goes to by default; null is All Clots. */
  scope: string | null;
  /** Rules are for every Clot, with no choice. */
  scopeable: boolean;
}

export interface MemoryRow {
  key: string;
  clot: string;
  /** The project folder chosen by default, or null for none. */
  folder: string | null;
  /** Each by its project folder's name, with the path above it; a folder whose path is not known goes by its own name. */
  options: { folder: string; name: string; parent: string }[];
}

export interface ImportRows {
  groups: { id: Exclude<GroupId, "memories">; title: string; rows: ImportRow[] }[];
  memories: MemoryRow[];
}

export interface Choices {
  checked: Record<string, boolean>;
  scope: Record<string, string | null>;
  /** The project folder for each Clot's memory row, by the row's key. */
  memories: Record<string, string | null>;
}

const TITLES: Record<Exclude<GroupId, "memories">, string> = { plugins: "Plugins", services: "Services", skills: "Skills", agents: "Agents", commands: "Commands", rules: "Rules" };

export const keys = { plugin: (i: number) => `p${i}`, skill: (i: number) => `s${i}`, agent: (i: number) => `a${i}`, command: (i: number) => `c${i}`, rule: (i: number) => `r${i}`, memory: (i: number) => `m${i}` };

const trimmed = (path: string) => path.replace(/[\\/]+$/, "").toLowerCase();

/** The Clot whose matched project is the one a local-scope plugin was installed for. */
export function clotOfProject(manifest: Pick<Manifest, "projects">, clots: ImportClot[], projectPath: string | undefined): string | null {
  if (projectPath === undefined) return null;
  const found = clots.find((clot) => {
    const folder = matchProject(manifest.projects, clot.repository);
    const path = manifest.projects.find((p) => p.folder === folder)?.path;
    return path !== undefined && trimmed(path) === trimmed(projectPath);
  });
  return found?.name ?? null;
}

const scopeOf = (view: { scope: "clot" | "all"; clot?: string }): string | null => (view.scope === "all" ? null : (view.clot ?? null));
const leftOut = (files: string[]): string[] => (files.length > 0 ? [`Left out: ${files.join(", ")}`] : []);
const withNotes = (...notes: (string | false)[]): string[] => notes.filter((n): n is string => n !== false);

/** What ticking a service plugin does for one of its servers, in a line. */
function serverLine({ server, problem }: ScannedService): string {
  if (problem !== undefined) return `${server.name} can't be set up: ${problem}`;
  if (server.command === undefined) return `Connects to ${server.url ?? server.name}`;
  const env = Object.keys(server.env);
  return `Runs in its own container on your Clots server: ${[server.command, ...server.args].join(" ")}${env.length > 0 ? ` (environment: ${env.join(", ")})` : ""}`;
}

const letters = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Whether a connection serves a scope (null: all Clots): one another Clot has does not, and "All Clots" needs a shared one. */
const serves = (tool: Current["tools"][number], scope: string | null) => tool.shared || (scope !== null && tool.clot === scope);

/** Whether a service's server is set up already for a scope: written as an MCP server, or connected through Composio under the same name. */
function setUpAlready(current: Current, { server, plugin }: ScannedService, scope: string | null): boolean {
  const name = mcpServerName(server.name);
  return (
    current.mcpServers.some((s) => s.name === name && (s.clot === null || s.clot === scope)) ||
    current.tools.some((t) => (letters(t.toolkit) === letters(server.name) || letters(t.toolkit) === letters(plugin)) && serves(t, scope))
  );
}

/**
 * One row per plugin. Its box is the choice of the plugin as a whole: for one with MCP servers, those are set up and its skills,
 * agents and commands come too; nothing of an unticked one is set up.
 */
function pluginRow(manifest: Manifest, clots: ImportClot[], current: Current, plugin: ScannedPlugin, i: number): ImportRow {
  const named = current.plugins.find((p) => p.name.toLowerCase() === plugin.name.toLowerCase());
  // The same plugin is the same name from the same marketplace. Another of that name would be refused.
  const imported = named?.name === plugin.name && named.marketplace === plugin.marketplace ? named : undefined;
  const clash = named !== undefined && imported === undefined;
  const empty = plugin.empty ? EMPTY_REASONS[plugin.empty] : undefined;
  const service = plugin.mcp;
  const servers = manifest.services.filter((s) => s.pluginId === plugin.id);
  const usable = servers.filter((s) => s.problem === undefined);
  // A service plugin with nothing but servers, none of which can be set up, has nothing to bring over.
  const disabled = plugin.problem ?? (!service ? empty : empty !== undefined && usable.length === 0 ? (servers[0]?.problem ?? empty) : undefined);
  // A command runs on the server: it is not set up unless it is ticked by hand.
  const runs = usable.some((s) => s.server.command !== undefined);
  // A plugin with no files is nowhere in the list of plugins: it is imported when every server of it is set up.
  const scope = imported ? scopeOf(imported) : clotOfProject(manifest, clots, plugin.projectPath);
  const connected = empty !== undefined && usable.length > 0 && usable.every((s) => setUpAlready(current, s, scope));
  // A snapshot does not update, which matters only where there are files to copy.
  const snapshot = plugin.kind === "snapshot" && (!service || empty === undefined);
  return {
    key: keys.plugin(i),
    group: service ? "services" : "plugins",
    name: plugin.name,
    description: plugin.description,
    ...(service ? { servers: servers.map(serverLine) } : {}),
    notes: withNotes(
      service && empty === undefined && "Its skills come with it",
      snapshot && "Doesn't update",
      plugin.hasHooks && "Its hooks are left out",
      plugin.off && "Off in your Claude Code",
      (imported !== undefined || connected) && "Already imported",
      clash && `A plugin named ${plugin.name} is already imported`,
      ...leftOut(plugin.leftOut),
    ),
    ...(disabled ? { disabled } : {}),
    checked: !disabled && !clash && !runs && !plugin.off && !snapshot,
    scope,
    scopeable: true,
  };
}

function projectOption({ folder, path }: { folder: string; path?: string }): MemoryRow["options"][number] {
  const whole = path?.replace(/[\\/]+$/, "");
  const name = whole?.split(/[\\/]/).pop();
  if (!whole || !name) return { folder, name: path ?? folder, parent: "" };
  return { folder, name, parent: whole.slice(0, -name.length).replace(/(?<=.)[\\/]$/, "") };
}

export function importRows(manifest: Manifest, clots: ImportClot[], current: Current): ImportRows {
  // Those with nothing to import go last. A row's key stays its place in the manifest.
  const nothing = (plugin: ScannedPlugin) => Number(plugin.empty !== undefined);
  const plugins = manifest.plugins
    .map((plugin, i) => ({ plugin, row: pluginRow(manifest, clots, current, plugin, i) }))
    .sort((a, b) => nothing(a.plugin) - nothing(b.plugin))
    .map(({ row }) => row);
  const loose = (type: "skill" | "agent" | "command", list: Manifest["skills"]): ImportRow[] =>
    list.map((item, i) => {
      const imported = current.skills.find((s) => s.source === "imported" && s.type === type && s.name === item.name);
      return {
        key: keys[type](i),
        group: `${type}s` as const,
        name: item.name,
        description: item.description,
        notes: withNotes(imported !== undefined && "Already imported", ...leftOut(item.leftOut)),
        ...(item.problem ? { disabled: item.problem } : {}),
        checked: !item.problem,
        scope: imported ? scopeOf(imported) : null,
        scopeable: true,
      };
    });
  const rules: ImportRow[] = manifest.rules.map((rule, i) => ({
    key: keys.rule(i),
    group: "rules" as const,
    name: rule.path,
    description: rule.text.replace(/^---[\s\S]*?\n---\s*/, "").split("\n").map((l) => l.trim()).find(Boolean) ?? "",
    notes: withNotes(current.rules.some((r) => r.path === rule.path) && "Already imported", rule.imports && "Files it imports with @ are not brought over"),
    ...(rule.problem ? { disabled: rule.problem } : {}),
    checked: !rule.problem,
    scope: null,
    scopeable: false,
  }));
  const all = [...plugins, ...loose("skill", manifest.skills), ...loose("agent", manifest.agents), ...loose("command", manifest.commands), ...rules];
  const groups = (["plugins", "services", "skills", "agents", "commands", "rules"] as const).map((id) => ({ id, title: TITLES[id], rows: all.filter((row) => row.group === id) })).filter((group) => group.rows.length > 0);

  const projects = manifest.projects.filter((p) => !p.problem);
  const memories: MemoryRow[] =
    projects.length === 0
      ? []
      : clots.map((clot, i) => ({
          key: keys.memory(i),
          clot: clot.name,
          folder: matchProject(projects, clot.repository) ?? null,
          options: projects.map(projectOption),
        }));
  return { groups, memories };
}

export function defaultChoices(rows: ImportRows): Choices {
  const all = rows.groups.flatMap((g) => g.rows);
  return {
    checked: Object.fromEntries(all.map((row) => [row.key, row.checked])),
    scope: Object.fromEntries(all.map((row) => [row.key, row.scope])),
    memories: Object.fromEntries(rows.memories.map((row) => [row.key, row.folder])),
  };
}

/** How many items "Import N" would bring over. */
export function chosenCount(rows: ImportRows, choices: Choices): number {
  const items = rows.groups.flatMap((g) => g.rows).filter((row) => !row.disabled && choices.checked[row.key]).length;
  return items + rows.memories.filter((row) => choices.memories[row.key]).length;
}

/** Of the chosen items, how many have files to send: all but the service plugins with nothing but servers. */
export function fileCount(manifest: Manifest, choices: Choices, chosen: number): number {
  return chosen - manifest.plugins.filter((plugin, i) => plugin.mcp && plugin.empty !== undefined && choices.checked[keys.plugin(i)] === true).length;
}

/** The ticked service plugins, by their `name@marketplace`, each with the Clot chosen for it (null: all). */
export function chosenServices(manifest: Manifest, choices: Choices): Map<string, string | null> {
  return new Map(manifest.plugins.flatMap((plugin, i) => (plugin.mcp && choices.checked[keys.plugin(i)] === true ? [[plugin.id, choices.scope[keys.plugin(i)] ?? null] as const] : [])));
}

// ---------------------------------------------------------------- services

export interface ComposioServiceRow {
  key: string;
  kind: "composio";
  title: string;
  slug: string;
  plugins: string[];
  notes: string[];
  /** Nothing is left to do for it. */
  connected?: true;
  scope: string | null;
}

export interface McpServiceRow {
  key: string;
  kind: "mcp";
  title: string;
  plugin: string;
  service: ScannedService;
  /** A command server's whole command line, never shortened. */
  command?: string[];
  envNames: string[];
  needs: string[];
  notes: string[];
  /** Why it cannot be set up. */
  disabled?: string;
  scope: string | null;
}

export type ServiceRow = ComposioServiceRow | McpServiceRow;

/**
 * The services to set up, for the ticked plugins alone and each for the Clot chosen in the table: one row per Composio toolkit,
 * then one per server with no match.
 */
export function serviceRows(manifest: Manifest, match: ServiceMatchResponse, chosen: Map<string, string | null>, current: Current): ServiceRow[] {
  const composio = new Map<string, ComposioServiceRow>();
  const mcp: McpServiceRow[] = [];
  manifest.services.forEach((service, i) => {
    const scope = chosen.get(service.pluginId);
    if (scope === undefined) return;
    const toolkit = match.composio ? match.matches[serviceId(i)] : undefined;
    if (toolkit) {
      // One toolkit chosen for two different Clots stays two rows, so neither gets more than was chosen.
      const key = `composio-${toolkit.slug}-${scope ?? ""}`;
      const row = composio.get(key);
      if (row) {
        if (!row.plugins.includes(service.plugin)) row.plugins.push(service.plugin);
        return;
      }
      // A connection another Clot has does not serve this one; "All Clots" needs a shared one.
      const connected = current.tools.some((t) => t.toolkit === toolkit.slug && serves(t, scope));
      composio.set(key, { key, kind: "composio", title: `Composio: ${toolkit.name}`, slug: toolkit.slug, plugins: [service.plugin], notes: connected ? ["Already connected"] : [], ...(connected ? { connected: true as const } : {}), scope });
      return;
    }
    const { server } = service;
    const name = mcpServerName(server.name);
    const disabled = service.problem ?? (match.configured.includes(name) ? `A server named ${name} is already configured.` : undefined);
    const command = server.command === undefined ? undefined : [server.command, ...server.args];
    mcp.push({
      key: `mcp-${i}`,
      kind: "mcp",
      title: `MCP server: ${server.url ?? command?.join(" ") ?? server.name}`,
      plugin: service.plugin,
      service,
      ...(command ? { command } : {}),
      envNames: Object.keys(server.env),
      needs: service.needs,
      notes: command ? ["Runs in its own container on your Clots server"] : [],
      ...(disabled ? { disabled } : {}),
      scope,
    });
  });
  return [...composio.values(), ...mcp];
}

export const serviceId = (i: number): string => `svc-${i}`;

/** What the match route is asked about. */
export const matchRequest = (manifest: Manifest) => ({ servers: manifest.services.map((s, i) => ({ id: serviceId(i), name: s.server.name, plugin: s.plugin, ...(s.server.url ? { url: s.server.url } : {}) })) });
