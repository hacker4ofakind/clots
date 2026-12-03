import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IMPORT_LIMITS, isReservedPluginName, isSafeRelativePath, PLUGIN_NAME, type MarketplaceSource } from "@clots/ui-api-schemas";
import type Database from "better-sqlite3";
import { slugOf } from "../clot-name.js";
import { buildPlugin, HASH_FILE, type ComponentType } from "./plugin-copy.js";

/**
 * What was imported from the user's Claude Code setup: the plugin copies on disk with their rows, the loose skills, agents and
 * commands (held in a daemon-made plugin for each scope), the rules every Clot gets and what project memories each Clot was given.
 */
export const IMPORT_SCHEMA = `
CREATE TABLE IF NOT EXISTS imported_plugins (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  clot TEXT,
  kind TEXT NOT NULL,
  marketplace TEXT,
  source TEXT,
  version TEXT NOT NULL,
  hash TEXT NOT NULL,
  features TEXT NOT NULL,
  explicit INTEGER NOT NULL,
  checked_at INTEGER,
  check_error TEXT,
  held TEXT
);
CREATE TABLE IF NOT EXISTS plugin_deps (plugin TEXT NOT NULL, dependency TEXT NOT NULL, PRIMARY KEY (plugin, dependency));
CREATE TABLE IF NOT EXISTS imported_items (
  clot TEXT,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  description TEXT NOT NULL,
  PRIMARY KEY (type, name)
);
CREATE TABLE IF NOT EXISTS imported_rules (path TEXT PRIMARY KEY, text TEXT NOT NULL, imported_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS imported_memories (clot TEXT NOT NULL, file TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (clot, file, sha256));
`;

export type PluginKind = "git" | "snapshot";
export interface Features {
  hooks: string[];
  mcp: string[];
}
/** A newer copy that adds hooks or MCP servers, waiting in `data/plugins-held/<name>/` for a yes. */
export interface HeldUpdate {
  version: string;
  hash: string;
  /** The installed copy's hash when it was held: it is applied only over that one. */
  baseHash: string;
  features: Features;
  /** Whether the ask was opened. */
  asked: boolean;
}

export interface PluginRow {
  name: string;
  /** The Clot it was imported for; null for all. A dependency's own, when the user did not import it, counts for nothing. */
  clot: string | null;
  kind: PluginKind;
  marketplace: string | null;
  source: MarketplaceSource | null;
  version: string;
  hash: string;
  features: Features;
  /** The user imported it, as opposed to another plugin needing it. */
  explicit: boolean;
  checkedAt: number | null;
  checkError: string | null;
  held: HeldUpdate | null;
}

export type PluginPut = Omit<PluginRow, "checkedAt" | "checkError" | "held"> & { checkedAt?: number };

export interface LooseItem {
  clot: string | null;
  type: ComponentType;
  name: string;
  description: string;
}

export interface RuleRow {
  path: string;
  text: string;
  importedAt: number;
}

/** A plugin a Clot's container should hold: where its copy is and its hash. */
export interface Wanted {
  name: string;
  dir: string;
  hash: string;
}

/** The daemon-made plugin of a scope's loose items. */
export const loosePluginName = (clot: string | null): string => (clot === null ? "imported" : `imported-${slugOf(clot)}`);

const itemPrefix = (type: ComponentType, name: string): string => (type === "skill" ? `skills/${name}/` : `${type}s/${name}.md`);
const isItemFile = (file: string, type: ComponentType, name: string): boolean => (type === "skill" ? file.startsWith(itemPrefix(type, name)) : file === itemPrefix(type, name));
const MANIFEST = ".claude-plugin/plugin.json";

function toRow(r: any): PluginRow {
  return {
    name: r.name,
    clot: r.clot,
    kind: r.kind,
    marketplace: r.marketplace,
    source: r.source === null ? null : (JSON.parse(r.source) as MarketplaceSource),
    version: r.version,
    hash: r.hash,
    features: JSON.parse(r.features) as Features,
    explicit: r.explicit === 1,
    checkedAt: r.checked_at,
    checkError: r.check_error,
    held: r.held === null ? null : (JSON.parse(r.held) as HeldUpdate),
  };
}

export class ImportStore {
  private changes = 1;
  readonly pluginsDir: string;
  private heldDir: string;

