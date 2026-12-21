import { FolderLocks, type MemoryFolders } from "./agent/memory-folder.js";
import type { MemoryPayload } from "./asks/memory.js";
import { labelOf } from "./clot-name.js";
import { holdsSecret } from "./improvements/screen.js";
import { keyOf, SHARED_LAYER } from "./improvements/resources.js";
import { frontMatter, indexLine, isGlobalFile, withEntry, withGlobalBlock } from "./memory-index.js";
import type { MemoryChangeRow, Store } from "./store.js";

export interface GlobalMemoryDeps {
  store: Store;
  folders: MemoryFolders;
  /** One lock per Clot's folder, shared with everything else that writes there. */
  locks?: FolderLocks;
  /** Every Clot the daemon runs: each gets the global memories. */
  clots: string[];
  /** Posts in a Clot's live channel. Never throws. */
  say: (clot: string, text: string) => Promise<void>;
  /** Withdraws a question about an outsider's memory that no longer asks anything. */
  asks: { withdraw(id: number, reason: string): Promise<boolean> };
  now?: () => number;
  /** Values of the daemon's own that must not be passed on. */
  secrets?: () => string[];
  /** How long to wait between tries at a folder before a turn. */
  retryMs?: number;
}

/** How many times a folder is tried before a turn is held back for it. */
const TRIES = 3;

/**
 * A change still to be made to a file of a Clot's own memory, written down with whatever called for it: it is made to a file
 * that still holds `expect` (null: no file), and `text` is what it holds then (null: it goes).
 */
export interface FileChange {
  clot: string;
  file: string;
  expect: string | null;
  text: string | null;
}

/** The state key of a file change not yet made. */
const FILE = "memory-file:";

/** A file's name in the user's eyes: its front matter's `name`, or the file name. */
export const memoryTitle = (file: string, text: string | null | undefined) => (text ? frontMatter(text).name : undefined) ?? file;

/**
 * The global memories: copied into every Clot's memory folder, where only the daemon can write. What is in force is kept by
 * the daemon, with each Clot's own versions of some of them; the folders are copies of that, brought up to date before each
 * turn and after it. A change is made only through an approved proposal, `/memory undo` or the answer to a question asked
 * before proposals. What is found in a folder that was never approved is set aside, never taken up.
 *
 * Changes to what is in force run one at a time (`serial`); each folder is written under its own lock, taken after that queue.
 */
export class GlobalMemory {
  private queue: Promise<unknown> = Promise.resolve();
  private locks: FolderLocks;

  constructor(private d: GlobalMemoryDeps) {
    this.locks = d.locks ?? new FolderLocks();
  }

