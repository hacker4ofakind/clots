import fs from "node:fs";
import path from "node:path";
import { EMPTY_REASONS, IMPORT_LIMITS, isSafeRelativePath, type ImportBody, type ImportFilesBody, type ImportItem, type ImportRowState, type ImportStatus, type MarketplaceSource, type PluginView, type RuleView } from "@clots/ui-api-schemas";
import type { Store } from "../store.js";
import { fetchKey, reachedFrom, type FetchedPlugin, type PluginFetcher } from "./fetcher.js";
import { beyondNote, type IncomingMemory } from "./memories.js";
import { buildPlugin, type BuiltPlugin } from "./plugin-copy.js";
import type { PluginRow } from "./store.js";

/**
 * Imports as jobs: the files of uploaded items wait in a staging folder, `POST /import` names what to bring over, and the
 * rows are worked through in the background, each failing on its own. A summary is posted in the importing Clot's chat.
 */

export class ImportError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ImportServiceDeps {
  store: Store;
  fetcher: Pick<PluginFetcher, "fetch" | "running">;
  clots(): string[];
  /** Keeps project memories for a Clot, writing them now when it is between turns; how many are past what is read of MEMORY.md. */
  holdMemories(clot: string, files: IncomingMemory[], index?: string): Promise<number>;
  say(clot: string, text: string): Promise<void>;
  /** Whether the Clot is setting the user up, which words the summary's last line differently. */
  settingUp?(clot: string): boolean;
  /** What an import brought over, as it posts its summary: only names, made safe to put in a prompt. */
  onSummary?(e: { importId: string; summary: string }): void;
  /** `data/import/staging`. */
  stagingDir: string;
  /** A plugin was installed again or removed: what was waiting to be asked about it no longer is. */
  onReplaced?(plugin: string): void;
  now?(): number;
  log?(line: string): void;
}

interface Job {
  status: ImportStatus;
  endedAt?: number;
  done: Promise<void>;
}

const HOUR = 60 * 60_000;
const WAITING = "Waiting for an update check";

/** A row's name, as the dialog and the summary say it. */
const rowName = (item: ImportItem): string => (item.kind === "rule" ? item.path : item.kind === "memory" ? `Memories for ${item.clot}` : item.name);

export const originOf = (source: MarketplaceSource | null): string => (source === null ? "Uploaded" : source.type === "github" ? source.repo : source.url);

const list = (names: string[]) => names.join(", ");
const scopeLabel = (clot: string | null) => clot ?? "All Clots";

export class ImportService {
  private jobs = new Map<string, Job>();
  /** Each import with files waiting: their sizes by path, and when it was last added to. */
  private staging = new Map<string, { sizes: Map<string, number>; at: number }>();

