import { componentPaths, declaredFeatures, declaredPaths, emptyKind, excludedFiles, IMPORT_LIMITS, marketplaceSourceSchema, memoryFolderName, serviceProblem, type MarketplaceSource, type ServiceServer } from "@clots/ui-api-schemas";
import { parse } from "yaml";

/**
 * Reads the user's `.claude` folder, picked in the browser, into a manifest of what can be imported. Only what the spec lists
 * is opened: never the credentials, and of the transcripts only the first 64 KB of one for each project with memories. The
 * folder's handle is not kept after the scan; each item reads its files again when it is uploaded.
 */

/** The parts of the File System Access API used here (not in TypeScript's DOM types). */
export interface FileLike {
  size: number;
  lastModified: number;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  slice(start: number, end: number): { text(): Promise<string> };
}
export interface FileHandle {
  kind: "file";
  name: string;
  getFile(): Promise<FileLike>;
}
export interface DirHandle {
  kind: "directory";
  name: string;
  getDirectoryHandle(name: string): Promise<DirHandle>;
  getFileHandle(name: string): Promise<FileHandle>;
  entries(): AsyncIterable<readonly [string, DirHandle | FileHandle]>;
}

export interface UploadFile {
  path: string;
  data: Uint8Array;
}

export interface ScannedPlugin {
  /** `name@marketplace` */
  id: string;
  name: string;
  marketplace: string;
  kind: "git" | "snapshot";
  source?: MarketplaceSource;
  version?: string;
  description: string;
  hasHooks: boolean;
  /** It declares MCP servers: its row is a service's. */
  mcp: boolean;
  /** Turned off in Claude Code. */
  off: boolean;
  /** Secret files left out of it. */
  leftOut: string[];
  empty?: "only-hooks" | "nothing";
  problem?: string;
  /** Set when every install of it is local or project scope. */
  projectPath?: string;
  /** What an upload of it sends. */
  files(): Promise<UploadFile[]>;
}

export interface ScannedService {
  plugin: string;
  /** The plugin's `name@marketplace`, which tells two plugins of one name apart. */
  pluginId: string;
  server: ServiceServer;
  /** Each `{{id}}` of the server's templates: a literal value, or a variable's default. */
  secrets: Record<string, string>;
  /** The variables the user must give. */
  needs: string[];
  problem?: string;
}

export interface LooseRow {
  type: "skill" | "agent" | "command";
  name: string;
  description: string;
  leftOut: string[];
  problem?: string;
  files(): Promise<UploadFile[]>;
}

export interface RuleRow {
  path: string;
  text: string;
  /** It imports files with `@`, which are not brought over. */
  imports: boolean;
  problem?: string;
}

export interface ProjectRow {
  folder: string;
  /** The project's real path, when its folder name says it. */
  path?: string;
  newest: number;
  files: { name: string; text: string }[];
  index?: string;
  problem?: string;
}

export interface Manifest {
  plugins: ScannedPlugin[];
  services: ScannedService[];
  skills: LooseRow[];
  agents: LooseRow[];
  commands: LooseRow[];
  rules: RuleRow[];
  projects: ProjectRow[];
}

export const NOT_CLAUDE_FOLDER = "That folder doesn't look like a Claude configuration folder. Pick the .claude folder.";
/** The one failure of a scan a person is told in its own words: the folder is not a `.claude` one. */
export class NotClaudeFolder extends Error {
  constructor() {
    super(NOT_CLAUDE_FOLDER);
  }
}
export const CHANGED_WHILE_IMPORTING = "It changed while importing. Scan again.";
const UNREADABLE = "It could not be read.";
const TRANSCRIPT_BYTES = 64 * 1024;
const MANIFEST = ".claude-plugin/plugin.json";
/** Folders never listed: they are never uploaded and are not counted. */
const SKIPPED_FOLDERS = new Set([".git", "node_modules", "__pycache__", ".venv"]);

// ---------------------------------------------------------------- the folder

async function dirAt(root: DirHandle, path: string[]): Promise<DirHandle | undefined> {
  let dir = root;
  try {
    for (const part of path) dir = await dir.getDirectoryHandle(part);
    return dir;
  } catch {
    return undefined;
  }
}

async function fileAt(root: DirHandle, path: string): Promise<FileHandle | undefined> {
  const parts = path.split("/");
  const dir = await dirAt(root, parts.slice(0, -1));
  if (!dir) return undefined;
  try {
    return await dir.getFileHandle(parts[parts.length - 1]!);
  } catch {
    return undefined;
  }
}

