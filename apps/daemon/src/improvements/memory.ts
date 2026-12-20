import { parse, stringify } from "yaml";
import { isMemoryName, type FolderLocks, type MemoryFolders } from "../agent/memory-folder.js";
import { labelOf } from "../clot-name.js";
import { withBlock, type GlobalMemory } from "../global-memory.js";
import { indexLine, isGlobalFile, LINK, withEntry } from "../memory-index.js";
import type { Store } from "../store.js";
import type { Proposal, Variant } from "./types.js";

/**
 * Turns what a Clot wants remembered into the exact change each choice would make, and makes the chosen one. A change
 * applies only to the text it was prepared against: one that moved on is not overwritten.
 */

export interface Intent {
  /** A short name for the subject, which also names a new memory's file. */
  topic: string;
  action: "save" | "remove";
  title?: string;
  description?: string;
  text?: string;
  type?: string;
  /** An existing memory file to change or remove. */
  file?: string;
}

export type Prepared = { variants: Variant[]; title: string } | { refused: string };

export type ApplyResult = { status: "applied" } | { status: "stale" } | { status: "failed"; reason: string };

export interface MemoryEffectsDeps {
  store: Store;
  folders: MemoryFolders;
  locks: FolderLocks;
  memory: GlobalMemory;
  clots: string[];
  /** Why a permission rule refuses a write to a Clot's memory, when one does. */
  denied?: (clot: string, file: string) => string | undefined;
}

const TOPIC = /^[a-z0-9][a-z0-9-]{0,59}$/;

/** What a session reads of `MEMORY.md` at its start. */
const INDEX_LINES = 200;
const INDEX_BYTES = 25 * 1024;
/** Whether a line that links to a file falls past what is read of the index at a session's start. */
export function pastStartLimit(index: string, file: string): boolean {
  let bytes = 0;
  return index.split("\n").some((line, i) => {
    bytes += Buffer.byteLength(line) + 1;
    return (i >= INDEX_LINES || bytes > INDEX_BYTES) && [...line.matchAll(LINK)].some((m) => m[2] === file);
  });
}

/** The parts of a memory file: its front matter's fields and its body. */
export function memoryParts(text: string): { front: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return { front: {}, body: text.trim() };
  let front: unknown;
  try {
    front = parse(match[1]!);
  } catch {
    front = undefined;
  }
  return { front: front !== null && typeof front === "object" ? (front as Record<string, unknown>) : {}, body: text.slice(match[0].length).trim() };
}

/** A memory file in the usual format. The front matter of the one it replaces is kept where the new one says nothing. */
export function compose(existing: string | undefined, i: Pick<Intent, "topic" | "title" | "description" | "text" | "type">): string {
  const was = existing === undefined ? {} : memoryParts(existing).front;
  const front = Object.fromEntries(
    Object.entries({ ...was, name: i.title ?? was.name ?? i.topic, description: i.description ?? was.description, type: i.type ?? was.type ?? "feedback" }).filter(([, value]) => value !== undefined),
  );
  return `---\n${stringify(front, { lineWidth: 0 }).trimEnd()}\n---\n\n${i.text!.trim()}\n`;
}

const stemOf = (file: string) => file.slice(0, -3);

export class MemoryEffects {
  constructor(private d: MemoryEffectsDeps) {}

  private async folder(clot: string): Promise<{ files: Map<string, string>; index: string }> {
    const state = await this.d.locks.run(clot, () => this.d.folders.read(clot));
    return { files: state?.files ?? new Map(), index: state?.index ?? "" };
  }

  /** Brings a Clot's folder to what was recorded before a stop. */
  settle(clot: string): Promise<void> {
    return this.d.memory.beforeTurn(clot);
  }

  /** The Clot's own version of a global memory, which choosing every Clot would take away. */
  private drops(clot: string, file: string): Pick<Variant, "drops"> {
    const own = this.d.store.improvements.overrides(clot);
    return own.has(file) ? { drops: { text: own.get(file)! } } : {};
  }