  constructor(private d: ImportServiceDeps) {
    // A daemon that stopped left its uploads behind.
    fs.rmSync(d.stagingDir, { recursive: true, force: true });
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private stagingOf(importId: string, key?: string): string {
    const dir = path.join(this.d.stagingDir, importId, ...(key === undefined ? [] : [key]));
    if (!/^[a-z0-9-]{1,64}$/.test(importId) || (key !== undefined && !/^[a-z0-9-]{1,64}$/.test(key))) throw new ImportError(400, "That import could not be read.");
    return dir;
  }

  private dropStaging(importId: string): void {
    this.staging.delete(importId);
    fs.rmSync(this.stagingOf(importId), { recursive: true, force: true });
  }

  /** Keeps some of an import's files. The same id, key and path again replaces. */
  addFiles(body: ImportFilesBody): void {
    if (this.jobs.has(body.importId)) throw new ImportError(409, "That import has already started.");
    if (body.files.reduce((sum, f) => sum + f.data.length, 0) > IMPORT_LIMITS.requestBytes) throw new ImportError(413, "That is too large to send.");
    const root = this.stagingOf(body.importId, body.key);
    const entry = this.staging.get(body.importId) ?? { sizes: new Map<string, number>(), at: this.now() };
    const files = body.files.map((file) => {
      const target = path.resolve(root, file.path);
      if (!isSafeRelativePath(file.path) || !target.startsWith(path.resolve(root) + path.sep)) throw new ImportError(400, "A file path is not allowed.");
      return { target, key: `${body.key}/${file.path}`, data: Buffer.from(file.data, "base64") };
    });
    const total = new Map<string, number>(entry.sizes);
    for (const file of files) total.set(file.key, file.data.length);
    let bytes = 0;
    for (const [id, other] of this.staging) if (id !== body.importId) for (const size of other.sizes.values()) bytes += size;
    for (const size of total.values()) bytes += size;
    if (bytes > IMPORT_LIMITS.stagingBytes) throw new ImportError(413, "That is too much to import at once. Import fewer items.");
    // Each file is counted as it is written, so a batch that fails half way is still counted and swept.
    entry.at = this.now();
    this.staging.set(body.importId, entry);
    for (const file of files) {
      try {
        fs.mkdirSync(path.dirname(file.target), { recursive: true });
        fs.writeFileSync(file.target, file.data);
      } catch (error) {
        try {
          fs.rmSync(file.target, { force: true });
        } catch {
          // A folder stands there: it holds other files of the import.
        }
        entry.sizes.delete(file.key);
        throw error;
      }
      entry.sizes.set(file.key, file.data.length);
    }
  }

  private staged(importId: string, key: string): Map<string, Buffer> {
    const root = this.stagingOf(importId, key);
    const files = new Map<string, Buffer>();
    const entry = this.staging.get(importId);
    for (const id of entry?.sizes.keys() ?? []) {
      if (!id.startsWith(`${key}/`)) continue;
      const file = id.slice(key.length + 1);
      files.set(file, fs.readFileSync(path.join(root, file)));
    }
    return files;
  }

  /** Starts an import. A second start with the same id does nothing. */
  start(body: ImportBody): void {
    if (this.jobs.has(body.importId)) return;
    if (!this.d.clots().includes(body.clot)) throw new ImportError(404, "That Clot could not be found.");
    if (new Set(body.items.map((i) => i.key)).size !== body.items.length) throw new ImportError(400, "That import could not be read.");
    const rows: ImportRowState[] = body.items.map((item) => ({ key: item.key, name: rowName(item), state: "pending" }));
    const job: Job = { status: { state: "running", rows }, done: Promise.resolve() };
    this.jobs.set(body.importId, job);
    job.done = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.work(body, job))
      .catch((error) => {
        (this.d.log ?? console.error)(`[import] the import failed: ${error instanceof Error ? error.stack : String(error)}`);
        for (const row of job.status.rows) if (row.state !== "done" && row.state !== "failed") Object.assign(row, { state: "failed", reason: "Something went wrong." });
        job.status.state = "done";
        job.endedAt = this.now();
        this.dropStaging(body.importId);
      });
  }

  status(importId: string): ImportStatus | undefined {
    const job = this.jobs.get(importId);
    return job && { state: job.status.state, rows: job.status.rows.map((row) => ({ ...row })) };
  }

  /** Resolves when the import has ended. */
  settled(importId: string): Promise<void> {
    return this.jobs.get(importId)?.done ?? Promise.resolve();
  }

  /** Whether any import is under way. */
  running(): boolean {
    return [...this.jobs.values()].some((job) => job.status.state === "running");
  }

  /** Drops what has been kept an hour: finished jobs, and uploads no import was started for. */
  sweep(): void {
    for (const [id, job] of this.jobs) if (job.endedAt !== undefined && this.now() - job.endedAt >= HOUR) this.jobs.delete(id);
    for (const [id, entry] of this.staging) if (!this.jobs.has(id) && this.now() - entry.at >= HOUR) this.dropStaging(id);
  }

  private clotProblem(item: ImportItem): string | undefined {
    const clot = item.kind === "rule" ? null : item.clot;
    return clot !== null && !this.d.clots().includes(clot) ? `There is no Clot named ${clot}.` : undefined;
  }

