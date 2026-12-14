import fs from "node:fs";
import path from "node:path";
import { containerName, importedPluginHashes, installImportedPlugin, PLUGINS_DIR, removeImportedPlugin, writeManagedSettings } from "../agent/container.js";
import { slugOf } from "../clot-name.js";
import type { ImportStore, Wanted } from "./store.js";

/**
 * Brings each Clot's container to the set of imported plugins: at every start, since the folder is in the container's own layer
 * and a recreated container is empty, and before the next turn after an import, a removal or an update. A container whose
 * managed settings cannot be written gets none, and a session is only ever given folders synced into its container.
 */

export interface PluginContainers {
  /** Writes `/etc/claude-code/managed-settings.json`, which stops hooks from files, inline commands in skills and MCP servers from a project's or the user's settings. */
  managedSettings(clot: string): Promise<void>;
  /** The plugin folders in the container, each with the hash its copy holds ("" when it holds none). */
  hashes(clot: string): Promise<Map<string, string>>;
  /** Copies a host folder in as the plugin's folder, replacing what is there. */
  install(clot: string, name: string, dir: string): Promise<void>;
  remove(clot: string, name: string): Promise<void>;
}

/** How long after a failure a container is left alone before it is tried again. */
const RETRY_MS = 10 * 60_000;

interface State {
  managed: boolean;
  /** Plugin folders in the container, with the hash each holds. */
  have: Map<string, string>;
  /** The set's revision the container was brought to; undefined while something waits or failed. */
  revision?: number;
  failedAt?: number;
  /** Why a plugin could not be copied, by name; "*" when the container could not be looked at. */
  problems: Map<string, string>;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);

export class PluginSync {
  private states = new Map<string, State>();
  private queue = new Map<string, Promise<void>>();
  private names = new Map<string, string>();

  constructor(
    private d: { store: ImportStore; containers: PluginContainers; workerRunning(clot: string): boolean; now?(): number; log?(line: string): void },
  ) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private log(line: string): void {
    (this.d.log ?? console.warn)(line);
  }

  /** One step at a time per container. Never rejects. */
  private run(clot: string, fresh: boolean): Promise<void> {
    const key = slugOf(clot);
    this.names.set(key, clot);
    const next = (this.queue.get(key) ?? Promise.resolve())
      .then(() => this.sync(clot, fresh))
      .catch((error) => this.log(`[${clot}] copying imported plugins failed: ${reasonOf(error)}`));
    this.queue.set(key, next);
    return next;
  }

  atStart(clot: string): Promise<void> {
    return this.run(clot, true);
  }

  beforeTurn(clot: string): Promise<void> {
    return this.run(clot, false);
  }

  private async sync(clot: string, fresh: boolean): Promise<void> {
    const key = slugOf(clot);
    let state = this.states.get(key);
    if (fresh || state === undefined) {
      state = { managed: false, have: new Map(), problems: new Map() };
      this.states.set(key, state);
    } else {
      if (state.failedAt !== undefined && this.now() - state.failedAt < RETRY_MS) return;
      if (state.failedAt === undefined && state.revision === this.d.store.revision()) return;
    }
    const revision = this.d.store.revision();
    state.revision = undefined;
    state.failedAt = undefined;
    state.problems.clear();
    const failed = (plugin: string, error: unknown) => {
      state.problems.set(plugin, reasonOf(error));
      state.failedAt = this.now();
      this.log(`[${clot}] imported plugin ${plugin === "*" ? "folder" : plugin}: ${reasonOf(error)}`);
    };
    try {
      if (!state.managed) {
        await this.d.containers.managedSettings(clot);
        state.managed = true;
      }
      state.have = await this.d.containers.hashes(clot);
    } catch (error) {
      failed("*", error);
      return;
    }
    const wanted = this.d.store.wantedFor(clot);
    let waiting = false;
    // A worker's session, or a side session, reads the plugin folders it started with: nothing it may be reading is replaced or removed.
    const busy = () => this.d.workerRunning(clot);
    for (const plugin of wanted) {
      if (state.have.get(plugin.name) === plugin.hash) continue;
      if (state.have.has(plugin.name) && busy()) {
        waiting = true;
        continue;
      }
      try {
        await this.d.containers.install(clot, plugin.name, plugin.dir);
        state.have.set(plugin.name, plugin.hash);
      } catch (error) {
        // A failed copy leaves no usable folder behind unless the old one was never touched; the next try reads what is there.
        state.have.delete(plugin.name);
        failed(plugin.name, error);
      }
    }
    for (const name of [...state.have.keys()]) {
      if (wanted.some((w: Wanted) => w.name === name)) continue;
      if (busy()) {
        waiting = true;
        continue;
      }
      try {
        await this.d.containers.remove(clot, name);
        state.have.delete(name);
      } catch (error) {
        failed(name, error);
      }
    }
    if (!waiting && state.failedAt === undefined) state.revision = revision;
  }

  /** The folders a session of this Clot is given: wanted now, and synced into its container. */
  dirs(clot: string): string[] {
    const state = this.states.get(slugOf(clot));
    if (!state?.managed) return [];
    return this.d.store
      .wantedFor(clot)
      .filter((w) => state.have.has(w.name))
      .map((w) => `${PLUGINS_DIR}/${w.name}`);
  }

  /** The containers a plugin could not be copied into, and why. */
  errors(plugin: string): { clot: string; reason: string }[] {
    const out: { clot: string; reason: string }[] = [];
    for (const [key, state] of this.states) {
      const reason = state.problems.get(plugin) ?? (this.d.store.wantedFor(this.names.get(key)!).some((w) => w.name === plugin) ? state.problems.get("*") : undefined);
      if (reason !== undefined) out.push({ clot: this.names.get(key)!, reason });
    }
    return out;
  }

  /** Forgets a Clot that is no more. */
  forget(clot: string): void {
    this.states.delete(slugOf(clot));
  }
}

/** Each Clot's plugin folders in its container, through docker. */
export class DockerPluginContainers implements PluginContainers {
  managedSettings(clot: string): Promise<void> {
    return writeManagedSettings(containerName(clot));
  }

  hashes(clot: string): Promise<Map<string, string>> {
    return importedPluginHashes(containerName(clot));
  }

  install(clot: string, name: string, dir: string): Promise<void> {
    const bytes = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).reduce((sum, entry) => (entry.isFile() ? sum + fs.statSync(path.join(entry.parentPath, entry.name)).size : sum), 0);
    return installImportedPlugin(containerName(clot), name, dir, bytes);
  }

  remove(clot: string, name: string): Promise<void> {
    return removeImportedPlugin(containerName(clot), name);
  }
}