/** A file changed on disk since it was got (a live Claude Code session) throws: it is got again, once. */
async function read<T>(handle: FileHandle, take: (file: FileLike) => Promise<T>): Promise<T> {
  try {
    return await take(await handle.getFile());
  } catch {
    return take(await handle.getFile());
  }
}

const readText = (handle: FileHandle) => read(handle, (file) => file.text());

async function textAt(root: DirHandle, path: string): Promise<string | undefined> {
  const handle = await fileAt(root, path);
  return handle ? readText(handle) : undefined;
}

async function jsonAt(root: DirHandle, path: string): Promise<Record<string, unknown> | undefined> {
  const text = await textAt(root, path);
  if (text === undefined) return undefined;
  const value: unknown = JSON.parse(text.replace(/^﻿/, ""));
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

async function children(dir: DirHandle): Promise<[string, DirHandle | FileHandle][]> {
  const out: [string, DirHandle | FileHandle][] = [];
  for await (const [name, handle] of dir.entries()) out.push([name, handle]);
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Every file below a folder, by its path from it, without opening any. */
async function walk(dir: DirHandle, prefix = ""): Promise<{ path: string; handle: FileHandle }[]> {
  const out: { path: string; handle: FileHandle }[] = [];
  for (const [name, handle] of await children(dir)) {
    if (handle.kind === "file") out.push({ path: `${prefix}${name}`, handle });
    else if (!SKIPPED_FOLDERS.has(name)) out.push(...(await walk(handle, `${prefix}${name}/`)));
  }
  return out;
}

/** The files of a folder that may leave the browser, with the secret ones left out named. `.gitignore` files are read first. */
async function allowed(files: { path: string; handle: FileHandle }[]): Promise<{ kept: { path: string; handle: FileHandle }[]; secrets: string[] }> {
  const listed = await Promise.all(files.map(async (f) => ({ path: f.path, ...(f.path === ".gitignore" || f.path.endsWith("/.gitignore") ? { text: await readText(f.handle) } : {}) })));
  const { kept, secrets } = excludedFiles(listed);
  const keep = new Set(kept);
  return { kept: files.filter((f) => keep.has(f.path)), secrets };
}

/** Why a skill is too large to import, from its files' sizes alone. */
async function sizeProblem(files: { path: string; handle: FileHandle }[]): Promise<string | undefined> {
  if (files.length > IMPORT_LIMITS.skillFiles) return `It has more than ${IMPORT_LIMITS.skillFiles} files.`;
  let total = 0;
  for (const file of files) {
    const { size } = await file.handle.getFile();
    if (size > IMPORT_LIMITS.fileBytes) return `${file.path} is over 1 MB.`;
    total += size;
  }
  return total > IMPORT_LIMITS.skillBytes ? "It is over 5 MB." : undefined;
}

async function upload(files: { path: string; handle: FileHandle }[], prefix: string): Promise<UploadFile[]> {
  return Promise.all(files.map(async (f) => ({ path: `${prefix}${f.path}`, data: new Uint8Array(await read(f.handle, (file) => file.arrayBuffer())) })));
}

function frontmatter(text: string): Record<string, unknown> {
  const match = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return {};
  try {
    const value: unknown = parse(match[1]!);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const oneLine = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");

// ---------------------------------------------------------------- loose skills, agents, commands and rules

async function scanSkills(root: DirHandle): Promise<LooseRow[]> {
  const folder = await dirAt(root, ["skills"]);
  if (!folder) return [];
  const rows: LooseRow[] = [];
  for (const [name, handle] of await children(folder)) {
    if (handle.kind !== "directory") continue;
    const row: LooseRow = { type: "skill", name, description: "", leftOut: [], files: async () => [] };
    try {
      const skill = await fileAt(handle, "SKILL.md");
      // A folder with no SKILL.md (such as claude.ai's synced ones) is no skill.
      if (!skill) continue;
      const { kept, secrets } = await allowed(await walk(handle));
      row.leftOut = secrets;
      row.files = () => upload(kept, `skills/${name}/`);
      row.problem = await sizeProblem(kept);
      row.description = oneLine(frontmatter(await readText(skill)).description);
    } catch {
      row.problem = UNREADABLE;
    }
    rows.push(row);
  }
  return rows;
}

async function scanMarkdown(root: DirHandle, type: "agent" | "command"): Promise<LooseRow[]> {
  const folder = await dirAt(root, [`${type}s`]);
  if (!folder) return [];
  const found = type === "agent" ? (await children(folder)).flatMap(([path, handle]) => (handle.kind === "file" ? [{ path, handle }] : [])) : await walk(folder);
  const rows: LooseRow[] = [];
  for (const file of found) {
    if (!file.path.endsWith(".md")) continue;
    const name = file.path.slice(0, -3);
    const row: LooseRow = { type, name, description: "", leftOut: [], files: () => upload([file], `${type}s/`) };
    try {
      row.problem = await sizeProblem([file]);
      if (row.problem === undefined) row.description = oneLine(frontmatter(await readText(file.handle)).description);
    } catch {
      row.problem = UNREADABLE;
    }
    rows.push(row);
  }
  return rows;
}

async function ruleRow(path: string, handle: FileHandle): Promise<RuleRow> {
  try {
    const text = await readText(handle);
    const imports = /(^|\s)@(\.{1,2}\/|~\/|\/)?[\w-]+[\w./-]*[./][\w./-]*/m.test(text);
    return { path, text, imports, ...(new TextEncoder().encode(text).length > IMPORT_LIMITS.rulesBytes ? { problem: "It is over 40 KB." } : {}) };
  } catch {
    return { path, text: "", imports: false, problem: UNREADABLE };
  }
}

async function scanRules(root: DirHandle): Promise<RuleRow[]> {
  const rows: RuleRow[] = [];
  const claude = await fileAt(root, "CLAUDE.md");
  if (claude) rows.push(await ruleRow("CLAUDE.md", claude));
  const folder = await dirAt(root, ["rules"]);
  if (folder) for (const file of await walk(folder)) if (file.path.endsWith(".md")) rows.push(await ruleRow(`rules/${file.path}`, file.handle));
  return rows;
}

// ---------------------------------------------------------------- plugins

interface Install {
  scope?: string;
  installPath?: string;
  version?: string;
  projectPath?: string;
  lastUpdated?: string;
}

interface Marketplace {
  source?: { source?: string; repo?: string; url?: string; path?: string; ref?: string };
  installLocation?: string;
}

/** A recorded path (Windows or macOS) as its place under the picked folder's `plugins`; undefined when it is outside it. */
function underPlugins(path: string): string[] | undefined {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  for (let i = parts.length - 2; i >= 0; i--) if (parts[i] === ".claude" && parts[i + 1] === "plugins") return parts.slice(i + 2);
  return undefined;
}

/** A git remote as an `https` address without a user name, token or query; undefined when it cannot be one. */
function cleanGitUrl(url: string): string | undefined {
  const ssh = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)(.+)$/.exec(url);
  const web = ssh ? `https://github.com/${ssh[1]}` : url;
  try {
    const parsed = new URL(web);
    if (parsed.protocol !== "https:") return undefined;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

const originOf = (config: string): string | undefined => /\[remote "origin"\][^[]*?^\s*url\s*=\s*(\S+)/m.exec(config)?.[1];

async function gitSource(root: DirHandle, market: Marketplace | undefined): Promise<MarketplaceSource | undefined> {
  const source = market?.source;
  if (!source) return undefined;
  const checked = (value: unknown) => {
    const result = marketplaceSourceSchema.safeParse(value);
    return result.success ? result.data : undefined;
  };
  const ref = source.ref === undefined ? {} : { ref: source.ref };
  if (source.source === "github" && source.repo) return checked({ type: "github", repo: source.repo, ...ref });
  let url = source.source === "git" ? source.url : undefined;
  if (source.source === "directory") {
    const place = underPlugins(source.path ?? market?.installLocation ?? "");
    const dir = place && (await dirAt(root, ["plugins", ...place]));
    const config = dir ? await textAt(dir, ".git/config").catch(() => undefined) : undefined;
    url = config === undefined ? undefined : originOf(config);
  }
  const clean = url === undefined ? undefined : cleanGitUrl(url);
  return clean === undefined ? undefined : checked({ type: "git", url: clean, ...ref });
}

/** The install that stands for the plugin: the user's, else the newest. */
function pick(installs: Install[]): { install: Install | undefined; projectPath?: string } {
  const newest = [...installs].sort((a, b) => (b.lastUpdated ?? "").localeCompare(a.lastUpdated ?? ""));
  const user = installs.find((i) => i.scope === "user");
  const install = user ?? newest[0];
  const local = installs.every((i) => i.scope === "local" || i.scope === "project");
  return { install, ...(local && install?.projectPath ? { projectPath: install.projectPath } : {}) };
}

/** One server of a plugin's MCP configuration, its values taken out into templates. */
function serviceOf({ name: plugin, id: pluginId }: Pick<ScannedPlugin, "id" | "name">, name: string, config: Record<string, unknown>): ScannedService {
  const secrets: Record<string, string> = {};
  const needs: string[] = [];
  let literals = 0;
  const template = (value: unknown): string => {
    const text = String(value);
    let found = false;
    const out = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, variable: string, fallback: string | undefined) => {
      found = true;
      if (!needs.includes(variable)) needs.push(variable);
      secrets[variable] ??= fallback ?? "";
      return `{{${variable}}}`;
    });
    if (found) return out;
    const id = `lit-${++literals}`;
    secrets[id] = text;
    return `{{${id}}}`;
  };
  const record = (value: unknown): Record<string, string> => (typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, template(item)])) : {});
  const type = config.type;
  const url = typeof config.url === "string" ? config.url : undefined;
  const server: ServiceServer = {
    name,
    ...(url === undefined ? {} : { url, transport: type === "sse" ? ("sse" as const) : ("http" as const) }),
    ...(url === undefined && typeof config.command === "string" ? { command: config.command } : {}),
    args: Array.isArray(config.args) ? config.args.map(String) : [],
    headers: record(config.headers),
    env: record(config.env),
  };
  const problem = serviceProblem(server, [], secrets);
  return { plugin, pluginId, server, secrets, needs, ...(problem === undefined ? {} : { problem }) };
}

/** The MCP servers of a plugin: inline in its manifest, in files it names, and in `.mcp.json` (wrapped or flat). */
async function mcpServers(dir: DirHandle, manifest: Record<string, unknown> | undefined): Promise<Record<string, Record<string, unknown>>> {
  const servers: Record<string, Record<string, unknown>> = {};
  const take = (value: unknown) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    for (const [name, server] of Object.entries((record.mcpServers as Record<string, unknown> | undefined) ?? record)) {
      if (typeof server === "object" && server !== null) servers[name] = server as Record<string, unknown>;
    }
  };
  const declared = manifest?.mcpServers;
  if (typeof declared === "object" && !Array.isArray(declared)) take(declared);
  for (const file of [".mcp.json", ...declaredPaths(declared)]) take(await jsonAt(dir, file));
  return servers;
}