  private async work(body: ImportBody, job: Job): Promise<void> {
    const row = (key: string) => job.status.rows.find((r) => r.key === key)!;
    const done = (key: string) => Object.assign(row(key), { state: "done" as const, reason: undefined });
    const fail = (key: string, reason: string, canUpload = false) => Object.assign(row(key), { state: "failed" as const, reason, ...(canUpload ? { canUpload } : {}) });
    /** What each row brought over, for the summary: [section, entry]. */
    const imported: [string, string][] = [];
    let beyond = 0;

    const items = body.items.filter((item) => {
      const problem = this.clotProblem(item);
      if (problem !== undefined) fail(item.key, problem);
      return problem === undefined;
    });

    // Git plugins are fetched together, one container for each marketplace source.
    const git = items.filter((i) => i.kind === "git-plugin").filter((item) => {
      const problem = this.d.store.imports.nameProblem(item.name, item.marketplace);
      if (problem !== undefined) fail(item.key, problem);
      return problem === undefined;
    });
    const fetching =
      git.length === 0
        ? undefined
        : this.d.fetcher.fetch(git.map((i) => ({ name: i.name, marketplace: i.marketplace, source: i.source })));
    // Awaited below, after the other rows; caught here too so a failure in between is not unhandled.
    fetching?.catch(() => undefined);
    for (const item of git) Object.assign(row(item.key), this.d.fetcher.running === "update" ? { state: "pending", reason: WAITING } : { state: "working" });

    for (const item of items) {
      if (item.kind === "git-plugin") continue;
      try {
        Object.assign(row(item.key), { state: "working" });
        if (item.kind === "snapshot-plugin") {
          this.snapshot(body.importId, item);
          imported.push(["Plugins", `${item.name} (${scopeLabel(item.clot)})`]);
        } else if (item.kind === "rule") {
          if (!this.d.store.imports.putRule(item.path, item.text)) throw new Error("Your rules would be over 40 KB");
          imported.push(["Rules", item.path]);
        } else if (item.kind === "memory") {
          const files = item.files.filter((f) => /\.md$/i.test(f.name) && !f.name.startsWith(".")).map((f) => ({ ...f, source: `${item.folder}/${f.name}` }));
          if (files.length === 0 && item.index === undefined) throw new Error("There are no memories in it.");
          beyond += await this.d.holdMemories(item.clot, files, item.index);
          imported.push(["Project memories", `${item.clot} (${files.length} ${files.length === 1 ? "file" : "files"})`]);
        } else {
          this.loose(body.importId, item);
          imported.push([`${item.kind[0]!.toUpperCase()}${item.kind.slice(1)}s`, `${item.name} (${scopeLabel(item.clot)})`]);
        }
        done(item.key);
      } catch (error) {
        fail(item.key, error instanceof Error ? error.message : String(error));
      }
    }

    if (fetching !== undefined) {
      for (const item of git) Object.assign(row(item.key), { state: "working", reason: undefined });
      let results: Awaited<NonNullable<typeof fetching>>;
      try {
        results = await fetching;
      } catch (error) {
        (this.d.log ?? console.error)(`[import] fetching failed: ${error instanceof Error ? error.message : String(error)}`);
        results = new Map();
      }
      for (const item of git) {
        const result = results.get(fetchKey(item));
        if (!result?.ok) {
          fail(item.key, result?.reason ?? "The plugin could not be fetched.", true);
          continue;
        }
        try {
          this.git(item, result.plugins);
          imported.push(["Plugins", `${item.name} (${scopeLabel(item.clot)})`]);
          done(item.key);
        } catch (error) {
          fail(item.key, error instanceof Error ? error.message : String(error));
        }
      }
    }

    job.status.state = "done";
    job.endedAt = this.now();
    this.dropStaging(body.importId);
    this.d.onSummary?.({ importId: body.importId, summary: importedSummary(imported) });
    await this.d.say(body.clot, summaryText(imported, job.status.rows, beyond, this.d.settingUp?.(body.clot))).catch((error) => (this.d.log ?? console.error)(`[import] posting the summary failed: ${error instanceof Error ? error.message : String(error)}`));
  }