  constructor(
    private db: Database.Database,
    dataDir: string | undefined,
    private now: () => number = () => Date.now(),
  ) {
    // Without a folder (an in-memory store), one in the system's temporary folder, made only if something is written.
    const root = path.resolve(dataDir ?? path.join(os.tmpdir(), `clots-imports-${randomBytes(6).toString("hex")}`));
    this.pluginsDir = path.join(root, "plugins");
    this.heldDir = path.join(root, "plugins-held");
    db.exec(IMPORT_SCHEMA);
    this.clean();
  }

  /** Counts the changes to what containers should hold, so an unchanged set is not looked at again. */
  revision(): number {
    return this.changes;
  }

  // ---------------------------------------------------------------- folders

  /** Removes what a daemon stopped half-way through writing left. */
  private clean(): void {
    for (const dir of [this.pluginsDir, this.heldDir]) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        const left = /^\.(.+)\.(tmp|old)-[0-9a-f]+$/.exec(entry);
        if (!left) continue;
        const [, name, kind] = left;
        // A replacement stopped between its two renames: the previous copy is the only one.
        if (kind === "old" && !fs.existsSync(path.join(dir, name!))) fs.renameSync(path.join(dir, entry), path.join(dir, name!));
        else fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
      }
    }
  }

  private folder(root: string, name: string): string {
    const dir = path.join(root, name);
    if (!PLUGIN_NAME.test(name) || path.dirname(dir) !== root) throw new Error(`not a plugin name: ${name}`);
    return dir;
  }

  dirOf(name: string): string {
    return this.folder(this.pluginsDir, name);
  }

  /** Writes a folder beside its place and renames it in, so a reader never sees half a copy. */
  private write(root: string, name: string, files: Map<string, Buffer>): void {
    const dir = this.folder(root, name);
    // No plugin name starts with a dot, so these folders can never be taken for a plugin's.
    const beside = (kind: "tmp" | "old") => path.join(root, `.${name}.${kind}-${randomBytes(4).toString("hex")}`);
    const tmp = beside("tmp");
    fs.mkdirSync(tmp, { recursive: true });
    try {
      for (const [file, data] of files) {
        const target = path.resolve(tmp, file);
        if (!isSafeRelativePath(file) || !target.startsWith(tmp + path.sep)) throw new Error(`not a plugin file: ${file}`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, data);
      }
      // The previous copy is set aside, not removed, until the new one is in its place.
      const old = beside("old");
      const had = fs.existsSync(dir);
      if (had) fs.renameSync(dir, old);
      try {
        fs.renameSync(tmp, dir);
      } catch (error) {
        if (had) fs.renameSync(old, dir);
        throw error;
      }
      try {
        fs.rmSync(old, { recursive: true, force: true });
      } catch {
        // A file held open: the next start removes it.
      }
    } catch (error) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw error;
    }
  }

  private readFolder(dir: string): Map<string, Buffer> {
    const files = new Map<string, Buffer>();
    const walk = (rel: string): void => {
      for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(next);
        else if (entry.isFile()) files.set(next, fs.readFileSync(path.join(dir, next)));
      }
    };
    if (fs.existsSync(dir)) walk("");
    return files;
  }

  /** The files of an installed copy. */
  read(name: string): Map<string, Buffer> {
    return this.readFolder(this.dirOf(name));
  }

  // ---------------------------------------------------------------- plugins

  list(): PluginRow[] {
    return (this.db.prepare("SELECT * FROM imported_plugins ORDER BY name").all() as unknown[]).map(toRow);
  }

  get(name: string): PluginRow | undefined {
    const row = this.db.prepare("SELECT * FROM imported_plugins WHERE name = ?").get(name);
    return row === undefined ? undefined : toRow(row);
  }

  /** Why this name cannot be this plugin's, or undefined when it can. */
  nameProblem(name: string, marketplace: string | null): string | undefined {
    if (!PLUGIN_NAME.test(name) || isReservedPluginName(name)) return `The plugin name ${name.slice(0, 64)} is not allowed`;
    const other = this.get(name);
    if (other !== undefined && (other.name !== name || other.marketplace !== marketplace)) return `A plugin named ${name} is already imported`;
    return undefined;
  }

  /**
   * Installs or replaces a plugin's copy. A plugin the user imported stays one when it comes again as a dependency, with the scope
   * the user gave it. A replaced copy drops its held update.
   */
  put(row: PluginPut, files: Map<string, Buffer>): void {
    const problem = this.nameProblem(row.name, row.marketplace);
    if (problem !== undefined) throw new Error(problem);
    const old = this.get(row.name);
    const explicit = row.explicit || (old?.explicit ?? false);
    const clot = row.explicit || old === undefined ? row.clot : old.clot;
    this.write(this.pluginsDir, row.name, files);
    this.db
      .prepare(
        `INSERT INTO imported_plugins (name, clot, kind, marketplace, source, version, hash, features, explicit, checked_at, check_error, held)
         VALUES (@name, @clot, @kind, @marketplace, @source, @version, @hash, @features, @explicit, @checkedAt, NULL, NULL)
         ON CONFLICT (name) DO UPDATE SET clot = @clot, kind = @kind, marketplace = @marketplace, source = @source, version = @version,
           hash = @hash, features = @features, explicit = @explicit, checked_at = COALESCE(@checkedAt, checked_at), check_error = NULL, held = NULL`,
      )
      .run({
        name: row.name,
        clot,
        kind: row.kind,
        marketplace: row.marketplace,
        source: row.source === null ? null : JSON.stringify(row.source),
        version: row.version,
        hash: row.hash,
        features: JSON.stringify(row.features),
        explicit: explicit ? 1 : 0,
        checkedAt: row.checkedAt ?? null,
      });
    this.dropHeld(row.name);
    this.changes++;
  }

  setDependencies(plugin: string, dependencies: string[]): void {
    const name = this.get(plugin)?.name ?? plugin;
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM plugin_deps WHERE plugin = ?").run(name);
      const add = this.db.prepare("INSERT OR IGNORE INTO plugin_deps (plugin, dependency) VALUES (?, ?)");
      for (const dependency of dependencies) {
        const row = this.get(dependency);
        if (row !== undefined && row.name !== name) add.run(name, row.name);
      }
    })();
    this.changes++;
  }

  private edges(): { plugin: string; dependency: string }[] {
    return this.db.prepare("SELECT plugin, dependency FROM plugin_deps").all() as { plugin: string; dependency: string }[];
  }

  dependenciesOf(name: string): string[] {
    return this.edges()
      .filter((e) => e.plugin === name)
      .map((e) => e.dependency)
      .sort();
  }

  /** The plugins that need this one. */
  requiredBy(name: string): string[] {
    return this.edges()
      .filter((e) => e.dependency === name)
      .map((e) => e.plugin)
      .sort();
  }

  /** The plugins no one imported and none of the user's plugins needs, as things would be without `without`. */
  private orphans(without?: string): string[] {
    const rows = this.list().filter((r) => r.name !== without);
    const edges = this.edges().filter((e) => e.plugin !== without);
    const kept = new Set(rows.filter((r) => r.explicit).map((r) => r.name));
    const queue = [...kept];
    while (queue.length > 0) {
      const plugin = queue.shift()!;
      for (const e of edges) {
        if (e.plugin !== plugin || kept.has(e.dependency)) continue;
        kept.add(e.dependency);
        queue.push(e.dependency);
      }
    }
    return rows.filter((r) => !kept.has(r.name)).map((r) => r.name);
  }

  /** The dependencies that would go with this plugin. */
  removalsOf(name: string): string[] {
    const already = new Set(this.orphans());
    return this.orphans(name).filter((other) => !already.has(other));
  }

  /** Removes the dependencies nothing needs any more; their names. */
  sweepOrphans(): string[] {
    const gone = this.orphans();
    for (const name of gone) this.drop(name);
    if (gone.length > 0) this.changes++;
    return gone;
  }

  private drop(name: string): void {
    this.db.prepare("DELETE FROM imported_plugins WHERE name = ?").run(name);
    this.db.prepare("DELETE FROM plugin_deps WHERE plugin = ? OR dependency = ?").run(name, name);
    fs.rmSync(this.dirOf(name), { recursive: true, force: true });
    this.dropHeld(name);
  }

  /** Removes a plugin and the dependencies nothing else needs; the names of all that went. */
  remove(name: string): string[] {
    const row = this.get(name);
    if (row === undefined) return [];
    const gone = [row.name, ...this.removalsOf(row.name)];
    for (const plugin of gone) this.drop(plugin);
    this.changes++;
    return gone;
  }

  /** Where a plugin applies: its own scope, when the user imported it, joined with those of the plugins that need it. */
  scopeOf(name: string): { all: boolean; clots: string[] } {
    const clots = new Set<string>();
    let all = false;
    const seen = new Set<string>();
    const visit = (plugin: string): void => {
      if (seen.has(plugin)) return;
      seen.add(plugin);
      const row = this.get(plugin);
      if (row === undefined) return;
      if (row.explicit) {
        if (row.clot === null) all = true;
        else clots.add(row.clot);
      }
      for (const dependant of this.requiredBy(row.name)) visit(dependant);
    };
    visit(name);
    return all ? { all, clots: [] } : { all, clots: [...clots].sort() };
  }

  setChecked(name: string, at: number, error?: string): void {
    if (error === undefined) this.db.prepare("UPDATE imported_plugins SET checked_at = ?, check_error = NULL WHERE name = ?").run(at, name);
    else this.db.prepare("UPDATE imported_plugins SET check_error = ? WHERE name = ?").run(error, name);
  }

  /** A version that moved without the copy changing. */
  setVersion(name: string, version: string): void {
    this.db.prepare("UPDATE imported_plugins SET version = ? WHERE name = ?").run(version, name);
  }

  // ---------------------------------------------------------------- held updates

  private dropHeld(name: string): void {
    fs.rmSync(this.folder(this.heldDir, name), { recursive: true, force: true });
    this.db.prepare("UPDATE imported_plugins SET held = NULL WHERE name = ?").run(name);
  }

  hold(name: string, held: Omit<HeldUpdate, "baseHash">, files: Map<string, Buffer>): void {
    const row = this.get(name);
    if (row === undefined) return;
    this.write(this.heldDir, row.name, files);
    this.db.prepare("UPDATE imported_plugins SET held = ? WHERE name = ?").run(JSON.stringify({ ...held, baseHash: row.hash }), row.name);
  }

  setHeldAsked(name: string): void {
    const held = this.get(name)?.held;
    if (held) this.db.prepare("UPDATE imported_plugins SET held = ? WHERE name = ?").run(JSON.stringify({ ...held, asked: true }), name);
  }

  clearHeld(name: string): void {
    if (this.get(name) !== undefined) this.dropHeld(name);
  }

  /** Puts the held copy in place of the installed one. False when there is none, or the installed copy is no longer the one it was held against. */
  applyHeld(name: string): boolean {
    const row = this.get(name);
    if (!row?.held || row.held.baseHash !== row.hash) return false;
    const files = this.readFolder(this.folder(this.heldDir, row.name));
    if (files.get(HASH_FILE)?.toString("utf8") !== row.held.hash) return false;
    this.write(this.pluginsDir, row.name, files);
    this.db.prepare("UPDATE imported_plugins SET version = ?, hash = ?, features = ?, held = NULL WHERE name = ?").run(row.held.version, row.held.hash, JSON.stringify(row.held.features), row.name);
    this.dropHeld(row.name);
    this.changes++;
    return true;
  }

  // ---------------------------------------------------------------- loose items

  listLoose(): LooseItem[] {
    return this.db.prepare("SELECT clot, type, name, description FROM imported_items ORDER BY type, name").all() as LooseItem[];
  }

  /** The files of a scope's items now in its folder, without those of the item given. */
  private looseFiles(clot: string | null, without?: { type: ComponentType; name: string }): Map<string, Buffer> {
    const plugin = loosePluginName(clot);
    const items = this.listLoose().filter((i) => i.clot !== null && clot !== null ? slugOf(i.clot) === slugOf(clot) : i.clot === clot);
    const files = this.read(plugin);
    const out = new Map<string, Buffer>();
    for (const [file, data] of files) {
      if (items.some((i) => !(without && i.type === without.type && i.name === without.name) && isItemFile(file, i.type, i.name))) out.set(file, data);
    }
    return out;
  }

  private buildLoose(clot: string | null, files: Map<string, Buffer>) {
    return buildPlugin({ name: loosePluginName(clot), description: "Imported from your Claude Code setup", files, unlimited: true });
  }

  private writeLoose(clot: string | null, files: Map<string, Buffer>): void {
    const plugin = loosePluginName(clot);
    const own = new Map([...files].filter(([file]) => file !== MANIFEST && file !== HASH_FILE));
    if (own.size === 0) fs.rmSync(this.dirOf(plugin), { recursive: true, force: true });
    else this.write(this.pluginsDir, plugin, this.buildLoose(clot, own).files);
  }

  /** Adds one skill, agent or command to the plugin of a scope, moving it there from any other. `files` are paths as the plugin holds them. */
  putLoose(clot: string | null, type: ComponentType, name: string, files: Map<string, Buffer>): void {
    if (!isSafeRelativePath(name) || (type !== "command" && name.includes("/"))) throw new Error(`That ${type} name is not allowed`);
    const mine = new Map([...files].filter(([file]) => isItemFile(file, type, name)));
    // Built on its own first: an item that cannot be made safe changes nothing.
    const alone = this.buildLoose(clot, mine);
    const content = alone.contents.find((c) => c.type === type && c.name === name);
    if (content === undefined) throw new Error(`Its frontmatter cannot be read, or it is no ${type}`);
    const item = { type, name };
    const old = this.listLoose().find((i) => i.type === type && i.name === name);
    const rest = this.looseFiles(clot, item);
    const kept = new Map([...alone.files].filter(([file]) => isItemFile(file, type, name)));
    if (old !== undefined && loosePluginName(old.clot) !== loosePluginName(clot)) {
      const left = this.looseFiles(old.clot, item);
      this.db.prepare("DELETE FROM imported_items WHERE type = ? AND name = ?").run(type, name);
      this.writeLoose(old.clot, left);
    }
    this.writeLoose(clot, new Map([...rest, ...kept]));
    this.db
      .prepare("INSERT INTO imported_items (clot, type, name, path, description) VALUES (?, ?, ?, ?, ?) ON CONFLICT (type, name) DO UPDATE SET clot = excluded.clot, path = excluded.path, description = excluded.description")
      .run(clot, type, name, itemPrefix(type, name), content.description);
    this.changes++;
  }

  removeLoose(clot: string | null, type: ComponentType, name: string): boolean {
    const found = this.listLoose().find((i) => i.type === type && i.name === name && i.clot === clot);
    if (found === undefined) return false;
    const left = this.looseFiles(clot, { type, name });
    this.db.prepare("DELETE FROM imported_items WHERE type = ? AND name = ?").run(type, name);
    this.writeLoose(clot, left);
    this.changes++;
    return true;
  }

  // ---------------------------------------------------------------- what containers hold

  /** The plugins a Clot's container should hold: every global one, its own, and the daemon-made plugins of both. */
  wantedFor(clot: string): Wanted[] {
    const mine = (other: string) => slugOf(other) === slugOf(clot);
    const names = this.list()
      .filter((row) => {
        const scope = this.scopeOf(row.name);
        return scope.all || scope.clots.some(mine);
      })
      .map((row) => row.name);
    const loose = this.listLoose();
    if (loose.some((i) => i.clot === null)) names.push(loosePluginName(null));
    if (loose.some((i) => i.clot !== null && mine(i.clot))) names.push(loosePluginName(clot));
    return names.sort().flatMap((name) => {
      const dir = this.dirOf(name);
      const file = path.join(dir, HASH_FILE);
      return fs.existsSync(file) ? [{ name, dir, hash: fs.readFileSync(file, "utf8").trim() }] : [];
    });
  }

  // ---------------------------------------------------------------- rules

  rules(): RuleRow[] {
    return this.db.prepare("SELECT path, text, imported_at AS importedAt FROM imported_rules ORDER BY path").all() as RuleRow[];
  }

  /** Adds or replaces the rule of a path. False when all rules together would pass 40 KB. */
  putRule(rulePath: string, text: string): boolean {
    const others = this.rules().filter((r) => r.path !== rulePath);
    const total = others.reduce((sum, r) => sum + Buffer.byteLength(r.text), Buffer.byteLength(text));
    if (total > IMPORT_LIMITS.rulesBytes) return false;
    this.db.prepare("INSERT INTO imported_rules (path, text, imported_at) VALUES (?, ?, ?) ON CONFLICT (path) DO UPDATE SET text = excluded.text, imported_at = excluded.imported_at").run(rulePath, text, this.now());
    return true;
  }

  removeRule(rulePath: string): boolean {
    return this.db.prepare("DELETE FROM imported_rules WHERE path = ?").run(rulePath).changes > 0;
  }

  // ---------------------------------------------------------------- project memories

  /** Whether this text of this source file was given to the Clot before. */
  importedMemory(clot: string, file: string, sha256: string): boolean {
    return this.db.prepare("SELECT 1 FROM imported_memories WHERE clot = ? AND file = ? AND sha256 = ?").get(clot, file, sha256) !== undefined;
  }

  /** Whether any text of this source file was given to the Clot before. */
  importedMemoryFile(clot: string, file: string): boolean {
    return this.db.prepare("SELECT 1 FROM imported_memories WHERE clot = ? AND file = ?").get(clot, file) !== undefined;
  }

  recordMemory(clot: string, file: string, sha256: string): void {
    this.db.prepare("INSERT OR IGNORE INTO imported_memories (clot, file, sha256) VALUES (?, ?, ?)").run(clot, file, sha256);
  }
}