  serial<T>(step: () => Promise<T>): Promise<T> {
    const result = this.queue.then(step);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** The global memories a Clot sees: those in force, with its own versions, and without those hidden from it. */
  effective(clot: string): Map<string, string> {
    const seen = this.d.store.approvedMemories();
    for (const [file, text] of this.d.store.improvements.overrides(clot)) {
      if (text === null) seen.delete(file);
      else seen.set(file, text);
    }
    return new Map([...seen].sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  /** Brings a Clot's folder up to date before its turn. Never throws: a failed sync is tried again before the next turn. */
  beforeTurn(clot: string): Promise<void> {
    return this.sync(clot).catch((error) => console.error(`[${clot}] syncing global memories failed:`, error));
  }

  /** Looks at a Clot's folder after its turn, and once at startup. Never throws. */
  afterTurn(clot: string): Promise<void> {
    return this.sync(clot).catch((error) => console.error(`[${clot}] checking global memories failed:`, error));
  }

  /** Whether a Clot's folder holds what it should: what waits for it is tried a few times. A turn is held back while it cannot. */
  async ready(clot: string): Promise<boolean> {
    for (let attempt = 1; this.behind(clot); attempt += 1) {
      try {
        await this.sync(clot);
      } catch (error) {
        console.error(`[${clot}] bringing its memory up to date failed:`, error);
        if (attempt >= TRIES) return false;
        await new Promise((resolve) => setTimeout(resolve, (this.d.retryMs ?? 500) * attempt));
      }
    }
    return true;
  }

  /** Writes down a change to a Clot's own file, in the caller's transaction. The next sync of its folder makes it. */
  journal(id: string, change: FileChange): void {
    this.d.store.setState(`${FILE}${id}`, JSON.stringify(change));
  }

  /** Drops a change that is no longer wanted. */
  unjournal(id: string): void {
    this.d.store.deleteState(`${FILE}${id}`);
  }

  private journaled(clot: string): { key: string; value: string; change: FileChange }[] {
    return this.d.store
      .statesWithPrefix(FILE)
      .map(({ key, value }) => ({ key, value, change: JSON.parse(value) as FileChange }))
      .filter((entry) => entry.change.clot === clot);
  }

  /** Whether anything waits to be written into a Clot's folder. */
  private behind(clot: string): boolean {
    return this.d.store.memoryRestores(clot).length > 0 || this.journaled(clot).length > 0;
  }

  /**
   * Makes the journaled changes to a Clot's own files, under its folder's lock. A file that holds neither what is expected nor
   * what it should hold has changed since and is left. One already changed may still lack its line in `MEMORY.md`, or keep it.
   */
  private async finishFiles(clot: string, entries: { key: string; value: string; change: FileChange }[]): Promise<void> {
    const { store, folders } = this.d;
    for (const { key, value, change } of entries) {
      // One dropped or replaced since the snapshot waits for the next pass.
      if (store.getState(key) !== value) continue;
      const { file, expect, text } = change;
      const state = await folders.read(clot);
      const now = state?.files.get(file) ?? null;
      if (now === expect || now === text) {
        const old = state?.index ?? "";
        // A line the memory already has keeps the words it has.
        const linked = now === text && text !== null && withEntry(old, file, null) !== old;
        const index = linked ? old : withEntry(old, file, text === null ? null : indexLine(file, text));
        if (now !== text || index !== old) {
          await folders.write(clot, { put: now === text || text === null ? {} : { [file]: text }, remove: text === null && now !== null ? [file] : [], ...(index === old ? {} : { index }) });
        }
      }
      if (store.getState(key) === value) store.deleteState(key);
    }
  }

  /** Writes every folder that is waiting, each on its own, so one that does not answer holds up no other. */
  async replicate(): Promise<void> {
    await Promise.all(this.d.clots.filter((clot) => this.behind(clot)).map((clot) => this.beforeTurn(clot)));
  }

  /**
   * Makes a Clot's folder hold what it should, and the daemon's block in `MEMORY.md` list it. A global memory there that is
   * none the daemon ever put in force is kept aside before it is replaced. The Clot's own files are left as they are.
   */
  sync(clot: string): Promise<void> {
    return this.locks.run(clot, async () => {
      const { store, folders } = this.d;
      // Read together with the marks: what is written is at least what they were made for.
      const marks = store.memoryRestoreMarks(clot);
      const journal = this.journaled(clot);
      const effective = this.effective(clot);
      const state = (await folders.read(clot)) ?? { files: new Map<string, string>(), index: null };
      const put: Record<string, string> = {};
      const remove: string[] = [];
      const drifted: string[] = [];
      for (const file of new Set([...effective.keys(), ...[...state.files.keys()].filter(isGlobalFile)])) {
        const want = effective.get(file);
        const have = state.files.get(file);
        if (want === have) continue;
        if (have !== undefined && !this.known(clot, file, have) && store.improvements.quarantine(clot, file, have, this.now())) drifted.push(file);
        if (want === undefined) remove.push(file);
        else put[file] = want;
      }
      const oldIndex = state.index ?? "";
      const index = withBlock(oldIndex, effective);
      for (const file of drifted) {
        await this.d.say(clot, `A global memory file, \`${file}\`, held text you had not approved. I set it aside and put the approved version back. Ask me to propose it if you want it.`);
      }
      if (Object.keys(put).length > 0 || remove.length > 0 || index !== oldIndex) {
        await folders.write(clot, { put, remove, ...(index !== oldIndex ? { index } : {}) });
      }
      store.clearMemoryRestores(clot, marks);
      // After the global copies, so a memory that moves to every Clot is there before the Clot's own goes.
      await this.finishFiles(clot, journal);
    });
  }

  /** Whether a text is one the daemon put there once, or one it is asking about: then a folder holding it is only behind. */
  private known(clot: string, file: string, text: string): boolean {
    const { store } = this.d;
    if (store.approvedMemories().get(file) === text || store.memoryTexts(file).includes(text) || store.improvements.overrideTexts(file).includes(text)) return true;
    return store.openAsks(clot).some((ask) => ask.kind === "memory" && (ask.payload as MemoryPayload).file === file && (ask.payload as MemoryPayload).text === text);
  }

  /** Answers `/memory`. */
  list(clot?: string): string {
    const approved = [...this.d.store.approvedMemories()];
    const own = clot === undefined ? new Map<string, string | null>() : this.d.store.improvements.overrides(clot);
    const lines = approved.map(([file, text]) => {
      const { description } = frontMatter(text);
      const version = own.get(file);
      const note = version === undefined ? "" : version === null ? " (hidden from this Clot)" : " (this Clot keeps its own version)";
      return `- ${memoryTitle(file, text)} (\`${file}\`)${description === undefined ? "" : `: ${description}`}${note}`;
    });
    for (const [file, text] of own) if (text !== null && !this.d.store.approvedMemories().has(file)) lines.push(`- ${memoryTitle(file, text)} (\`${file}\`): this Clot's own version of a removed global memory`);
    return lines.length === 0 ? "No global memories are in force." : ["Global memories in force:", ...lines].join("\n");
  }

  /**
   * Answers `/memory undo`, once for each command: it reverts the change that was the latest when the command was given. A
   * command run again after a stop gets the reply it got, and undoes nothing more.
   */
  undo(commandId: string): Promise<string> {
    const { store } = this.d;
    // Chosen and written down before anything waits: a change made while this one is queued is not the one undone.
    if (!store.improvements.command(commandId)) store.improvements.journalCommand(commandId, store.lastMemoryChange()?.id ?? null);
    return this.serial(async () => {
      const command = store.improvements.command(commandId)!;
      if (command.reply !== null) return command.reply;
      const reply = store.inTransaction(() => {
        const said = this.revert(command.changeId);
        store.improvements.finishCommand(commandId, said);
        return said;
      });
      await this.withdrawMoot();
      void this.replicate();
      return reply;
    });
  }

  /** Store writes only: the reversal of one change, with what follows from it. Returns what the user is told. */
  private revert(changeId: number | null): string {
    const { store } = this.d;
    if (changeId === null) return "There is no global memory change left to undo.";
    const change = store.memoryChange(changeId);
    if (!change) return "That global memory change was already undone.";
    if (this.d.clots.some((clot) => store.openAsks(clot).some((ask) => ask.kind === "memory" && (ask.payload as MemoryPayload).file === change.file))) {
      return `\`${change.file}\` has a question waiting for your answer. Answer it first, then undo.`;
    }
    if ((store.approvedMemories().get(change.file) ?? null) !== change.newText) return `\`${change.file}\` has changed since, so nothing was undone.`;
    // Part of a change across formats goes back only with the rest of it, on a card of its own.
    const coupled = change.proposalId !== null && (store.improvements.latest(change.proposalId)?.plans.length ?? 0) > 0 ? change.proposalId : store.journal.holder(keyOf({ family: "memory", authority: "memory", id: change.file, layer: SHARED_LAYER }));
    if (coupled !== undefined) return `\`${change.file}\` is part of a larger change (proposal #${coupled}), so it is not undone on its own. Ask ${labelOf(store.improvements.latest(coupled)!.clot)} to undo that change.`;
    store.undoMemoryChange(change);
    if (change.proposalId !== null) this.revertLocal(change.proposalId);
    this.spread(change.file, change.newText, change.oldText);
    return `Undid ${undoneWhat(change)}.`;
  }

  /** Store writes only: what the proposal behind a change did to its own Clot's memory is taken back with it. */
  private revertLocal(proposalId: number): void {
    const { store } = this.d;
    store.improvements.reversedByCommand(proposalId, this.now());
    const p = store.improvements.latest(proposalId);
    const made = p?.variants.find((v) => v.scope === p.chosen);
    if (!p || !made) return;
    // A removal still waiting is called off by the return that replaces it here.
    if (made.moves) this.journal(`move-${p.id}`, { clot: p.clot, file: made.moves.file, expect: null, text: made.moves.before });
    if (made.restores) this.journal(`move-${p.id}`, { clot: p.clot, file: made.restores.file, expect: made.restores.text, text: null });
    // The version a reversal gave back goes again, unless it has been changed since.
    const own = store.improvements.overrides(p.clot);
    if (made.returns && own.has(made.file) && own.get(made.file) === made.returns.text) store.improvements.setOverride(p.clot, made.file, undefined, this.now());
    // A version of its own made since is newer, and stays.
    if (made.drops && !store.improvements.overrides(p.clot).has(made.file)) store.improvements.setOverride(p.clot, made.file, made.drops.text, this.now());
  }

  /**
   * Store writes only, so that they join a caller's transaction: marks every folder for a changed file and leaves each Clot
   * but `from` a note about it, replacing an earlier one about the same file that it has not been given.
   */
  spread(file: string, oldText: string | null, newText: string | null, from?: string): void {
    const { store } = this.d;
    // Numbered in the order changes and reversals happen, so that a later outcome replaces an earlier one.
    const revision = store.nextCounter("memory-note-revision");
    for (const clot of this.d.clots) {
      store.addMemoryRestore(clot, file);
      if (clot === from) continue;
      const own = store.improvements.overrides(clot).has(file);
      store.improvements.queue(clot, `memory:${file}`, revision, own ? `The global memory ${this.named(file, newText ?? oldText)} changed, but you keep your own version of it, which stays in place.` : this.spreadNote(file, oldText, newText));
    }
  }

  private named(file: string, text: string | null): string {
    const title = memoryTitle(file, text);
    return this.holdsSecret(title) ? `(${file})` : `"${title}" (${file})`;
  }

  /** Whether a text looks like, or holds, a credential. */
  holdsSecret(text: string): boolean {
    return holdsSecret(text, this.d.secrets?.() ?? []);
  }

  /** The note a Clot gets when a global memory changes: what changed, why it matters and where it is, and nothing private. */
  private spreadNote(file: string, oldText: string | null, newText: string | null): string {
    const name = this.named(file, newText ?? oldText);
    if (newText === null) return `The global memory ${name} was removed. Stop acting on it.`;
    const about = frontMatter(newText).description;
    const why = about === undefined || this.holdsSecret(about) ? "" : ` It is about: ${about}.`;
    if (oldText === null) return `A global memory was added: ${name}.${why} It is listed in your MEMORY.md.`;
    return `The global memory ${name} was changed.${why} Read it again before relying on it.`;
  }

  /** Withdraws the questions about outsiders' memories that the current state has overtaken. */
  async withdrawMoot(): Promise<void> {
    for (const clot of this.d.clots) {
      for (const ask of this.d.store.openAsks(clot)) {
        if (ask.kind !== "memory" || ask.state !== "open") continue;
        const reason = this.moot(clot, ask.payload as MemoryPayload);
        if (reason !== undefined) await this.d.asks.withdraw(ask.id, reason);
      }
    }
  }

  /**
   * Why an outsider's memory asked about before proposals can no longer be answered: the memory it would change is not the
   * one it was asked against. Undefined while it still asks what it did.
   */
  moot(clot: string, p: MemoryPayload): string | undefined {
    if (this.holdsSecret(p.text) || this.holdsSecret(p.file)) return "it holds what looks like a password, token or key";
    const current = this.d.store.approvedMemories().get(p.file);
    if (current === p.text) return "it is in force already";
    if (current !== p.approved) return "the global memory has changed since";
    if (this.d.store.improvements.overrides(clot).has(p.file)) return `${clot} has its own version of it since`;
    return undefined;
  }

  /** Carries out the user's answer to a memory from an outsider's turn. Returns the note for the writing Clot and the line for its channel. */
  async resolve(clot: string, p: MemoryPayload, answer: "yes" | "no"): Promise<{ note: string; line: string }> {
    const said = await this.serial(async () => {
      const { store } = this.d;
      const file = this.holdsSecret(p.file) ? "name not shown" : p.file;
      const title = memoryTitle(p.file, p.text);
      const name = this.holdsSecret(title) ? file : title;
      const conflict = this.moot(clot, p);
      if (answer === "yes" && conflict === undefined) {
        store.inTransaction(() => {
          const old = store.approvedMemories().get(p.file) ?? null;
          store.applyMemoryChange(p.file, p.text, clot);
          this.spread(p.file, old, p.text, clot);
        });
        return { note: `The user approved the global memory ${name} (${file}). It is now in every Clot's memory.`, line: `Approved. ${appliedLine(file, p.text, p.approved)}` };
      }
      store.addMemoryRestore(clot, p.file);
      if (answer === "yes") return { note: `The global memory you wrote, ${name} (${file}), was not applied: ${conflict}. Propose it again if it is still worth having.`, line: `Not applied: global memory ${name} (\`${file}\`), because ${conflict}.` };
      return {
        note: `The user declined the global memory you wrote, ${name} (${file}). Do not propose it again unless the user asks.`,
        line: `Declined: global memory ${name} (\`${file}\`).`,
      };
    });
    // The folders are written outside the queue: the writer's first, then the others on their own.
    await this.beforeTurn(clot);
    void this.replicate();
    return said;
  }

  /** Marks the writing Clot's copy of a file asked about to be put back to what is in force; the folder is written soon after. */
  restore(clot: string, p: MemoryPayload): void {
    // Recorded at once, in the caller's transaction.
    this.d.store.addMemoryRestore(clot, p.file);
    // Once the caller's transaction is done.
    void Promise.resolve().then(() => this.beforeTurn(clot));
  }

  /** Whether this text of the file is the one in force. */
  inForce(p: MemoryPayload): boolean {
    return this.d.store.approvedMemories().get(p.file) === p.text;
  }
}

/** The line the writing Clot's channel gets when an outsider's memory is put in force. */
function appliedLine(file: string, text: string, old: string | undefined): string {
  return `Global memory ${old === undefined ? "added" : "changed"} for every Clot: ${memoryTitle(file, text)} (\`${file}\`).`;
}

/** `MEMORY.md` with the daemon's block listing the global memories the Clot sees. */
export function withBlock(index: string, memories: Map<string, string>): string {
  return withGlobalBlock(index, [...memories].map(([file, text]) => indexLine(file, text)));
}

/** What `/memory undo` reverted, in words. */
function undoneWhat(change: MemoryChangeRow): string {
  const name = memoryTitle(change.file, change.newText ?? change.oldText);
  if (change.oldText === null) return `the addition of global memory ${name} (\`${change.file}\`)`;
  if (change.newText === null) return `the removal of global memory ${name} (\`${change.file}\`)`;
  return `the change to global memory ${name} (\`${change.file}\`)`;
}