  private built(plugin: FetchedPlugin): BuiltPlugin {
    return buildPlugin({ name: plugin.name, version: plugin.version, files: plugin.files, entry: plugin.entry });
  }

  /** Installs a fetched plugin and what it needs: all of their names are checked before any is written. */
  private git(item: Extract<ImportItem, { kind: "git-plugin" }>, plugins: FetchedPlugin[]): void {
    const store = this.d.store.imports;
    const [main, ...rest] = plugins;
    if (main === undefined) throw new Error("The plugin could not be fetched.");
    const mainCopy = this.built(main);
    if (mainCopy.empty !== undefined) throw new Error(EMPTY_REASONS[mainCopy.empty]);
    // An empty dependency (hooks only, say) brings nothing: it is left out, and no edge names it.
    const deps = rest.map((plugin) => ({ plugin, copy: this.built(plugin) })).filter((d) => d.copy.empty === undefined);
    // A dependency the user uploaded stays theirs, with what it needs.
    const fetched = reachedFrom(main, deps, (plugin) => {
      const row = store.get(plugin.name);
      return row?.kind === "snapshot" && row.marketplace === plugin.marketplace;
    });
    for (const { plugin } of [{ plugin: main }, ...fetched]) {
      const problem = store.nameProblem(plugin.name, plugin.marketplace);
      if (problem !== undefined) throw new Error(problem);
    }
    const put = (plugin: FetchedPlugin, copy: BuiltPlugin, explicit: boolean) =>
      store.put({ name: plugin.name, clot: explicit ? item.clot : null, kind: "git", marketplace: plugin.marketplace, source: item.source, version: copy.version, hash: copy.hash, features: copy.features, explicit, checkedAt: this.now() }, copy.files);
    for (const { plugin, copy } of fetched) {
      put(plugin, copy, false);
      this.d.onReplaced?.(plugin.name);
    }
    put(main, mainCopy, true);
    this.d.onReplaced?.(main.name);
    for (const plugin of [main, ...fetched.map((d) => d.plugin)]) store.setDependencies(plugin.name, plugin.dependencies);
    for (const gone of store.sweepOrphans()) this.d.onReplaced?.(gone);
  }

  private snapshot(importId: string, item: Extract<ImportItem, { kind: "snapshot-plugin" }>): void {
    const store = this.d.store.imports;
    const files = this.staged(importId, item.key);
    const problem = store.nameProblem(item.name, item.marketplace);
    if (problem !== undefined) throw new Error(problem);
    if (files.size === 0) throw new Error("Its files did not arrive. Import again.");
    const copy = buildPlugin({ name: item.name, files });
    if (copy.empty !== undefined) throw new Error(EMPTY_REASONS[copy.empty]);
    store.put({ name: item.name, clot: item.clot, kind: "snapshot", marketplace: item.marketplace, source: null, version: copy.version, hash: copy.hash, features: copy.features, explicit: true }, copy.files);
    this.d.onReplaced?.(item.name);
    for (const gone of store.sweepOrphans()) this.d.onReplaced?.(gone);
  }

  private loose(importId: string, item: Extract<ImportItem, { kind: "skill" | "agent" | "command" }>): void {
    const files = this.staged(importId, item.key);
    if (files.size === 0) throw new Error("Its files did not arrive. Import again.");
    this.d.store.imports.putLoose(item.clot, item.kind, item.name, files);
  }

  // ---------------------------------------------------------------- what Settings shows and removes

