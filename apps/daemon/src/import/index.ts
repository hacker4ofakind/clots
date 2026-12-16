import path from "node:path";
import { FolderLocks, DockerMemoryFolders, type MemoryFolders } from "../agent/memory-folder.js";
import type { Store } from "../store.js";
import { PluginFetcher } from "./fetcher.js";
import { beyondNote, HeldMemories, type IncomingMemory, type ProjectMemoryFolders } from "./memories.js";
import { rulesPrompt } from "./rules.js";
import { ImportService } from "./service.js";
import { PluginUpdates } from "./updates.js";
import type { PluginUpdatePayload } from "../asks/plugin-update.js";
import { DockerPluginContainers, PluginSync, type PluginContainers } from "./sync.js";

/**
 * The importer, as the daemon uses it: this module alone is called from `daemon.ts`, so the order in which the parts act on a
 * Clot's start and before its turns is set, and tested, in one place.
 */
export interface ImporterDeps {
  store: Store;
  /** Whether any worker of the Clot is running: what it reads is not replaced under it. */
  workerRunning(clot: string): boolean;
  /** Whether a turn of the Clot is running: its memory folder is not written then. */
  isBusy(clot: string): boolean;
  /** `data/import`. */
  importDir?: string;
  /** Posts a note in a Clot's chat. */
  say(clot: string, text: string): Promise<void>;
  /** Whether the Clot is setting the user up with the setup chat. */
  settingUp?(clot: string): boolean;
  /** What an import brought over, as it ends. */
  onImported?(e: { importId: string; summary: string }): void;
  /** The configured Clots. */
  clots(): string[];
  /** The Clot image, which the fetch container is made from. */
  image(): string;
  fetcher?: PluginFetcher;
  /** Opens the held-update ask in the first Clot's chat; false when it could not be filed. */
  askUpdate(payload: PluginUpdatePayload): Promise<boolean>;
  /** Withdraws the open ask about a plugin. */
  withdrawUpdate(plugin: string, reason: string): Promise<void>;
  /** The Clot whose chat hears of updates. */
  firstClot(): string | undefined;
  containers?: PluginContainers;
  /** The Clots' memory folders, and the lock everything that writes them shares. */
  memoryFolders?: MemoryFolders;
  memoryLocks?: FolderLocks;
  now?(): number;
  log?(line: string): void;
}

/** The memory folders as the project memories' import reads and writes them: every file, and only new ones written. */
function projectFolders(folders: MemoryFolders): ProjectMemoryFolders {
  return {
    async readAll(clot) {
      const state = await folders.read(clot);
      return state && { files: state.files, index: state.index ?? "" };
    },
    writeAll: (clot, _dir, change) => folders.write(clot, { put: change.put, remove: [], index: change.index }),
  };
}

export function createImporter(d: ImporterDeps) {
  const sync = new PluginSync({ store: d.store.imports, containers: d.containers ?? new DockerPluginContainers(), workerRunning: d.workerRunning, ...(d.now ? { now: d.now } : {}), ...(d.log ? { log: d.log } : {}) });
  const locks = d.memoryLocks ?? new FolderLocks();
  const memories = new HeldMemories({
    store: d.store,
    dir: path.join(d.importDir ?? "data/import", "memory"),
    folders: projectFolders(d.memoryFolders ?? new DockerMemoryFolders()),
    locked: (clot, step) => locks.run(clot, step),
    isBusy: d.isBusy,
    ...(d.log ? { log: d.log } : {}),
  });
  const applyMemories = async (clot: string): Promise<void> => {
    const beyond = await memories.apply(clot);
    if (beyond > 0) await d.say(clot, beyondNote(beyond)).catch(() => undefined);
  };
  const holdMemories = (clot: string, files: IncomingMemory[], index?: string): Promise<number> => {
    memories.hold(clot, files, index);
    return memories.apply(clot);
  };
  const fetcher = d.fetcher ?? new PluginFetcher({ image: d.image, ...(d.log ? { log: d.log } : {}) });
  const updates = new PluginUpdates({
    store: d.store.imports,
    fetcher,
    say: async (text) => {
      const first = d.firstClot();
      if (first !== undefined) await d.say(first, text);
    },
    ask: d.askUpdate,
    withdraw: d.withdrawUpdate,
    ...(d.now ? { now: d.now } : {}),
    ...(d.log ? { log: d.log } : {}),
  });
  const service = new ImportService({
    store: d.store,
    fetcher,
    clots: d.clots,
    holdMemories,
    say: d.say,
    ...(d.onImported ? { onSummary: d.onImported } : {}),
    ...(d.settingUp ? { settingUp: d.settingUp } : {}),
    stagingDir: path.join(d.importDir ?? "data/import", "staging"),
    // A plugin imported again or removed is no longer waiting on the user.
    onReplaced: (plugin) => void d.withdrawUpdate(plugin, "the plugin was imported again or removed").catch(() => undefined),
    ...(d.now ? { now: d.now } : {}),
    ...(d.log ? { log: d.log } : {}),
  });
  return {
    service,
    /** Checks the git plugins for newer versions: shortly after the Clots are ready, then daily. */
    startUpdates: (): void => updates.start(),
    /** Applies a held update, for the ask's Update or Settings' button; what it changed from and to, or undefined with none. */
    applyHeld: (plugin: string) => updates.applyHeld(plugin),
    /** At the daemon's start: removes the fetch containers a stopped daemon left, and forgets old jobs and uploads now and then. */
    start: (): void => {
      void fetcher.removeLeftovers();
      setInterval(() => service.sweep(), 5 * 60_000).unref();
    },
    /** Once the Clot's container is running, before its first turn: the plugins, in a container that may be new. Never throws. */
    atStart: (clot: string): Promise<void> => sync.atStart(clot),
    /** Once at the Clot's start, after its global memories were first looked at: the project memories held for it. Never throws. */
    afterStart: (clot: string): Promise<void> => applyMemories(clot),
    /** Before each main-session turn, after the global memories. Never throws. */
    beforeTurn: async (clot: string): Promise<void> => {
      await applyMemories(clot);
      await sync.beforeTurn(clot);
    },
    /** Keeps project memories for a Clot, and writes them at once when it is between turns. Answers how many are beyond what is read of MEMORY.md. */
    holdMemories,
    /** The block of the system prompt with the user's rules, "" when there are none. */
    userRules: (): string => rulesPrompt(d.store.imports.rules()),
    /** The imported plugin folders a session of this Clot is given. */
    pluginDirs: (clot: string): string[] => sync.dirs(clot),
    sync,
  };
}

export type Importer = ReturnType<typeof createImporter>;

export { beyondNote };