  /** The changes each choice would make, from the state as it is now. `readable` bounds what may be looked at for them. */
  async prepare(clot: string, i: Intent, readable?: (file: string) => boolean): Promise<Prepared> {
    if (!TOPIC.test(i.topic) || i.topic === "memory" || i.topic.startsWith("global-clot-")) return { refused: "the topic must be a short name in lowercase letters, digits and hyphens, such as github-cli." };
    if (i.action === "save" && (i.text === undefined || i.text.trim() === "")) return { refused: "say what to remember in `text`." };
    // Before anything is read: what was named, what the topic would lead to, and the index. One that may not be read is told
    // apart from one that is not there by nothing.
    if (readable) {
      const candidates = [...(i.file === undefined ? [] : [i.file]), `global-clot-${i.topic}.md`, `${i.topic}.md`, "MEMORY.md"];
      if ((i.file !== undefined && !isMemoryName(i.file)) || !candidates.every(readable)) {
        return { refused: i.file !== undefined ? "there is no memory file by that name." : i.action === "remove" ? "there is no memory about that to remove." : "that cannot be saved from here." };
      }
    }
    const { files } = await this.folder(clot);
    const canonical = this.d.store.approvedMemories();
    const effective = this.d.memory.effective(clot);
    const global = `global-clot-${i.topic}.md`;
    let target: string | undefined;
    if (i.file !== undefined) {
      if (!isMemoryName(i.file)) return { refused: "`file` must be the name of a memory file in your memory folder." };
      if (!files.has(i.file) && !canonical.has(i.file) && !effective.has(i.file)) return { refused: "there is no memory file by that name." };
      target = i.file;
    } else {
      target = canonical.has(global) || effective.has(global) ? global : files.has(`${i.topic}.md`) ? `${i.topic}.md` : undefined;
    }

    const variants: Omit<Variant, "consequence">[] = [];
    if (target !== undefined && isGlobalFile(target)) {
      const seen = effective.get(target) ?? null;
      const shared = canonical.get(target) ?? null;
      if (i.action === "save") {
        const own = compose(seen ?? shared ?? undefined, i);
        const all = compose(shared ?? seen ?? undefined, i);
        if (own !== seen) variants.push({ scope: "clot", kind: "override", file: target, before: seen, after: own });
        if (all !== shared) variants.push({ scope: "all", kind: "global", file: target, before: shared, after: all, ...this.drops(clot, target) });
      } else {
        if (seen !== null) variants.push({ scope: "clot", kind: "override", file: target, before: seen, after: null });
        if (shared !== null) variants.push({ scope: "all", kind: "global", file: target, before: shared, after: null, ...this.drops(clot, target) });
      }
    } else if (target !== undefined) {
      const was = files.get(target)!;
      if (i.action === "save") {
        const after = compose(was, i);
        if (after !== was) variants.push({ scope: "clot", kind: "local", file: target, before: was, after });
        const shared = `global-clot-${i.topic}.md`;
        variants.push({ scope: "all", kind: "global", file: shared, before: canonical.get(shared) ?? null, after, moves: { file: target, before: was }, ...this.drops(clot, shared) });
      } else {
        variants.push({ scope: "clot", kind: "local", file: target, before: was, after: null });
      }
    } else {
      if (i.action === "remove") return { refused: "there is no memory about that to remove." };
      const after = compose(undefined, i);
      variants.push({ scope: "clot", kind: "local", file: `${i.topic}.md`, before: null, after });
      variants.push({ scope: "all", kind: "global", file: global, before: null, after, ...this.drops(clot, global) });
    }

    if (variants.length === 0) return { refused: "your memory already says exactly that." };
    const shown = variants.find((v) => v.after !== null)?.after ?? variants[0]!.before ?? "";
    const name = memoryParts(shown).front.name;
    return { variants: await this.described(clot, variants), title: typeof name === "string" && name.trim() !== "" ? name : stemOf(variants[0]!.file) };
  }

  /** The variants with what each choice does, in words, for the card. */
  async described(clot: string, variants: Omit<Variant, "consequence">[]): Promise<Variant[]> {
    const { index } = await this.folder(clot);
    const effective = this.d.memory.effective(clot);
    const who = labelOf(clot);
    const others = this.d.clots.filter((c) => c !== clot);
    return variants.map((v) => {
      const said: string[] = [];
      const gone = v.after === null;
      if (v.kind === "local") {
        said.push(gone ? `Removed from ${who}'s own memory, with its line in MEMORY.md.` : `${v.before === null ? "Saved to" : "Changed in"} ${who}'s own memory${v.before === null ? ", with a line in MEMORY.md" : ""}. Other Clots are not told.`);
      } else if (v.kind === "override") {
        said.push(
          gone
            ? `${who} stops seeing it. Every other Clot keeps it.`
            : `${who} gets its own version. Every other Clot keeps the shared one, and later changes to the shared one do not reach ${who}.`,
        );
      } else {
        if (v.before === v.after) said.push("The shared memory stays as it is.");
        else said.push(`${gone ? "Removed from" : v.before === null ? "Saved for" : "Changed for"} every Clot${v.before === null ? ", with a line in each MEMORY.md" : ""}. Each other Clot is told with its next message.`);
        if (v.moves) said.push(`It moves out of ${who}'s own memory.`);
        if (v.restores) said.push(`It comes back into ${who}'s own memory.`);
        if (v.drops) said.push(v.drops.text === null ? `${who}, which has it hidden, sees it again.` : `${who}'s own version of it is replaced by the shared one.`);
        if (v.returns) said.push(v.returns.text === null ? `${who} stops seeing it again.` : `${who} gets its own version back.`);
        const keeping = others.filter((c) => this.d.store.improvements.overrides(c).has(v.file)).map(labelOf);
        if (keeping.length > 0) said.push(`${keeping.join(" and ")} ${keeping.length === 1 ? "keeps its" : "keep their"} own version.`);
      }
      if (v.after !== null && this.isPastLimit(index, effective, v)) said.push("MEMORY.md is long: its line there falls past the first 200 lines or 25 KB that a session reads when it starts, so it may not be looked at unprompted.");
      return { ...v, consequence: said.join(" ") };
    });
  }

