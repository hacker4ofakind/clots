import ignore, { type Ignore } from "ignore";
import { z } from "zod";

/**
 * What importing a Claude Code setup (onboarding stage 2) needs on both sides: the browser's scanner and the daemon.
 * Nothing here reads a file or the network, so one rule is checked the same way in both places.
 */

// ---------------------------------------------------------------- limits

export const IMPORT_LIMITS = {
  /** One skill folder. */
  skillBytes: 5 * 1024 * 1024,
  skillFiles: 500,
  /** One file. */
  fileBytes: 1024 * 1024,
  /** One upload request, encoded. */
  requestBytes: 4 * 1024 * 1024,
  /** All uploads waiting on the daemon. */
  stagingBytes: 200 * 1024 * 1024,
  /** All imported rules together. */
  rulesBytes: 40 * 1024,
  /** One fetched or uploaded plugin, in all. */
  pluginBytes: 50 * 1024 * 1024,
  /** The body of `POST /import`. */
  importBytes: 20 * 1024 * 1024,
  /** The web proxy's and the import routes' request bodies. */
  bodyBytes: 26 * 1024 * 1024,
} as const;

// ---------------------------------------------------------------- names and paths

/** Claude Code's folder name for a directory's project data: trailing separators dropped, then every other character than a letter or digit becomes "-". */
export function memoryFolderName(path: string): string {
  return path.replace(/[\\/]+$/, "").replace(/[^A-Za-z0-9]/g, "-");
}

export const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** `clots` is the daemon's own plugin, and `imported` and `imported-<clot>` hold the loose skills, agents and commands. */
export function isReservedPluginName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "clots" || lower === "imported" || lower.startsWith("imported-");
}

/** Row keys and import ids: they name folders only through this pattern. */
export const IMPORT_KEY = /^[a-z0-9-]{1,64}$/;

/** A version shown and written into a plugin.json; anything else is replaced by the copy's hash. */
export const PLUGIN_VERSION = /^[A-Za-z0-9.+_-]{1,40}$/;

/**
 * A relative path that means the same on every host: `/`-separated, no empty, `.` or `..` segment, no leading `/`, drive letter,
 * backslash, control character or `:`, and no segment ending in a dot or space (the daemon's host may be Windows).
 */
export function isSafeRelativePath(path: string): boolean {
  if (path === "" || path.length > 1024) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\\:\u0000-\u001f\u007f]/.test(path)) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !/[. ]$/.test(part));
}

// ---------------------------------------------------------------- files left out

const SKIPPED_FOLDERS = new Set([".git", "node_modules", "__pycache__", ".venv"]);
const SKIPPED_FILES = new Set([".ds_store", "thumbs.db"]);

/** Whether a file usually holds secrets, by its name. */
function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === ".env") return true;
  if (lower.startsWith(".env.")) return !/\.(example|sample|template)$/.test(lower);
  if (lower.endsWith(".pem") || lower.endsWith(".key")) return true;
  if (lower.startsWith("id_rsa") || lower.startsWith("id_ed25519")) return true;
  return lower === ".credentials.json" || lower === ".mcp.json";
}

/**
 * Which files of one skill or plugin folder are never uploaded or copied: version-control and dependency folders, system files,
 * files that usually hold secrets, and whatever a `.gitignore` inside the folder ignores. `text` is given for the `.gitignore`
 * files. Paths are relative to the folder, `/`-separated. `secrets` lists the secret files left out, which a row names.
 */
export function excludedFiles(files: { path: string; text?: string }[]): { kept: string[]; secrets: string[] } {
  const rules = new Map<string, Ignore>();
  for (const file of files) {
    const parts = file.path.split("/");
    if (parts[parts.length - 1] !== ".gitignore" || file.text === undefined) continue;
    rules.set(parts.slice(0, -1).join("/"), ignore().add(file.text));
  }
  // Whether the folder or file at `parts` is ignored by the rules of the folders above it, the deeper ones deciding last.
  const ignored = (parts: string[], folder: boolean): boolean => {
    let out = false;
    for (let depth = 0; depth < parts.length; depth++) {
      const own = rules.get(parts.slice(0, depth).join("/"));
      if (!own) continue;
      const result = own.test(parts.slice(depth).join("/") + (folder ? "/" : ""));
      if (result.ignored) out = true;
      else if (result.unignored) out = false;
    }
    return out;
  };
  const kept: string[] = [];
  const secrets: string[] = [];
  for (const { path } of files) {
    const parts = path.split("/");
    const name = parts[parts.length - 1]!;
    if (parts.some((part) => SKIPPED_FOLDERS.has(part)) || SKIPPED_FILES.has(name.toLowerCase())) continue;
    if (isSecretName(name)) {
      secrets.push(path);
      continue;
    }
    // A file under an ignored folder cannot be brought back by a later rule, as in git.
    if (parts.some((_, i) => ignored(parts.slice(0, i + 1), i < parts.length - 1))) continue;
    kept.push(path);
  }
  return { kept, secrets };
}