async function scanPlugin(root: DirHandle, id: string, installs: Install[], market: Marketplace | undefined, off: boolean, services: ScannedService[]): Promise<ScannedPlugin> {
  const [name, marketplace] = [id.slice(0, id.lastIndexOf("@")), id.slice(id.lastIndexOf("@") + 1)];
  const { install, projectPath } = pick(installs);
  const source = await gitSource(root, market);
  const plugin: ScannedPlugin = {
    id,
    name,
    marketplace,
    kind: source ? "git" : "snapshot",
    ...(source ? { source } : {}),
    ...(install?.version ? { version: install.version } : {}),
    description: "",
    hasHooks: false,
    mcp: false,
    off,
    leftOut: [],
    ...(projectPath ? { projectPath } : {}),
    files: async () => [],
  };
  try {
    const place = underPlugins(install?.installPath ?? "");
    const dir = place && (await dirAt(root, ["plugins", ...place]));
    if (!dir) return { ...plugin, problem: place ? "Its files are not in the .claude folder." : "It is installed outside the .claude folder." };
    const manifest = await jsonAt(dir, MANIFEST);
    const hooks = await jsonAt(dir, "hooks/hooks.json");
    const named = await Promise.all(declaredPaths(manifest?.hooks).map((file) => jsonAt(dir, file)));
    const servers = await mcpServers(dir, manifest);
    const features = declaredFeatures({ manifest: { hooks: typeof manifest?.hooks === "object" ? manifest.hooks : undefined }, hooksJson: [hooks, ...named] });
    plugin.description = oneLine(manifest?.description);
    plugin.hasHooks = features.hooks.length > 0;
    plugin.mcp = Object.keys(servers).length > 0;
    for (const [server, config] of Object.entries(servers)) services.push(serviceOf({ id, name }, server, config));

    // The component files, from the default folders and those the manifest names.
    const roots = componentPaths(manifest, undefined);
    const all = new Map<string, FileHandle>();
    // The `.gitignore` files above the component folders apply to them too; they are read, not uploaded.
    const above = new Set<string>();
    for (const path of [...roots.skills, ...roots.agents, ...roots.commands]) {
      const parts = path.split("/");
      for (let i = 0; i < parts.length; i++) above.add([...parts.slice(0, i), ".gitignore"].join("/"));
    }
    for (const path of above) {
      const handle = await fileAt(dir, path);
      if (handle) all.set(path, handle);
      else above.delete(path);
    }
    for (const kind of ["skills", "agents", "commands"] as const) {
      for (const path of roots[kind]) {
        const folder = await dirAt(dir, path.split("/"));
        if (folder) for (const file of await walk(folder, `${path}/`)) all.set(file.path, file.handle);
        else {
          const file = await fileAt(dir, path);
          if (file) all.set(path, file);
        }
      }
    }
    // MCP configuration is never uploaded, wherever the manifest names it.
    const secretFiles = new Set(declaredPaths(manifest?.mcpServers));
    const { kept, secrets } = await allowed([...all].map(([path, handle]) => ({ path, handle })));
    const files = kept.filter((f) => !above.has(f.path) && !secretFiles.has(f.path));
    plugin.leftOut = secrets.filter((file) => !secretFiles.has(file) && !file.endsWith(".mcp.json"));

    const components = files.flatMap(({ path }) => {
      for (const folder of roots.skills) {
        const rest = path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : undefined;
        if (rest === "SKILL.md" && folder !== "skills") return [`skills/${folder.split("/").pop()}/SKILL.md`];
        if (rest !== undefined && /^[^/]+\/SKILL\.md$/.test(rest)) return [`skills/${rest}`];
      }
      for (const kind of ["agents", "commands"] as const) {
        for (const folder of roots[kind]) if (path.endsWith(".md") && (path === folder || path.startsWith(`${folder}/`))) return [`${kind}/${path.split("/").pop()}`];
      }
      return [];
    });
    const empty = emptyKind(components, plugin.hasHooks);
    if (empty) plugin.empty = empty;

    // Each skill keeps the skill limits, and the plugin its own.
    const bySkill = new Map<string, { path: string; handle: FileHandle }[]>();
    let total = 0;
    for (const file of files) {
      const { size } = await file.handle.getFile();
      total += size;
      if (size > IMPORT_LIMITS.fileBytes) plugin.problem = `${file.path} is over 1 MB.`;
      const skill = /^(.*\/)?[^/]+\//.exec(file.path)?.[0];
      if (skill && roots.skills.some((folder) => file.path.startsWith(`${folder}/`))) {
        const key = file.path.split("/").slice(0, 2).join("/");
        bySkill.set(key, [...(bySkill.get(key) ?? []), file]);
      }
    }
    for (const group of bySkill.values()) plugin.problem ??= await sizeProblem(group);
    if (total > IMPORT_LIMITS.pluginBytes) plugin.problem ??= "It is over 50 MB.";

    plugin.files = async () => {
      const out = await upload(files, "");
      const uploaded = manifest ? { ...manifest, ...(plugin.mcp ? { mcpServers: Object.fromEntries(Object.keys(servers).map((server) => [server, {}])) } : {}) } : undefined;
      const text = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
      return [...(uploaded ? [{ path: MANIFEST, data: text(uploaded) }] : []), ...(hooks ? [{ path: "hooks/hooks.json", data: text(hooks) }] : []), ...out];
    };
  } catch {
    plugin.problem = UNREADABLE;
  }
  return plugin;
}

