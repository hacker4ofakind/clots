import type { MemoryFolders } from "./agent/memory-folder.js";
import { CHANGED_AGAIN, type MemoryPayload } from "./asks/memory.js";
import { compareFolder, type MemoryAction } from "./memory-compare.js";
import { frontMatter, indexLine, withGlobalBlock } from "./memory-index.js";
import type { AskRow, MemoryChangeRow, Store } from "./store.js";

export interface GlobalMemoryDeps {
  store: Store;
  folders: MemoryFolders;
  /** Every Clot the daemon runs: each one's folder is where its own changes come from, and each gets the others'. */
  clots: string[];
  /** Posts in a Clot's live channel. Never throws. */
  say: (clot: string, text: string) => Promise<void>;
  /** Whether a turn of this Clot is running. */
  isBusy: (clot: string) => boolean;
  /** Puts a memory from an outsider's turn to the user, in the writing Clot's chat, and withdraws such a question. */
  asks: {
    open(clot: string, payload: MemoryPayload): Promise<string>;
    withdraw(id: number, reason: string): Promise<boolean>;
  };
}

/** A file's name in the user's eyes: its front matter's `name`, or the file name. */
const title = (file: string, text: string | null | undefined) => (text ? frontMatter(text).name : undefined) ?? file;

/**
 * The global memories: what any Clot writes in its `global-clot-` files, copied into every other
 * Clot's memory folder. A change is applied at once and posted with its undo, since only the
 * user's Clots see it. One written in a turn an outsider's text started is asked first.
 * Everything it does runs one step at a time, so a check, an answer and an undo never overlap.
 *
 * Each Clot's folder is where its own changes come from. The daemon never rewrites a folder under
 * its Clot: a copy is put back only when the user declined or undid it, or when another Clot's
 * change has to reach this one. Those files are marked for the Clot, and written at its next
 * sync, before its next turn or at the check that ends its running one.
 */