// ---------------------------------------------------------------- marketplace sources

const REF = /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}$/;
const GITHUB_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;

/** An `https://` git URL that carries no user name, password, query or fragment, so no token reaches a container or the database. */
export function isGitUrl(url: string): boolean {
  if (!/^https:\/\/[^\s?#@]+$/.test(url) || url.length > 500) return false;
  try {
    const parsed = new URL(url);
    return parsed.username === "" && parsed.password === "" && parsed.hostname !== "";
  } catch {
    return false;
  }
}

export const marketplaceSourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("github"), repo: z.string().regex(GITHUB_REPO), ref: z.string().regex(REF).optional() }),
  z.object({ type: z.literal("git"), url: z.string().refine(isGitUrl, "Only an https git address without a user name is accepted."), ref: z.string().regex(REF).optional() }),
]);
export type MarketplaceSource = z.infer<typeof marketplaceSourceSchema>;

/** The source as one string: what the CLI's `--marketplace` takes (`#ref` appended), and what a row shows without it. */
export function marketplaceArg(source: MarketplaceSource): string {
  const base = source.type === "github" ? source.repo : source.url;
  return source.ref === undefined ? base : `${base}#${source.ref}`;
}

// ---------------------------------------------------------------- what a plugin declares

const asRecord = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);

/** A manifest's path field: a string or an array of strings; anything else (an inline object) names no path. */
export function declaredPaths(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value])
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.replace(/^(\.\/)+/, "").replace(/\/+$/, ""))
    .filter(isSafeRelativePath);
}

/** The folders and files a plugin's skills, agents and commands come from: the default folders, then what its manifest and marketplace entry name. */
export function componentPaths(manifest: unknown, entry: unknown): { skills: string[]; agents: string[]; commands: string[] } {
  const of = (kind: "skills" | "agents" | "commands") => [...new Set([kind, ...declaredPaths(asRecord(manifest)?.[kind]), ...declaredPaths(asRecord(entry)?.[kind])])];
  return { skills: of("skills"), agents: of("agents"), commands: of("commands") };
}

/**
 * The hook events and MCP server names a plugin declares, wherever it declares them: inline in its manifest or marketplace entry,
 * in `hooks.json` or `.mcp.json` files (the default ones and those the manifest names), or in a skill's, agent's or command's
 * frontmatter. The copy carries none of them; an update that adds one is asked about.
 */
export function declaredFeatures(files: { manifest?: unknown; entry?: unknown; mcpJson?: unknown[]; hooksJson?: unknown[]; frontmatters?: unknown[] }): { hooks: string[]; mcp: string[] } {
  const hooks = new Set<string>();
  const mcp = new Set<string>();
  const hooksOf = (value: unknown) => {
    for (const item of Array.isArray(value) ? value : [value]) {
      const record = asRecord(item);
      if (!record) continue;
      for (const event of Object.keys(asRecord(record.hooks) ?? record)) if (event !== "description") hooks.add(event);
    }
  };
  const mcpOf = (value: unknown) => {
    for (const item of Array.isArray(value) ? value : [value]) {
      const record = asRecord(item);
      if (!record) continue;
      for (const name of Object.keys(asRecord(record.mcpServers) ?? record)) mcp.add(name);
    }
  };
  for (const source of [asRecord(files.manifest), asRecord(files.entry)]) {
    if (!source) continue;
    hooksOf(source.hooks);
    mcpOf(source.mcpServers);
  }
  for (const json of files.hooksJson ?? []) hooksOf(json);
  for (const json of files.mcpJson ?? []) mcpOf(json);
  for (const front of files.frontmatters ?? []) {
    const record = asRecord(front);
    if (!record) continue;
    hooksOf(record.hooks);
    // A frontmatter's list of server names, or the servers themselves.
    for (const server of Array.isArray(record.mcpServers) ? record.mcpServers : [record.mcpServers]) {
      if (typeof server === "string") mcp.add(server);
      else mcpOf(server);
    }
  }
  return { hooks: [...hooks].sort(), mcp: [...mcp].sort() };
}

// ---------------------------------------------------------------- empty plugins