async function scanPlugins(root: DirHandle): Promise<{ plugins: ScannedPlugin[]; services: ScannedService[] }> {
  const services: ScannedService[] = [];
  let installed: Record<string, Install[]> = {};
  let markets: Record<string, Marketplace> = {};
  let enabled: Record<string, unknown> = {};
  try {
    installed = ((await jsonAt(root, "plugins/installed_plugins.json"))?.plugins ?? {}) as Record<string, Install[]>;
    markets = ((await jsonAt(root, "plugins/known_marketplaces.json")) ?? {}) as Record<string, Marketplace>;
  } catch {
    return { plugins: [], services };
  }
  try {
    // Only which plugins are on: nothing else of settings.json is kept.
    enabled = ((await jsonAt(root, "settings.json"))?.enabledPlugins ?? {}) as Record<string, unknown>;
  } catch {
    enabled = {};
  }
  const plugins: ScannedPlugin[] = [];
  for (const [id, installs] of Object.entries(installed)) {
    if (!id.includes("@") || !Array.isArray(installs) || installs.length === 0) continue;
    plugins.push(await scanPlugin(root, id, installs, markets[id.slice(id.lastIndexOf("@") + 1)], enabled[id] === false, services));
  }
  return { plugins: plugins.sort((a, b) => a.name.localeCompare(b.name)), services };
}

