import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { componentPaths, declaredPaths, excludedFiles, IMPORT_LIMITS, isSafeRelativePath, marketplaceArg, PLUGIN_NAME, type MarketplaceSource } from "@clots/ui-api-schemas";

/**
 * Fetches git plugins with Claude Code's own plugin CLI, which resolves each plugin's source, version and dependencies, in a
 * throwaway container made from the Clot image: no volume, no secret, no capability, a network of its own. What comes out is
 * untrusted (an `npm` source may have run code first): the export skips links, and the copy is built from it by the allow-list.
 */

export type FetchDocker = (args: string[], o?: { timeout?: number; maxBuffer?: number }) => Promise<{ stdout: string; stderr: string }>;

export interface FetchedPlugin {
  name: string;
  marketplace: string;
  files: Map<string, Buffer>;
  /** The plugin's entry in its marketplace, when it has one. */
  entry: unknown;
  version: string;
  /** The first plugin here that needs it, for a dependency. */
  requiredBy?: string;
  /** The plugins it needs. */
  dependencies: string[];
}

export type FetchResult = { ok: true; plugins: FetchedPlugin[] } | { ok: false; reason: string };

export interface FetchRequest {
  name: string;
  marketplace: string;
  source: MarketplaceSource;
}

export const fetchKey = (r: { name: string; marketplace: string }): string => `${r.name}@${r.marketplace}`;

const NETWORK = "clots-fetch";
const LABEL = "clots.fetch=1";
const EXEC_MS = 180_000;
const PLUGIN_HOME = "/home/clot/.claude/plugins";
const MANIFEST = ".claude-plugin/plugin.json";
/** The most one export hands back, before the copy's own limits. */
const EXPORT_BYTES = 60 * 1024 * 1024;

/**
 * Run in the fetch container as `node -e <script> <plugin folder> <path>...`: prints `F <path> <data>` (base64) for each
 * regular file at or under the paths, `B <path>` for one over 1 MB, then `END`. Links are skipped, and so is anything that
 * resolves outside the folder.
 */
export const EXPORT_SCRIPT = `
const fs = require("fs"), path = require("path");
const [root, ...wanted] = process.argv.slice(1);
const real = fs.realpathSync(root);
const skip = new Set([".git", "node_modules", "__pycache__", ".venv"]);
let total = 0, count = 0;
const out = [];
const inside = (p) => { try { const r = fs.realpathSync(p); return r === real || r.startsWith(real + path.sep); } catch { return false; } };
const visit = (rel) => {
  const full = path.join(real, rel);
  let st;
  try { st = fs.lstatSync(full); } catch { return; }
  if (st.isSymbolicLink() || !inside(full)) return;
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(full).sort()) if (!skip.has(name)) visit(rel + "/" + name);
    return;
  }
  if (!st.isFile()) return;
  if (++count > 5000) { process.stderr.write("too many files"); process.exit(4); }
  const name = Buffer.from(rel).toString("base64");
  if (st.size > ${IMPORT_LIMITS.fileBytes}) { out.push("B " + name); return; }
  total += st.size;
  if (total > ${EXPORT_BYTES}) { process.stderr.write("too large"); process.exit(4); }
  out.push("F " + name + " " + fs.readFileSync(full).toString("base64"));
};
for (const rel of wanted) visit(rel);
out.push("END", "");
process.stdout.write(out.join("\\n"));
`;

/** Reads what EXPORT_SCRIPT printed. Throws on output that stopped short. Paths that are not safe and relative are dropped. */
export function parseExport(out: string): { files: Map<string, Buffer>; tooBig: string[] } {
  const lines = out.split("\n").filter((line) => line !== "");
  if (lines.pop() !== "END") throw new Error("the export stopped short");
  const files = new Map<string, Buffer>();
  const tooBig: string[] = [];
  for (const line of lines) {
    const [op, name = "", data = ""] = line.split(" ");
    const file = Buffer.from(name, "base64").toString("utf8");
    if (!isSafeRelativePath(file)) continue;
    if (op === "F") files.set(file, Buffer.from(data, "base64"));
    else if (op === "B") tooBig.push(file);
  }
  return { files, tooBig };
}

const run = promisify(execFile);
const defaultDocker: FetchDocker = async (args, o) => run("docker", args, { timeout: o?.timeout ?? EXEC_MS, maxBuffer: o?.maxBuffer ?? 16 * 1024 * 1024 });