export const EMPTY_REASONS = {
  "only-hooks": "Nothing to import: it only has hooks",
  nothing: "Nothing to import: it has no skills, agents or commands",
} as const;

/** Whether a path, as a copy holds it, is a skill, an agent or a command. */
export function isComponentFile(path: string): boolean {
  return /^skills\/[^/]+\/SKILL\.md$/.test(path) || /^(agents|commands)\/.+\.md$/.test(path);
}

/** Why a plugin of these files has nothing to import, if it has nothing. `hasHooks` says whether it declares hooks. */
export function emptyKind(paths: string[], hasHooks: boolean): "only-hooks" | "nothing" | undefined {
  if (paths.some(isComponentFile)) return undefined;
  return hasHooks ? "only-hooks" : "nothing";
}

export function emptyReason(paths: string[], hasHooks: boolean): string | undefined {
  const kind = emptyKind(paths, hasHooks);
  return kind === undefined ? undefined : EMPTY_REASONS[kind];
}

// ---------------------------------------------------------------- MCP servers from a plugin

/** A server name Clots accept (`^[a-z0-9][a-z0-9-]*$`), from a plugin's. */
export function mcpServerName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug === "" ? "server" : slug;
}

export const serviceServerSchema = z.object({
  name: z.string().min(1).max(100),
  url: z.string().max(2000).optional(),
  transport: z.enum(["http", "sse"]).optional(),
  command: z.string().max(500).optional(),
  args: z.array(z.string().max(2000)).max(100),
  /** Values are templates holding `{{secretId}}` placeholders; the values themselves travel beside, in `secrets`. */
  headers: z.record(z.string().max(200), z.string().max(4000)),
  env: z.record(z.string().max(200), z.string().max(4000)),
});
export type ServiceServer = z.infer<typeof serviceServerSchema>;

/** Environment names that change what a command runs, compared in upper case (Windows ignores case). */
const REFUSED_ENV = /^(PATH|HOME|NODE_OPTIONS|NODE_PATH|BASH_ENV|LD_.*|DYLD_.*|PYTHON.*|NPM_CONFIG_.*|DOCKER_.*)$/;
/** More that only a command server is refused: they move where it reads from or where it connects. */
const REFUSED_COMMAND_ENV = /^(USERPROFILE|APPDATA|XDG_.*|.*_PROXY)$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HOST_VARIABLE = /\$\{?(HOME|PWD|USER|CLAUDE_PLUGIN_ROOT)\b|\{\{(HOME|PWD|USER|CLAUDE_PLUGIN_ROOT)\}\}|%(HOME|PWD|USER|USERPROFILE)%/;
const SECRET_NAME = /(api[-_]?key|token|secret|passw(or)?d|credential|auth|(^|[-_])key$|(^|[-_])pat$)/i;
const SECRET_PREFIX = /(^|[^A-Za-z0-9])(sk-[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9]{6,}|github_pat_[A-Za-z0-9_]{6,}|xox[a-z]-[A-Za-z0-9-]{6,}|eyJ[A-Za-z0-9_-]{10,})/;
const SCRIPT_FILE = /\.(js|mjs|cjs|ts|py|sh|rb|ps1)$/i;

/** A long run of letters and digits that no word or name looks like: a key put into a path. */
function looksRandom(segment: string): boolean {
  return segment.length >= 24 && /^[A-Za-z0-9_\-=+.~]+$/.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment) && !/^[a-z]+([-_.][a-z0-9]{1,12})+$/.test(segment);
}

function looksSecret(text: string): boolean {
  return SECRET_PREFIX.test(text) || /\bbearer\s+\S|authorization\s*[:=]/i.test(text);
}

/** Why an argument holds something secret, given the one after it. */
function secretArgument(arg: string, next: string | undefined): boolean {
  if (looksSecret(arg)) return true;
  const flag = /^--?([A-Za-z0-9_-]+)(=(.*))?$/.exec(arg);
  if (flag && SECRET_NAME.test(flag[1]!)) return (flag[3] ?? (next !== undefined && !next.startsWith("-") ? next : "")) !== "";
  const pair = /^([A-Za-z_][A-Za-z0-9_-]*)=(.+)$/.exec(arg);
  if (pair && SECRET_NAME.test(pair[1]!)) return true;
  if (/^https?:\/\//i.test(arg)) return secretUrl(arg);
  return arg.split("/").some(looksRandom);
}

function secretUrl(url: string): boolean {
  if (looksSecret(url)) return true;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return /\/\/[^/]*@/.test(url);
  }
  if (parsed.username !== "" || parsed.password !== "") return true;
  for (const [name, value] of parsed.searchParams) if ((SECRET_NAME.test(name) && value !== "") || looksRandom(value)) return true;
  return parsed.pathname.split("/").some(looksRandom);
}