export class GlobalMemory {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private d: GlobalMemoryDeps) {}

  private serial<T>(step: () => Promise<T>): Promise<T> {
    const result = this.queue.then(step);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Brings a Clot's folder up to date before its turn. Never throws: a failed sync is tried again before the next turn. */
  beforeTurn(clot: string): Promise<void> {
    return this.serial(async () => {
      await this.sync(clot).catch((error) => console.error(`[${clot}] syncing global memories failed:`, error));
    });
  }

  /** Looks at a Clot's folder after its turn, and once at startup. outsider: the turn came from an outsider's text. Never throws. */
  afterTurn(clot: string, o: { outsider: boolean } = { outsider: false }): Promise<void> {
    return this.serial(async () => {
      try {
        await this.check(clot, o.outsider);
      } catch (error) {
        console.error(`[${clot}] checking global memories failed:`, error);
      }
    });
  }

  /** Answers `/memory`. */
  list(): string {
    const approved = [...this.d.store.approvedMemories()];
    return [
      approved.length === 0 ? "No global memories are in force." : "Global memories in force:",
      ...approved.map(([file, text]) => {
        const { description } = frontMatter(text);
        return `- ${title(file, text)} (\`${file}\`)${description === undefined ? "" : `: ${description}`}`;
      }),
    ].join("\n");
  }

  /** Answers `/memory undo`: reverts the latest change that spread. */
  undo(): Promise<string> {
    return this.serial(async () => {
      const { store } = this.d;
      const change = store.lastMemoryChange();
      if (!change) return "There is no global memory change left to undo.";
      if (this.d.clots.some((clot) => this.openAsks(clot).some((ask) => ask.payload.file === change.file))) {
        return `\`${change.file}\` has a question waiting for your answer. Answer it first, then undo.`;
      }
      store.undoMemoryChange(change);
      const what = undoneWhat(change);
      // Every folder is put back to match, the writer's too: its copy is the change that was just undone.
      for (const clot of this.d.clots) store.addMemoryRestore(clot, change.file);
      this.noteOthers(change.clot, spreadNote(change.file, change.newText, change.oldText));
      if (change.clot !== null && this.d.clots.includes(change.clot)) {
        store.addNote(change.clot, `The user undid ${what}. Your copy was put back to match. Do not write it again unless the user asks.`);
        await this.restoreNow(change.clot);
      }
      return `Undid ${what}.`;
    });
  }

  /** Carries out the user's answer to a memory from an outsider's turn. Returns the note for the writing Clot and the line for its channel. */
  resolve(clot: string, p: MemoryPayload, answer: "yes" | "no"): Promise<{ note: string; line: string }> {
    return this.serial(async () => {
      const { store } = this.d;
      const name = title(p.file, p.text);
      const old = store.approvedMemories().get(p.file);
      if (answer === "yes") {
        this.apply(clot, p.file, p.text, old);
        return { note: `The user approved the global memory ${name} (${p.file}). It is now in every Clot's memory.`, line: `Approved. ${appliedLine(p.file, p.text, old)}` };
      }
      store.addMemoryRestore(clot, p.file);
      await this.restoreNow(clot);
      return {
        note: `The user declined the global memory you wrote, ${name} (${p.file}). Your copy was ${old === undefined ? "removed" : "put back to the text in force"}. Do not write it again unless the user asks.`,
        line: `Declined: global memory ${name} (\`${p.file}\`).`,
      };
    });
  }

  /** Puts the writing Clot's copy of a file asked about back to the text in force, now or after its running turn. */
  restore(clot: string, p: MemoryPayload): void {
    // Recorded at once, in the caller's transaction; the folder is written after the step running now, which may be the check that withdrew it.
    this.d.store.addMemoryRestore(clot, p.file);
    void this.serial(() => this.restoreNow(clot));
  }

  /** Whether this text of the file is the one in force. */
  inForce(p: MemoryPayload): boolean {
    return this.d.store.approvedMemories().get(p.file) === p.text;
  }

  private openAsks(clot: string): AskRow<MemoryPayload>[] {
    return this.d.store.openAsks(clot).filter((ask) => ask.kind === "memory") as AskRow<MemoryPayload>[];
  }

  /**
   * Makes a Clot's folder carry what was marked for it: each file marked is written as in force, or removed when none is, and
   * the daemon's block in `MEMORY.md` is brought up to date. The Clot's own files are where its changes come from, so nothing else
   * is touched, unless its folder is missing: then the whole set in force is written. Returns the global memories the folder holds afterwards.
   */
  private async sync(clot: string): Promise<Map<string, string>> {
    const { store, folders } = this.d;
    const approved = store.approvedMemories();
    const state = await folders.read(clot);
    const files = new Map(state?.files ?? []);
    const put: Record<string, string> = {};
    const remove: string[] = [];
    const restores = store.memoryRestores(clot);

    const wanted = state === undefined ? new Set([...approved.keys(), ...files.keys()]) : new Set(restores);
    for (const file of wanted) {
      const text = approved.get(file);
      if (text === undefined) {
        if (files.has(file)) remove.push(file);
      } else if (files.get(file) !== text) {
        put[file] = text;
      }
    }

    const oldIndex = state?.index ?? "";
    const index = withBlock(oldIndex, approved);
    if (Object.keys(put).length > 0 || remove.length > 0 || index !== oldIndex) {
      await folders.write(clot, { put, remove, ...(index !== oldIndex ? { index } : {}) });
    }
    store.clearMemoryRestores(clot, state === undefined ? store.memoryRestores(clot) : restores);
    for (const [file, text] of Object.entries(put)) files.set(file, text);
    for (const file of remove) files.delete(file);
    return files;
  }

  /** Puts back a Clot's marked copies now, unless a turn of it is running: then after that turn. */
  private async restoreNow(clot: string): Promise<void> {
    if (this.d.isBusy(clot)) return;
    await this.sync(clot).catch((error) => console.error(`[${clot}] putting back global memories failed:`, error));
  }

  private async check(clot: string, outsider: boolean): Promise<void> {
    const { store } = this.d;
    // What was marked for this Clot is written first (a declined copy, another Clot's change), so none is taken for a change of its own.
    const folder = await this.sync(clot);
    const asked = this.openAsks(clot);
    // A question whose file is gone, or back to the text in force, no longer asks anything.
    for (const ask of asked) {
      const now = folder.get(ask.payload.file);
      if (now === undefined || now === store.approvedMemories().get(ask.payload.file)) await this.d.asks.withdraw(ask.id, `${clot} has since removed it or put it back`);
    }
    for (const action of compareFolder(folder, store.approvedMemories())) await this.carryOut(clot, action, outsider, asked);
  }

  private async carryOut(clot: string, action: MemoryAction, outsider: boolean, asked: AskRow<MemoryPayload>[]): Promise<void> {
    const { store } = this.d;
    if (action.kind === "delete") {
      // A deletion only takes away: it applies at once in every turn.
      const text = store.approvedMemories().get(action.file);
      store.applyMemoryChange(action.file, null, clot);
      this.spread(clot, action.file, spreadNote(action.file, text ?? null, null));
      await this.d.say(clot, `Global memory removed from every Clot: ${title(action.file, text)} (\`${action.file}\`). \`/memory undo\` brings it back.`);
      return;
    }
    const open = asked.find((ask) => ask.payload.file === action.file);
    // Still waiting for the answer about this very text: a later, untainted turn does not apply it.
    if (open?.payload.text === action.text) return;
    if (open) await this.d.asks.withdraw(open.id, CHANGED_AGAIN);
    if (outsider || open) {
      // Written in an outsider's turn, or changed again while one was asked: the user is asked about the new text.
      await this.d.asks.open(clot, { file: action.file, text: action.text, ...(action.approved === undefined ? {} : { approved: action.approved }) });
      // Not asked (the limit reached, say): the copy is put back, so no later check applies it unasked.
      if (!this.openAsks(clot).some((ask) => ask.payload.file === action.file && ask.payload.text === action.text)) this.restore(clot, { file: action.file, text: action.text });
      return;
    }
    this.apply(clot, action.file, action.text, action.approved);
    await this.d.say(clot, `${appliedLine(action.file, action.text, action.approved)} \`/memory undo\` takes it back.`);
  }

  private apply(clot: string, file: string, text: string, old: string | undefined): void {
    this.d.store.applyMemoryChange(file, text, clot);
    this.spread(clot, file, spreadNote(file, old ?? null, text));
  }

  /** Marks a file for every Clot but the one it came from, and leaves each a note. */
  private spread(from: string, file: string, note: string): void {
    for (const clot of this.d.clots) if (clot !== from) this.d.store.addMemoryRestore(clot, file);
    this.noteOthers(from, note);
  }

  /** Leaves a note for every Clot but the one the change came from, which is told in its own words. */
  private noteOthers(from: string | null, text: string): void {
    for (const clot of this.d.clots) if (clot !== from) this.d.store.addNote(clot, text);
  }
}