interface Listed {
  id: string;
  version: string;
  installPath: string;
}

interface ExecError {
  message?: string;
  stdout?: string;
  stderr?: string;
  killed?: boolean;
}

/** The install command's one JSON line. */
function installAnswer(stdout: string): { outcome?: string; pluginId?: string; message?: string } | undefined {
  try {
    return JSON.parse(stdout.trim().split("\n")[0] ?? "") as { outcome?: string; pluginId?: string; message?: string };
  } catch {
    return undefined;
  }
}

/** A short reason a person reads beside a row; the CLI's long text goes to the log. */
function shortReason(message: string): string {
  if (/no such container|is not running/i.test(message)) return "The fetch took too long";
  if (/cannot connect to the docker|docker daemon|dockerDesktop|error during connect/i.test(message)) return "Docker isn't responding.";
  if (/authentication failed|repository not found|could not read from remote|failed to clone/i.test(message)) return "The repository could not be downloaded. It may be private or no longer exist.";
  if (/not found in marketplace|plugin .{0,80}not found/i.test(message)) return "The marketplace no longer has this plugin.";
  if (/accept-command|runs? a command/i.test(message)) return "It is installed by running a command, which Clots do not allow.";
  if (/timed? ?out|ETIMEDOUT/i.test(message)) return "The fetch took too long";
  if (/could not resolve host|network is unreachable|ENOTFOUND|EAI_AGAIN/i.test(message)) return "The connection failed.";
  const first = message.split(/\r?\n/)[0]!.trim();
  return first === "" ? "The plugin could not be fetched." : first.slice(0, 160);
}

/** The dependency names a manifest or an entry lists: a name, `name@marketplace`, or `{ name, marketplace }`. */
function dependencyIds(value: unknown, marketplace: string): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const text = typeof item === "string" ? item : typeof (item as { name?: unknown } | null)?.name === "string" ? `${(item as { name: string }).name}${typeof (item as { marketplace?: unknown }).marketplace === "string" ? `@${(item as { marketplace: string }).marketplace}` : ""}` : undefined;
    if (text === undefined) return [];
    const [name, market = marketplace] = text.split("@");
    return [`${name}@${market}`];
  });
}