  private isPastLimit(index: string, effective: Map<string, string>, v: Omit<Variant, "consequence">): boolean {
    // A Clot's own new line goes at the end; a shared memory's goes in the daemon's block at the top, in file-name order.
    const next = v.kind === "local" ? withEntry(index, v.file, indexLine(v.file, v.after!)) : withBlock(index, new Map([...effective, [v.file, v.after!]].sort(([a], [b]) => (a! < b! ? -1 : 1)) as [string, string][]));
    return pastStartLimit(next, v.file);
  }

  /** The variants prepared again against what the targets hold now, for the owner to look at anew. Those that would change nothing go. */
  async refresh(clot: string, variants: Variant[]): Promise<Variant[]> {
    const { files } = await this.folder(clot);
    const canonical = this.d.store.approvedMemories();
    const effective = this.d.memory.effective(clot);
    const own = this.d.store.improvements.overrides(clot);
    const next = variants.flatMap(({ consequence: _, moves, drops: __, ...v }) => {
      const now = (v.kind === "local" ? files.get(v.file) : v.kind === "override" ? effective.get(v.file) : canonical.get(v.file)) ?? null;
      const moved = moves === undefined ? undefined : files.get(moves.file);
      const drops = v.kind === "global" ? this.drops(clot, v.file) : {};
      // A choice that leaves its target's text as it is may still have the Clot's own memory or version to move.
      const more = moved !== undefined || "drops" in drops || (v.restores !== undefined && !files.has(v.restores.file)) || (v.returns !== undefined && !own.has(v.file));
      if (now === v.after && !more) return [];
      // A new copy of the Clot's own of what a global memory it sees already says is no alternative. An edit of a memory it
      // has still is: it would otherwise say something else.
      if (v.kind === "local" && v.before === null && v.after !== null && [...effective.values()].includes(v.after)) return [];
      return [{ ...v, before: now, ...drops, ...(moves === undefined || moved === undefined ? {} : { moves: { file: moves.file, before: moved } }) }];
    });
    return this.described(clot, next);
  }

  /** Whether the Clot's scope of a variant would change anything now: another choice may have brought it about already. */
  stillChanges(clot: string, v: Variant): boolean {
    if (v.kind === "override") return (this.d.memory.effective(clot).get(v.file) ?? null) !== v.after;
    if (v.kind === "global") return (this.d.store.approvedMemories().get(v.file) ?? null) !== v.after;
    return true;
  }

  /**
   * Makes the chosen change. `record` notes the outcome: for a shared memory or a Clot's own version of one, in the same
   * transaction as the change itself. A change already made, by an earlier try or another's, counts as made once.
   */
  async apply(p: Proposal, record: () => void): Promise<ApplyResult> {
    const v = p.variants.find((x) => x.scope === p.chosen);
    if (!v) return { status: "failed", reason: "that choice is not offered any more" };
    for (const file of [v.file, v.moves?.file, v.restores?.file]) {
      const refused = file === undefined ? undefined : this.d.denied?.(p.clot, file);
      if (refused !== undefined) return { status: "failed", reason: `a permission rule refuses it (${refused})` };
    }
    try {
      if (v.kind === "local") return await this.applyLocal(p, v, record);
      return v.kind === "override" ? await this.applyOverride(p.clot, v, record) : await this.applyGlobal(p, v, record);
    } catch (error) {
      console.error(`[${p.clot}] applying a memory change failed:`, error instanceof Error ? error.message : error);
      return { status: "failed", reason: `${labelOf(p.clot)}'s memory folder could not be written` };
    }
  }