const isLoopbackHost = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");

const relativeFile = (word: string) => /^\.\.?([\\/]|$)/.test(word) || (SCRIPT_FILE.test(word) && !/^([-@/]|[A-Za-z]:|[a-z]+:\/\/)/.test(word));

/**
 * Why a plugin's MCP server cannot be set up, as its row says it, or undefined when it can. `takenNames` are the configured
 * servers' names; `values` are the secrets' values, looked at only for references to the user's computer.
 */
export function serviceProblem(server: ServiceServer, takenNames: Iterable<string>, values?: Record<string, string>): string | undefined {
  const name = mcpServerName(server.name);
  if (new Set(takenNames).has(name)) return `A server named ${name} is already configured.`;
  if (server.transport === "sse") return "It uses the sse transport, which Clots do not support.";
  if (!server.url && !server.command) return "It has neither a URL nor a command.";
  const shown = [server.command ?? "", ...server.args, server.url ?? ""];
  const all = [...shown, ...Object.values(server.headers), ...Object.values(server.env), ...Object.values(values ?? {})];
  if (all.some((text) => HOST_VARIABLE.test(text)) || shown.some((text) => text.includes("${"))) return "It refers to a plugin file or a variable from your computer.";
  for (const key of Object.keys(server.env)) {
    if (!ENV_NAME.test(key)) return "It sets an environment variable with a name Clots do not accept.";
    const upper = key.toUpperCase();
    if (REFUSED_ENV.test(upper) || (server.command !== undefined && REFUSED_COMMAND_ENV.test(upper))) return `It sets ${key}, which changes what runs.`;
  }
  if (server.command !== undefined) {
    if (/(^|[\\/])docker(\.exe)?$/i.test(server.command)) return "It starts Docker, which is not available in its container.";
    if (relativeFile(server.command) || (/[\\/]/.test(server.command) && !/^(\/|[A-Za-z]:)/.test(server.command)) || server.args.some(relativeFile)) return "It names a relative file, which is not brought over.";
  }
  if (server.url !== undefined) {
    let url: URL;
    try {
      url = new URL(server.url);
    } catch {
      return "Its URL cannot be read.";
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return "Its URL is not a web address.";
    if (url.protocol === "http:" && Object.keys(server.headers).length > 0 && !isLoopbackHost(url.hostname)) return "It would send a header over plain http to another machine.";
    if (secretUrl(server.url)) return "Its URL holds something that looks like a secret.";
  }
  if (server.command !== undefined && (secretArgument(server.command, undefined) || server.args.some((arg, i) => secretArgument(arg, server.args[i + 1])))) return "An argument holds something that looks like a secret.";
  return undefined;
}

// ---------------------------------------------------------------- the import

const key = z.string().regex(IMPORT_KEY);
const scopeClot = z.string().min(1).max(80).nullable();
const looseName = z.string().max(200).refine(isSafeRelativePath, "That name is not allowed.");
const singleName = looseName.refine((name) => !name.includes("/"), "That name is not allowed.");
const textUpTo = (bytes: number) => z.string().max(bytes);

export const importItemSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("git-plugin"), key, name: z.string().min(1).max(100), marketplace: z.string().min(1).max(100), source: marketplaceSourceSchema, clot: scopeClot }),
  z.object({ kind: z.literal("snapshot-plugin"), key, name: z.string().min(1).max(100), marketplace: z.string().min(1).max(100), clot: scopeClot }),
  z.object({ kind: z.literal("skill"), key, name: singleName, clot: scopeClot }),
  z.object({ kind: z.literal("agent"), key, name: singleName, clot: scopeClot }),
  z.object({ kind: z.literal("command"), key, name: looseName, clot: scopeClot }),
  z.object({ kind: z.literal("rule"), key, path: z.string().max(300).refine(isSafeRelativePath, "That path is not allowed."), text: textUpTo(IMPORT_LIMITS.fileBytes) }),
  z.object({
    kind: z.literal("memory"),
    key,
    clot: z.string().min(1).max(80),
    folder: z.string().max(300),
    files: z.array(z.object({ name: singleName, text: textUpTo(IMPORT_LIMITS.fileBytes) })).max(1000),
    index: textUpTo(IMPORT_LIMITS.fileBytes).optional(),
  }),
]);
/** One thing to import. `clot: null` means All Clots. */
export type ImportItem = z.infer<typeof importItemSchema>;

