import { EMPTY_REASONS, mcpServerName, type PluginView, type RuleView, type ServiceMatchResponse, type SkillView, type ToolView } from "@clots/ui-api-schemas";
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
  tools: Pick<ToolView, "toolkit">[];
  rules: RuleView[];
}

export type GroupId = "plugins" | "services" | "skills" | "agents" | "commands" | "rules" | "memories";

export interface ImportRow {
  key: string;
  group: Exclude<GroupId, "memories">;
  name: string;
  description: string;
  notes: string[];
  /** Why it cannot be chosen. */
  disabled?: string;
  /** Whether it has a box at all: a service with no skills of its own has none. */
  selectable: boolean;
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
  /** Whether any plugin brings services to set up. */
  services: boolean;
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

function pluginRow(manifest: Manifest, clots: ImportClot[], current: Current, plugin: ScannedPlugin, i: number): ImportRow {
  const named = current.plugins.find((p) => p.name.toLowerCase() === plugin.name.toLowerCase());
  // The same plugin is the same name from the same marketplace. Another of that name would be refused.
  const imported = named?.name === plugin.name && named.marketplace === plugin.marketplace ? named : undefined;
  const clash = named !== undefined && imported === undefined;
  const empty = plugin.empty ? EMPTY_REASONS[plugin.empty] : undefined;
  const service = plugin.mcp;
  const disabled = plugin.problem ?? (service ? undefined : empty);
  // A service plugin with nothing but servers has nothing to bring over: its servers are set up as services.
  const selectable = !service || empty === undefined;
  return {
    key: keys.plugin(i),
    group: service ? "services" : "plugins",
    name: plugin.name,
    description: plugin.description,
    notes: withNotes(
      service && selectable && "Import its skills too",
      !selectable && "Set up on the services step after the import",
      plugin.kind === "snapshot" && "Doesn't update",
      plugin.hasHooks && "Its hooks are left out",
      plugin.off && "Off in your Claude Code",
      imported !== undefined && "Already imported",
      clash && `A plugin named ${plugin.name} is already imported`,
      ...leftOut(plugin.leftOut),
    ),
    ...(disabled && selectable ? { disabled } : {}),
    selectable,
    checked: !disabled && !clash && selectable && !service && !plugin.off && plugin.kind !== "snapshot",
    scope: imported ? scopeOf(imported) : clotOfProject(manifest, clots, plugin.projectPath),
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
        selectable: true,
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
    selectable: true,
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
  return { groups, memories, services: manifest.services.length > 0 };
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
  const items = rows.groups.flatMap((g) => g.rows).filter((row) => row.selectable && !row.disabled && choices.checked[row.key]).length;
  return items + rows.memories.filter((row) => choices.memories[row.key]).length;
}

// ---------------------------------------------------------------- services

export interface ComposioServiceRow {
  key: string;
  kind: "composio";
  title: string;
  slug: string;
  plugins: string[];
  notes: string[];
  checked: boolean;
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
  disabled?: string;
  checked: boolean;
  scope: string | null;
}

export type ServiceRow = ComposioServiceRow | McpServiceRow;

/** The services step's rows: one per Composio toolkit, then one per server with no match. */
export function serviceRows(manifest: Manifest, match: ServiceMatchResponse, clots: ImportClot[], current: Current): ServiceRow[] {
  const composio = new Map<string, ComposioServiceRow>();
  const mcp: McpServiceRow[] = [];
  const scopeFor = (plugin: string) => clotOfProject(manifest, clots, manifest.plugins.find((p) => p.name === plugin)?.projectPath);
  manifest.services.forEach((service, i) => {
    const toolkit = match.composio ? match.matches[serviceId(i)] : undefined;
    if (toolkit) {
      const row = composio.get(toolkit.slug);
      if (row) {
        if (!row.plugins.includes(service.plugin)) row.plugins.push(service.plugin);
        return;
      }
      const connected = current.tools.some((t) => t.toolkit === toolkit.slug);
      composio.set(toolkit.slug, { key: `composio-${toolkit.slug}`, kind: "composio", title: `Composio: ${toolkit.name}`, slug: toolkit.slug, plugins: [service.plugin], notes: connected ? ["Already connected"] : [], checked: !connected, scope: scopeFor(service.plugin) });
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
      checked: !disabled && !command,
      scope: scopeFor(service.plugin),
    });
  });
  return [...composio.values(), ...mcp];
}

export const serviceId = (i: number): string => `svc-${i}`;

/** What the match route is asked about. */
export const matchRequest = (manifest: Manifest) => ({ servers: manifest.services.map((s, i) => ({ id: serviceId(i), name: s.server.name, plugin: s.plugin, ...(s.server.url ? { url: s.server.url } : {}) })) });