function json(data: Buffer | string | undefined): Record<string, unknown> | undefined {
  if (data === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(String(data).replace(/^﻿/, ""));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** A path the CLI names, accepted only under its plugin folder. */
const underPlugins = (p: unknown): p is string => typeof p === "string" && p.startsWith(`${PLUGIN_HOME}/`) && !p.split("/").includes("..");

/** The fetched dependencies still wanted: those reached from `main` without passing through one that is `kept` as it is, which has what it needs already. */
export function reachedFrom<T extends { plugin: FetchedPlugin }>(main: FetchedPlugin, dependencies: T[], kept: (plugin: FetchedPlugin) => boolean): T[] {
  const reached = new Set<string>();
  const queue = [main];
  while (queue.length > 0) {
    for (const name of queue.shift()!.dependencies) {
      const found = dependencies.find((d) => d.plugin.name === name);
      if (found === undefined || reached.has(name) || kept(found.plugin)) continue;
      reached.add(name);
      queue.push(found.plugin);
    }
  }
  return dependencies.filter((d) => reached.has(d.plugin.name));
}

export class PluginFetcher {
  private docker: FetchDocker;
  private queue: Promise<unknown> = Promise.resolve();
  /** What the fetch under way is for; a row of an import that waits on an update check says so. */
  running: "import" | "update" | undefined;

  constructor(private d: { image(): string; docker?: FetchDocker; log?(line: string): void }) {
    this.docker = d.docker ?? defaultDocker;
  }

  private log(line: string): void {
    (this.d.log ?? console.warn)(line);
  }

  /** Fetches each request, the requests of one marketplace source in one container. One container at a time, whoever asks. */
  fetch(requests: FetchRequest[], purpose: "import" | "update" = "import"): Promise<Map<string, FetchResult>> {
    const result = this.queue.then(async () => {
      this.running = purpose;
      const groups = new Map<string, FetchRequest[]>();
      for (const request of requests) {
        const key = marketplaceArg(request.source);
        groups.set(key, [...(groups.get(key) ?? []), request]);
      }
      const results = new Map<string, FetchResult>();
      try {
        for (const [source, group] of groups) await this.group(source, group, results);
      } finally {
        this.running = undefined;
      }
      return results;
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Removes fetch containers a daemon that stopped mid-fetch left behind. */
  async removeLeftovers(): Promise<void> {
    try {
      const ids = (await this.docker(["ps", "-aq", "--filter", `label=${LABEL}`])).stdout.split(/\s+/).filter(Boolean);
      if (ids.length > 0) await this.docker(["rm", "-f", ...ids]);
    } catch (error) {
      this.log(`[import] removing old fetch containers failed: ${(error as Error).message}`);
    }
  }

  private async start(plugins: number): Promise<string> {
    await this.docker(["network", "inspect", NETWORK]).catch(() => this.docker(["network", "create", NETWORK]));
    // Long enough for every step to use its whole time limit, at most an hour: a container left by a stopped daemon ends itself.
    const seconds = Math.min(3600, 180 * (2 + 3 * plugins));
    const { stdout } = await this.docker(["run", "-d", "--rm", "--label", LABEL, "--network", NETWORK, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "1g", "--pids-limit", "256", "-e", "GIT_TERMINAL_PROMPT=0", this.d.image(), "sleep", String(seconds)]);
    return stdout.trim();
  }

  private failure(label: string, error: unknown): FetchResult {
    const e = error as ExecError;
    const text = [installAnswer(e.stdout ?? "")?.message, e.stderr, e.message].find((t) => typeof t === "string" && t.trim() !== "") ?? "";
    this.log(`[import] fetching ${label} failed: ${text}`);
    return { ok: false, reason: e.killed ? "The fetch took too long" : shortReason(text) };
  }

  private async group(source: string, group: FetchRequest[], results: Map<string, FetchResult>): Promise<void> {
    let container: string | undefined;
    try {
      container = await this.start(group.length);
      const ok: FetchRequest[] = [];
      for (const request of group) {
        const key = fetchKey(request);
        if (!PLUGIN_NAME.test(request.name)) {
          results.set(key, { ok: false, reason: "That plugin name is not allowed." });
          continue;
        }
        try {
          const { stdout } = await this.docker(["exec", container, "claude", "plugin", "install", request.name, "--marketplace", source, "--json"], { timeout: EXEC_MS });
          const answer = installAnswer(stdout);
          if (answer?.outcome !== "ok" || answer.pluginId === undefined) results.set(key, this.failure(key, { stdout }));
          else if (answer.pluginId !== key) {
            results.set(key, { ok: false, reason: `Its marketplace is now called ${answer.pluginId.split("@")[1] ?? "something else"}.` });
          } else ok.push(request);
        } catch (error) {
          results.set(key, this.failure(key, error));
        }
      }
      if (ok.length > 0) await this.collect(container, ok, results);
    } catch (error) {
      for (const request of group) if (!results.has(fetchKey(request))) results.set(fetchKey(request), this.failure(fetchKey(request), error));
    } finally {
      if (container) await this.docker(["rm", "-f", container]).catch(() => undefined);
    }
  }

  private async cat(container: string, file: string): Promise<Record<string, unknown> | undefined> {
    return this.docker(["exec", container, "cat", file]).then(
      (r) => json(r.stdout),
      () => undefined,
    );
  }

  /** Reads each installed plugin that was asked for, and what it needs, out of the container. */
  private async collect(container: string, requests: FetchRequest[], results: Map<string, FetchResult>): Promise<void> {
    const { stdout } = await this.docker(["exec", container, "claude", "plugin", "list", "--json"]);
    const listed = new Map((JSON.parse(stdout) as Listed[]).filter((p) => !p.id.endsWith("@builtin")).map((p) => [p.id, p]));
    const known = await this.cat(container, `${PLUGIN_HOME}/known_marketplaces.json`);
    const markets = new Map<string, Record<string, unknown> | undefined>();
    const entryOf = async (id: string): Promise<unknown> => {
      const [name, market] = id.split("@") as [string, string];
      if (!markets.has(market)) {
        const stated = (known?.[market] as { installLocation?: unknown } | undefined)?.installLocation;
        const location = underPlugins(stated) ? stated : PLUGIN_NAME.test(market) ? `${PLUGIN_HOME}/marketplaces/${market}` : undefined;
        markets.set(market, location === undefined ? undefined : await this.cat(container, `${location}/.claude-plugin/marketplace.json`));
      }
      const entries = markets.get(market)?.plugins;
      return Array.isArray(entries) ? entries.find((e) => (e as { name?: unknown } | null)?.name === name) : undefined;
    };

    const exported = new Map<string, FetchedPlugin>();
    /** What each needs, by `name@marketplace`. */
    const needs = new Map<string, string[]>();
    const load = async (id: string): Promise<FetchedPlugin> => {
      const done = exported.get(id);
      if (done) return done;
      const info = listed.get(id);
      const [name, marketplace] = id.split("@") as [string, string];
      if (!info || !underPlugins(info.installPath) || !PLUGIN_NAME.test(name)) throw new Error(`${name} was not installed`);
      const entry = await entryOf(id);
      const files = await this.export(container, info.installPath, entry);
      const manifest = json(files.get(MANIFEST));
      const dependencies = [...new Set([...dependencyIds(manifest?.dependencies, marketplace), ...dependencyIds((entry as { dependencies?: unknown } | undefined)?.dependencies, marketplace)])].filter((d) => d !== id && listed.has(d));
      const plugin: FetchedPlugin = { name, marketplace, files, entry, version: String(info.version ?? ""), dependencies: dependencies.map((d) => d.split("@")[0]!) };
      exported.set(id, plugin);
      needs.set(id, dependencies);
      return plugin;
    };

    for (const request of requests) {
      const key = fetchKey(request);
      try {
        const out: FetchedPlugin[] = [await load(key)];
        // What it needs, and what those need.
        for (let i = 0; i < out.length; i++) {
          const parent = out[i]!;
          for (const id of needs.get(fetchKey(parent)) ?? []) {
            const name = id.split("@")[0]!;
            const taken = out.find((p) => p.name.toLowerCase() === name.toLowerCase());
            // Plugins are kept by name, so one name cannot stand for two.
            if (taken !== undefined && fetchKey(taken) !== id) throw new Error(`It needs two plugins named ${name}.`);
            if (taken === undefined) out.push({ ...(await load(id)), requiredBy: parent.name });
          }
        }
        results.set(key, { ok: true, plugins: out });
      } catch (error) {
        results.set(key, this.failure(key, error));
      }
    }
  }

  /** A plugin's manifest files first, then the folders its skills, agents and commands come from, one at a time. */
  private async export(container: string, root: string, entry: unknown): Promise<Map<string, Buffer>> {
    const files = new Map<string, Buffer>();
    const tooBig: string[] = [];
    const take = async (paths: string[]) => {
      if (paths.length === 0) return;
      const { stdout } = await this.docker(["exec", container, "node", "-e", EXPORT_SCRIPT, root, ...paths], { timeout: EXEC_MS, maxBuffer: Math.ceil(EXPORT_BYTES * 1.5) });
      const got = parseExport(stdout);
      for (const [file, data] of got.files) files.set(file, data);
      tooBig.push(...got.tooBig);
    };
    await take([MANIFEST, ".mcp.json", "hooks/hooks.json", ".gitignore"]);
    const manifest = json(files.get(MANIFEST));
    const declared = (key: "mcpServers" | "hooks") => [...declaredPaths(manifest?.[key]), ...declaredPaths((entry as Record<string, unknown> | undefined)?.[key])];
    await take([...declared("mcpServers"), ...declared("hooks")]);
    const roots = componentPaths(manifest, entry);
    const all = [...new Set([...roots.skills, ...roots.agents, ...roots.commands])];
    // A .gitignore above a declared folder applies to it too.
    await take([...new Set(all.flatMap((p) => p.split("/").slice(0, -1).map((_, i, parts) => `${parts.slice(0, i + 1).join("/")}/.gitignore`)))]);
    for (const folder of all) await take([folder]);
    // A file too large is a refusal only where it would be part of the copy: not a secret, an ignored file or one outside the folders.
    const listed = [...files].map(([file, data]) => ({ path: file, ...(file === ".gitignore" || file.endsWith("/.gitignore") ? { text: data.toString("utf8") } : {}) }));
    const kept = new Set(excludedFiles([...listed, ...tooBig.map((path) => ({ path }))]).kept);
    const big = tooBig.find((file) => kept.has(file) && all.some((folder) => file === folder || file.startsWith(`${folder}/`)));
    if (big !== undefined) throw new Error(`${big} is over 1 MB.`);
    return files;
  }
}