export const importFilesBodySchema = z.object({
  importId: key,
  key,
  files: z
    .array(z.object({ path: z.string().max(1024).refine(isSafeRelativePath, "That path is not allowed."), data: z.string().max(IMPORT_LIMITS.requestBytes).regex(/^[A-Za-z0-9+/]*={0,2}$/) }))
    .min(1)
    .max(IMPORT_LIMITS.skillFiles),
});
export type ImportFilesBody = z.infer<typeof importFilesBodySchema>;

export const importBodySchema = z.object({
  importId: key,
  /** Where the summary is posted. */
  clot: z.string().min(1).max(80),
  items: z.array(importItemSchema).min(1).max(1000),
});
export type ImportBody = z.infer<typeof importBodySchema>;

export const importRowStateSchema = z.object({
  key: z.string(),
  name: z.string(),
  state: z.enum(["pending", "working", "done", "failed"]),
  reason: z.string().optional(),
  /** A git plugin whose fetch failed: its picked files can be uploaded instead. */
  canUpload: z.boolean().optional(),
});
export type ImportRowState = z.infer<typeof importRowStateSchema>;
export const importStatusSchema = z.object({ state: z.enum(["running", "done"]), rows: z.array(importRowStateSchema) });
export type ImportStatus = z.infer<typeof importStatusSchema>;

export const PLUGIN_SCOPES = ["clot", "all"] as const;

export const pluginViewSchema = z.object({
  name: z.string(),
  scope: z.enum(PLUGIN_SCOPES),
  clot: z.string().optional(),
  kind: z.enum(["git", "snapshot"]),
  /** The marketplace's repository, or "Uploaded". */
  origin: z.string(),
  version: z.string().optional(),
  checkedAt: z.number().optional(),
  checkError: z.string().optional(),
  /** The plugins that need it as a dependency: it cannot be removed while any does. */
  requiredBy: z.array(z.string()).optional(),
  /** The dependencies that go with it when it is removed. */
  removes: z.array(z.string()).optional(),
  /** Containers its copy could not be put into. */
  syncErrors: z.array(z.object({ clot: z.string(), reason: z.string() })).optional(),
  /** A newer version that adds hooks or MCP servers, waiting for a yes. */
  held: z.object({ version: z.string() }).optional(),
  /** The marketplace it is from, for telling the same plugin from another of its name. */
  marketplace: z.string().optional(),
});
export type PluginView = z.infer<typeof pluginViewSchema>;
export const pluginsResponseSchema = z.object({ plugins: z.array(pluginViewSchema) });
export type PluginsResponse = z.infer<typeof pluginsResponseSchema>;

export const ruleViewSchema = z.object({ path: z.string(), firstLine: z.string() });
export type RuleView = z.infer<typeof ruleViewSchema>;
export const rulesResponseSchema = z.object({ rules: z.array(ruleViewSchema) });
export type RulesResponse = z.infer<typeof rulesResponseSchema>;

// ---------------------------------------------------------------- services (MCP servers of plugins)

export const serviceMatchBodySchema = z.object({
  servers: z.array(z.object({ id: z.string().min(1).max(200), name: z.string().max(100), plugin: z.string().max(100), url: z.string().max(2000).optional() })).max(200),
});
export type ServiceMatchBody = z.infer<typeof serviceMatchBodySchema>;

export const serviceMatchSchema = z.object({ slug: z.string(), name: z.string() });
export type ServiceMatch = z.infer<typeof serviceMatchSchema>;

/** `composio: false` without a Composio key: its catalogue cannot be searched, so nothing is matched. */
export const serviceMatchResponseSchema = z.object({ composio: z.boolean(), matches: z.record(z.string(), serviceMatchSchema), configured: z.array(z.string()) });
export type ServiceMatchResponse = z.infer<typeof serviceMatchResponseSchema>;

export const serviceMcpBodySchema = z.object({
  server: serviceServerSchema,
  /** Each `{{id}}` place's value. Sent once; written to `.env` and nowhere else. */
  secrets: z.record(z.string().max(200), z.string().max(8000)),
  clot: scopeClot,
});
export type ServiceMcpBody = z.infer<typeof serviceMcpBodySchema>;

export const SERVICE_STATES = ["connected", "starting", "needs login", "failing", "not connected"] as const;
export const serviceMcpResultSchema = z.object({ ok: z.literal(true), name: z.string(), oauth: z.boolean(), status: z.enum(SERVICE_STATES), reason: z.string().optional() });
export type ServiceMcpResult = z.infer<typeof serviceMcpResultSchema>;