// ---------------------------------------------------------------- project memories

/** The folder the project's session ran in, from the first line with one in the first 64 KB of its newest transcript. */
async function cwdOf(transcripts: { handle: FileHandle; modified: number }[]): Promise<string | undefined> {
  for (const { handle } of [...transcripts].sort((a, b) => b.modified - a.modified).slice(0, 2)) {
    let head: string;
    try {
      head = await read(handle, (file) => file.slice(0, TRANSCRIPT_BYTES).text());
    } catch {
      continue;
    }
    for (const line of head.split("\n")) {
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown } | null)?.cwd;
        if (typeof cwd === "string") return cwd;
      } catch {
        // A line cut off, or not JSON.
      }
    }
    return undefined;
  }
  return undefined;
}

/** Claude Code on Windows can name a folder with one case of the drive letter and record `cwd` with the other. */
const lowerDrive = (folder: string): string => folder.replace(/^[A-Z](?=--)/, (drive) => drive.toLowerCase());

async function scanProjects(root: DirHandle): Promise<ProjectRow[]> {
  const folder = await dirAt(root, ["projects"]);
  if (!folder) return [];
  const rows: ProjectRow[] = [];
  for (const [name, handle] of await children(folder)) {
    if (handle.kind !== "directory") continue;
    const memory = await dirAt(handle, ["memory"]);
    if (!memory) continue;
    const found = (await children(memory)).flatMap(([file, h]) => (h.kind === "file" && file.endsWith(".md") ? [{ file, handle: h }] : []));
    if (found.length === 0) continue;
    const row: ProjectRow = { folder: name, newest: 0, files: [] };
    try {
      // Only the names and times of the transcripts, then the start of the newest.
      const transcripts: { handle: FileHandle; modified: number }[] = [];
      for (const [file, h] of await children(handle)) {
        if (h.kind === "file" && file.endsWith(".jsonl")) transcripts.push({ handle: h, modified: (await h.getFile()).lastModified });
      }
      row.newest = Math.max(0, ...transcripts.map((t) => t.modified));
      const cwd = await cwdOf(transcripts);
      if (cwd !== undefined && lowerDrive(memoryFolderName(cwd)) === lowerDrive(name)) row.path = cwd;
      for (const { file, handle: h } of found) {
        const text = await readText(h);
        if (file === "MEMORY.md") row.index = text;
        else row.files.push({ name: file, text });
      }
    } catch {
      row.problem = CHANGED_WHILE_IMPORTING;
    }
    rows.push(row);
  }
  return rows.sort((a, b) => b.newest - a.newest);
}

/** The folder whose path ends in the repository's name, ignoring case. */
export function matchProject(projects: Pick<ProjectRow, "folder" | "path">[], repository: string | null): string | undefined {
  const repo = repository?.split("/").pop()?.toLowerCase();
  if (!repo) return undefined;
  return projects.find((p) => p.path?.replace(/[\\/]+$/, "").split(/[\\/]/).pop()?.toLowerCase() === repo)?.folder;
}

export async function scan(root: DirHandle): Promise<Manifest> {
  const names = new Set((await children(root)).map(([name]) => name));
  if (!["skills", "plugins", "projects", "rules", "CLAUDE.md"].some((name) => names.has(name))) throw new NotClaudeFolder();
  const [{ plugins, services }, skills, agents, commands, rules, projects] = [await scanPlugins(root), await scanSkills(root), await scanMarkdown(root, "agent"), await scanMarkdown(root, "command"), await scanRules(root), await scanProjects(root)];
  return { plugins, services, skills, agents, commands, rules, projects };
}