/** The line the writing Clot's channel gets when a memory is put in force. */
function appliedLine(file: string, text: string, old: string | undefined): string {
  return `Global memory ${old === undefined ? "added" : "changed"} for every Clot: ${title(file, text)} (\`${file}\`).`;
}

/** `MEMORY.md` with the daemon's block listing the files in force. */
function withBlock(index: string, approved: Map<string, string>): string {
  return withGlobalBlock(index, [...approved].map(([file, text]) => indexLine(file, text)));
}

/** The note every other Clot gets when a global memory changes. */
function spreadNote(file: string, oldText: string | null, newText: string | null): string {
  const name = title(file, newText ?? oldText);
  if (newText === null) return `The global memory ${name} (${file}) was removed. Stop acting on it.`;
  if (oldText === null) return `A global memory was added: ${name} (${file}). It is listed in your MEMORY.md.`;
  return `The global memory ${name} (${file}) was changed. Read it again before relying on it.`;
}

/** What `/memory undo` reverted, in words. */
function undoneWhat(change: MemoryChangeRow): string {
  const name = title(change.file, change.newText ?? change.oldText);
  if (change.oldText === null) return `the addition of global memory ${name} (\`${change.file}\`)`;
  if (change.newText === null) return `the removal of global memory ${name} (\`${change.file}\`)`;
  return `the change to global memory ${name} (\`${change.file}\`)`;
}