  private async applyLocal(p: Proposal, v: Variant, record: () => void): Promise<ApplyResult> {
    const { clot } = p;
    return this.d.locks.run(clot, async () => {
      const revert = `revert-${clot}-${v.file}`;
      const state = (await this.d.folders.read(clot)) ?? { files: new Map<string, string>(), index: null };
      const now = state.files.get(v.file) ?? null;
      if (now !== v.before && now !== v.after) return { status: "stale" as const };
      const old = state.index ?? "";
      const index = withEntry(old, v.file, v.after === null ? null : indexLine(v.file, v.after));
      if (now !== v.after || index !== old) {
        try {
          await this.d.folders.write(clot, { put: v.after === null || now === v.after ? {} : { [v.file]: v.after }, remove: v.after === null && now !== null ? [v.file] : [], ...(index === old ? {} : { index }) });
        } catch (error) {
          // The write may have stopped half-way, and the card will say that nothing changed: it is taken back, now or later.
          if (now !== v.after) {
            await this.d.folders
              .write(clot, { put: v.before === null ? {} : { [v.file]: v.before }, remove: v.before === null ? [v.file] : [], index: old })
              .catch(() => this.d.memory.journal(revert, { clot, file: v.file, expect: v.after, text: v.before }));
          }
          throw error;
        }
      }
      // Only now is a taking back left by an earlier try called off: until the change is in place it may still be needed.
      this.d.store.inTransaction(() => {
        this.d.memory.unjournal(revert);
        record();
      });
      return { status: "applied" as const };
    });
  }

  private async applyOverride(clot: string, v: Variant, record: () => void): Promise<ApplyResult> {
    const { store, memory } = this.d;
    const result = await memory.serial<ApplyResult>(async () => {
      const seen = memory.effective(clot).get(v.file) ?? null;
      if (seen !== v.after && seen !== v.before) return { status: "stale" as const };
      store.inTransaction(() => {
        if (seen !== v.after) {
          // Without a shared memory under it there is nothing to hide: the Clot's own version just goes.
          // A version that says what the shared memory says is no version of its own, and without a shared memory under it there is nothing to hide.
          const shared = store.approvedMemories().get(v.file) ?? null;
          store.improvements.setOverride(clot, v.file, v.after === shared ? undefined : v.after, Date.now());
          store.addMemoryRestore(clot, v.file);
        }
        record();
      });
      return { status: "applied" };
    });
    // Outside the queue, so a folder that does not answer holds up no other change. One that cannot be written now is written
    // before the Clot's next turn.
    if (result.status === "applied") await memory.beforeTurn(clot);
    return result;
  }

  private async applyGlobal(p: Proposal, v: Variant, record: () => void): Promise<ApplyResult> {
    const { store, memory, locks, folders } = this.d;
    // Looked at before the queue: a folder that does not answer holds up no other change. A memory changed after this is
    // not removed (see GlobalMemory.finishFiles).
    if (v.moves) {
      const moved = await locks.run(p.clot, async () => (await folders.read(p.clot))?.files.get(v.moves!.file) ?? null);
      if (moved !== null && moved !== v.moves.before) return { status: "stale" };
    }
    const result = await memory.serial<ApplyResult>(async () => {
      const shared = store.approvedMemories().get(v.file) ?? null;
      if (shared !== v.after && shared !== v.before) return { status: "stale" };
      // A version of its own saved since the card was shown is not the one the owner agreed to replace.
      const own = store.improvements.overrides(p.clot);
      if (shared !== v.after && (own.has(v.file) !== (v.drops !== undefined) || (v.drops && v.drops.text !== own.get(v.file)))) return { status: "stale" };
      store.inTransaction(() => {
        // The owner chose the shared one for this Clot too: a version of its own would hide it.
        if (store.improvements.overrides(p.clot).has(v.file)) {
          store.improvements.setOverride(p.clot, v.file, undefined, Date.now());
          store.addMemoryRestore(p.clot, v.file);
        }
        if (v.restores && store.improvements.overrides(p.clot).has(v.restores.file)) store.improvements.setOverride(p.clot, v.restores.file, undefined, Date.now());
        if (shared !== v.after) {
          store.applyMemoryChange(v.file, v.after, p.clot, p.id);
          memory.spread(v.file, shared, v.after, p.clot);
        }
        if (v.returns && !store.improvements.overrides(p.clot).has(v.file)) {
          store.improvements.setOverride(p.clot, v.file, v.returns.text, Date.now());
          store.addMemoryRestore(p.clot, v.file);
        }
        // Written down with the change, so that a stop before the removal or the return still ends with it.
        if (v.moves) memory.journal(`move-${p.id}`, { clot: p.clot, file: v.moves.file, expect: v.moves.before, text: null });
        if (v.restores) {
          // A removal the change being reversed still waits for would take the returned memory away again.
          if (p.reverses !== null) memory.unjournal(`move-${p.reverses}`);
          memory.journal(`move-${p.id}`, { clot: p.clot, file: v.restores.file, expect: null, text: v.restores.text });
        }
        record();
      });
      await memory.withdrawMoot();
      return { status: "applied" };
    });
    if (result.status !== "applied") return result;
    // This Clot's folder first, then the others on their own.
    await memory.beforeTurn(p.clot);
    void memory.replicate();
    return result;
  }

}
