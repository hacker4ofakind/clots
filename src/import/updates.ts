import { marketplaceArg } from "@clots/ui-api-schemas";
import { updatedLine, type PluginUpdatePayload } from "../asks/plugin-update.js";
import { fetchKey, reachedFrom, type FetchedPlugin, type FetchRequest, type PluginFetcher } from "./fetcher.js";
import { buildPlugin, type BuiltPlugin } from "./plugin-copy.js";
import type { Features, ImportStore, PluginRow } from "./store.js";

/**
 * The daily check of the git plugins: each is fetched again, and a copy that differs replaces the installed one, unless it
 * adds hooks or MCP servers, when it waits for the user. A version that moved with neither is only recorded.
 */

export interface PluginUpdatesDeps {
  store: ImportStore;
  fetcher: Pick<PluginFetcher, "fetch">;
  /** Posts a note in the first Clot's chat. */
  say(text: string): Promise<void>;
  /** Opens the ask in the first Clot's chat; false when it could not be filed (too many already open, say). */
  ask(payload: PluginUpdatePayload): Promise<boolean>;
  /** Withdraws the open ask about a plugin. */
  withdraw(plugin: string, reason: string): Promise<void>;
  now?(): number;
  log?(line: string): void;
}

const FIRST_RUN_MS = 60_000;
const EVERY_MS = 24 * 3600_000;
/** A plugin checked this recently is not checked again just because the daemon started. */
const FRESH_MS = 20 * 3600_000;

const added = (now: Features, before: Features): Features => ({ hooks: now.hooks.filter((h) => !before.hooks.includes(h)), mcp: now.mcp.filter((m) => !before.mcp.includes(m)) });
const sameFeatures = (a: Features, b: Features) => JSON.stringify(a) === JSON.stringify(b);
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);

export class PluginUpdates {
  private running: Promise<void> | undefined;
  private following: Promise<void> = Promise.resolve();