  plugins(syncErrors: (plugin: string) => { clot: string; reason: string }[]): PluginView[] {
    const store = this.d.store.imports;
    return store.list().map((row: PluginRow) => {
      const scope = store.scopeOf(row.name);
      const requiredBy = store.requiredBy(row.name);
      const removes = requiredBy.length === 0 ? store.removalsOf(row.name) : [];
      const errors = syncErrors(row.name);
      return {
        name: row.name,
        ...(scope.all || scope.clots.length === 0 ? { scope: "all" as const } : { scope: "clot" as const, clot: scope.clots.join(", ") }),
        kind: row.kind,
        origin: originOf(row.source),
        version: row.version,
        ...(row.marketplace === null ? {} : { marketplace: row.marketplace }),
        ...(row.checkedAt === null ? {} : { checkedAt: row.checkedAt }),
        ...(row.checkError === null ? {} : { checkError: row.checkError }),
        ...(requiredBy.length > 0 ? { requiredBy } : {}),
        ...(removes.length > 0 ? { removes } : {}),
        ...(errors.length > 0 ? { syncErrors: errors } : {}),
        ...(row.held ? { held: { version: row.held.version } } : {}),
      };
    });
  }

  removePlugin(name: string): void {
    const store = this.d.store.imports;
    const row = store.get(name);
    if (row === undefined) throw new ImportError(404, "That plugin could not be found.");
    const requiredBy = store.requiredBy(row.name);
    if (requiredBy.length > 0) throw new ImportError(409, `Needed by ${requiredBy.join(", ")}`);
    for (const gone of store.remove(row.name)) this.d.onReplaced?.(gone);
  }

  rules(): RuleView[] {
    return this.d.store.imports.rules().map((rule) => {
      const body = rule.text.replace(/^﻿/, "").replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, "");
      const first = body.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "") ?? "";
      return { path: rule.path, firstLine: first.slice(0, 120) };
    });
  }

  removeRule(rulePath: string): void {
    if (!this.d.store.imports.removeRule(rulePath)) throw new ImportError(404, "That rule could not be found.");
  }
}

const SECTIONS = ["Plugins", "Skills", "Agents", "Commands", "Rules", "Project memories"];

/** What came over, by section. Names come from the user's files: each is cut to plain characters and a length. */
export function importedSummary(imported: [string, string][]): string {
  const safe = (entry: string) => entry.replace(/[^\p{L}\p{N} ._()/:+-]/gu, "").slice(0, 80);
  return SECTIONS.flatMap((section) => {
    const entries = imported.filter(([s]) => s === section).map(([, entry]) => safe(entry));
    return entries.length === 0 ? [] : [`- ${section}: ${list(entries)}`];
  })
    .join("\n")
    .slice(0, 2000);
}

/** The note posted in the importing Clot's chat. */
export function summaryText(imported: [string, string][], rows: ImportRowState[], beyond: number, settingUp = false): string {
  const lines: string[] = [];
  if (imported.length > 0) {
    lines.push("Imported from your Claude Code setup:");
    for (const section of SECTIONS) {
      const entries = imported.filter(([s]) => s === section).map(([, entry]) => entry);
      if (entries.length === 0) continue;
      lines.push(section === "Rules" ? `- Rules: ${list(entries)} (All Clots)` : `- ${section}: ${list(entries)}`);
    }
  }
  const failed = rows.filter((r) => r.state === "failed");
  if (failed.length > 0) {
    lines.push(imported.length > 0 ? "Not imported:" : "Nothing was imported from your Claude Code setup:");
    for (const row of failed) {
      const reason = (row.reason ?? "it failed").replace(/\.?$/, ".");
      lines.push(`- ${row.name}: ${reason}${row.canUpload ? " Import again to upload it instead." : ""}`);
    }
  }
  if (beyond > 0) lines.push(beyondNote(beyond));
  // During setup the importing Clot's box is locked, and nothing has run yet that would need closing.
  if (imported.some(([section]) => section !== "Project memories")) lines.push(settingUp ? "Your Clots use them from their next session" : "Send /close in a Clot's chat to use them now");
  return lines.join("\n");
}