  constructor(private d: PluginUpdatesDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private log(line: string): void {
    (this.d.log ?? console.warn)(line);
  }

  /** The first check a minute after the Clots are ready, without holding anything up; then one a day. */
  start(): void {
    const run = (atStart: boolean) => void this.run({ atStart }).catch((error) => this.log(`[import] checking for plugin updates failed: ${reasonOf(error)}`));
    setTimeout(() => run(true), FIRST_RUN_MS).unref();
    setInterval(() => run(false), EVERY_MS).unref();
  }

  /** Checks every git plugin the user imported, one marketplace source at a time. A call while one runs joins it. */
  run(o: { atStart?: boolean } = {}): Promise<void> {
    this.running ??= this.check(o.atStart ?? false).finally(() => (this.running = undefined));
    return this.running;
  }

  private async check(atStart: boolean): Promise<void> {
    await this.checkRows(this.d.store.list().filter((row) => row.kind === "git" && row.explicit && row.source !== null && !(atStart && row.checkedAt !== null && this.now() - row.checkedAt < FRESH_MS)));
  }

  private async checkRows(due: PluginRow[]): Promise<void> {
    const groups = new Map<string, PluginRow[]>();
    for (const row of due) groups.set(marketplaceArg(row.source!), [...(groups.get(marketplaceArg(row.source!)) ?? []), row]);
    for (const rows of groups.values()) {
      const requests: FetchRequest[] = rows.map((row) => ({ name: row.name, marketplace: row.marketplace!, source: row.source! }));
      const results = await this.d.fetcher.fetch(requests, "update");
      for (const row of rows) {
        const result = results.get(fetchKey({ name: row.name, marketplace: row.marketplace! }));
        // Removed or replaced while it was fetched: what came back is not about what is installed now.
        const current = this.d.store.get(row.name);
        // The hash alone does not tell: the same files may since have been uploaded, or come from another source.
        if (current === undefined || current.kind !== "git" || current.hash !== row.hash || current.marketplace !== row.marketplace || JSON.stringify(current.source) !== JSON.stringify(row.source)) continue;
        try {
          if (!result?.ok) throw new Error(result?.reason ?? "The plugin could not be fetched.");
          await this.compare(current, result.plugins);
          this.d.store.setChecked(row.name, this.now());
        } catch (error) {
          this.log(`[import] checking ${row.name} failed: ${reasonOf(error)}`);
          this.d.store.setChecked(row.name, this.now(), reasonOf(error));
        }
      }
    }
  }

  private built(plugin: FetchedPlugin): BuiltPlugin {
    return buildPlugin({ name: plugin.name, version: plugin.version, files: plugin.files, entry: plugin.entry });
  }

  private install(row: Pick<PluginRow, "name" | "clot" | "marketplace" | "source" | "explicit">, copy: BuiltPlugin): void {
    this.d.store.put({ name: row.name, clot: row.clot, kind: "git", marketplace: row.marketplace, source: row.source, version: copy.version, hash: copy.hash, features: copy.features, explicit: row.explicit, checkedAt: this.now() }, copy.files);
  }

  /**
   * Brings one installed plugin to what was fetched, or holds it. The writes are made at once; what is then said, asked or
   * withdrawn is answered as `after`, so nothing else can come between a plugin's writes and its dependencies'.
   */
  private update(row: PluginRow, plugin: FetchedPlugin): { held: boolean; after(): Promise<void> } {
    const copy = this.built(plugin);
    const nothing = async () => undefined;
    if (copy.hash === row.hash && sameFeatures(copy.features, row.features)) {
      if (row.held) this.d.store.clearHeld(row.name);
      if (copy.version !== row.version) this.d.store.setVersion(row.name, copy.version);
      return { held: false, after: row.held ? () => this.d.withdraw(row.name, "the plugin is back at the installed version") : nothing };
    }
    const adds = added(copy.features, row.features);
    if (adds.hooks.length > 0 || adds.mcp.length > 0) {
      const same = row.held?.hash === copy.hash && sameFeatures(row.held.features, copy.features);
      if (same && row.held!.asked) return { held: true, after: nothing };
      if (!same) this.d.store.hold(row.name, { version: copy.version, hash: copy.hash, features: copy.features, asked: false }, copy.files);
      return {
        held: true,
        after: async () => {
          if (!same && row.held) await this.d.withdraw(row.name, "there is a newer version");
          if (await this.d.ask({ name: row.name, from: row.version, version: copy.version, hash: copy.hash, adds })) this.d.store.setHeldAsked(row.name);
        },
      };
    }
    this.install(row, copy);
    return {
      held: false,
      after: async () => {
        await this.d.withdraw(row.name, "the plugin was updated");
        await this.d.say(updatedLine(row.name, row.version, copy.version));
      },
    };
  }

  private async compare(row: PluginRow, plugins: FetchedPlugin[]): Promise<void> {
    const [main, ...rest] = plugins;
    if (!main) throw new Error("The plugin could not be fetched.");
    const built = rest.flatMap((plugin) => {
      const copy = this.built(plugin);
      return copy.empty === undefined ? [{ plugin, copy }] : [];
    });
    // One the user uploaded stays theirs, with what it needs: it does not update.
    const dependencies = reachedFrom(main, built, (plugin) => {
      const installed = this.d.store.get(plugin.name);
      return installed?.kind === "snapshot" && installed.marketplace === plugin.marketplace;
    });
    // Every name is checked before anything is installed or said.
    for (const { plugin } of dependencies) {
      const problem = this.d.store.nameProblem(plugin.name, plugin.marketplace);
      if (problem !== undefined) throw new Error(problem);
    }
    const updated = this.update(row, main);
    const after = [updated.after];
    // A held update leaves its dependencies as they are too: they are brought over once it is applied.
    if (!updated.held) {
      for (const { plugin, copy } of dependencies) {
        const installed = this.d.store.get(plugin.name);
        if (installed === undefined) this.install({ name: plugin.name, clot: null, marketplace: plugin.marketplace, source: row.source, explicit: false }, copy);
        else if (installed.kind === "git" && !installed.explicit) after.push(this.update(installed, plugin).after);
      }
      for (const plugin of [main, ...dependencies.map((d) => d.plugin)]) this.d.store.setDependencies(plugin.name, plugin.dependencies);
      for (const gone of this.d.store.sweepOrphans()) after.push(() => this.d.withdraw(gone, "the plugin was removed"));
    }
    for (const step of after) await step();
  }

  /** Puts a held copy in place, for the ask's Update or the button in Settings, and withdraws an open ask. */
  async applyHeld(name: string): Promise<{ from: string; to: string } | undefined> {
    const row = this.d.store.get(name);
    if (!row?.held) return undefined;
    const change = { from: row.version, to: row.held.version };
    if (!this.d.store.applyHeld(row.name)) return undefined;
    await this.d.withdraw(row.name, "the update was applied");
    // The release may need other plugins than before: it is checked again now rather than in a day. Not awaited: a fetch takes minutes.
    const applied = this.d.store.get(row.name);
    if (applied?.kind === "git" && applied.source !== null) {
      this.following = this.following
        .then(() => this.running)
        .then(() => this.checkRows([applied]))
        .catch((error) => this.log(`[import] checking ${applied.name} failed: ${reasonOf(error)}`));
    }
    return change;
  }

  /** Resolves when the checks that follow applied updates have ended. */
  settled(): Promise<void> {
    return this.following;
  }
}
