import { createHash, randomUUID } from "node:crypto";
import type { FolderLocks, FolderState, MemoryFolders } from "../agent/memory-folder.js";
import { isGlobalFile, LINK } from "../memory-index.js";
import { digest } from "../improvements/resources.js";
import type { Store } from "../store.js";
import type { Handoff } from "./store.js";

/**
 * What the weekly review looks at: each Clot's own memories and its own versions of shared ones, and the shared memories
 * once for the instance. A cycle keeps a manifest of them by revision, found a page at a time, claimed before they are
 * read and completed only when the audit says it reviewed them. Sessions' reads are kept apart, for every audit.
 */

export const WEEK_MS = 7 * 24 * 60 * 60_000;
export const PAGE = 50;
/** A claim not completed by then is given out again: longer than an audit may run. */
export const CLAIM_MS = 90_000;
/** The owner of the shared memories' cycle: no Clot can be named this. */
export const SHARED = "*";

export const revisionOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

export interface Item {
  /** Undefined for a memory file; else the format, and `file` is `<family>:<id>`. */
  family?: string;
  /** How far a long one was read by earlier reviews. */
  from?: number;
  /** Why it needs looking at. */
  flag?: string;
  scope: "private" | "shared";
  /** The Clot whose memory it is, or `*` for a shared one. */
  owner: string;
  file: string;
  revision: string;
  /** Whether `MEMORY.md` links to it. */
  listed: boolean;
}

export interface Claim extends Item {
  claimId: string;
}

export interface Cycle {
  cycle: number;
  sealed: boolean;
  completedAt: number | null;
}

/** Guidance, skills and extensions as the review takes them: by format and id, each shared one once and a Clot's own apart. */
export interface SetupEntry {
  id: string;
  family: string;
  shared: boolean;
  /** Its content and what is wrong with it: a change to either makes it due again. */
  text: string;
  flag?: string;
}

/** One file of a project's guidance: named by its path, at Git's own revision of it. */
export interface ProjectEntry {
  path: string;
  revision: string;
  /** Whether the Clot that looked may read it. One it may not is there, and is left for another. */
  readable: boolean;
}

/** A project's guidance as one whole look at one commit found it. Never part of it: what is missing would seem to be gone. */
export interface ProjectScan {
  /** The cycle's owner: the repository and branch, so that the Clots of one project share the work. */
  owner: string;
  sha: string;
  entries: Map<string, ProjectEntry>;
  /** Everything there is due for a look, since then and why. */
  flag?: { since: number; why: string };
}

export interface InventoryDeps {
  /** Whether all of a project file's revision was handed to the Clot, and it may still read it. */
  projectWhole?: (clot: string, path: string, revision: string) => boolean;
  /** What may be read besides memory; without it a review is of memory alone. */
  setup?: (clot: string) => SetupEntry[];
  /** Whether a shared one of those is there at all, though this Clot's view does not hold it. */
  sharedExists?: (entry: string) => boolean;
  store: Store;
  folders: MemoryFolders;
  locks: FolderLocks;
  now: () => number;
  /** Whether the Clot's sessions may read the file now. */
  readable: (clot: string, file: string) => boolean;
}

/** What is there now for a Clot: the text of each of its own entries, and of each shared one. `own` undefined: unread. */
interface Present {
  own: Map<string, string> | undefined;
  shared: Map<string, string>;
  links: Set<string>;
  setup: Map<string, SetupEntry>;
}

export class Inventory {
  constructor(private d: InventoryDeps) {}

  private async present(clot: string): Promise<Present> {
    const { store, folders, locks } = this.d;
    let folder: FolderState | undefined;
    let read = true;
    try {
      folder = await locks.run(clot, () => folders.read(clot));
    } catch (error) {
      read = false;
      console.error(`[${clot}] reading its memory for the review failed:`, error instanceof Error ? error.message : error);
    }
    const overrides = [...store.improvements.overrides(clot)].filter((entry): entry is [string, string] => entry[1] !== null);
    // A file named as a shared memory is a copy of one, or something set aside: never the Clot's own.
    const own = read ? new Map([...[...(folder?.files ?? [])].filter(([file]) => !isGlobalFile(file)), ...overrides]) : undefined;
    const links = new Set([...(folder?.index ?? "").matchAll(LINK)].map((match) => match[2]!));
    const shared = store.approvedMemories();
    const setup = new Map((this.d.setup?.(clot) ?? []).map((e) => [`${e.family}:${e.id}`, e]));
    for (const [file, e] of setup) (e.shared ? shared : own)?.set(file, e.flag === undefined ? e.text : `${e.text}\n${e.flag}`);
    return { own, shared, links, setup };
  }

  private item(present: Present, clot: string, owner: string, file: string): Item | undefined {
    const text = (owner === SHARED ? present.shared : present.own)?.get(file);
    const entry = present.setup.get(file);
    if (text === undefined || (!entry && !this.d.readable(clot, file))) return undefined;
    const item: Item = { scope: owner === SHARED ? "shared" : "private", owner, file, revision: revisionOf(text), listed: present.links.has(file) };
    if (!entry) return item;
    const [first] = this.d.store.setup.read(clot, file, this.readRevision(entry.text));
    return { ...item, family: entry.family, ...(first && first[0] === 0 ? { from: first[1] } : {}), ...(entry.flag === undefined ? {} : { flag: entry.flag }) };
  }

  cycle(owner: string): Cycle | undefined {
    return this.d.store.audit.cycle(owner);
  }

  /** Claims up to `limit` entries for this attempt, shared and private in turn. */
  async claim(h: Handoff, limit: number, project?: ProjectScan): Promise<Claim[]> {
    const present = await this.present(h.clot);
    const { store } = this.d;
    const now = this.d.now();
    return store.inTransaction(() => {
      const queues = [SHARED, h.clot].map((owner) => this.queue(owner, h.clot, owner === SHARED ? present.shared : present.own, present.setup));
      if (project) queues.push(this.projectQueue(project));
      const held = store.improvements.overrides(h.clot);
      const claims: Claim[] = [];
      while (claims.length < limit && queues.some((q) => q.length > 0)) {
        for (const queue of queues) {
          if (claims.length >= limit) break;
          const next = queue.shift();
          if (!next) continue;
          // The Clot reads its own version of a shared memory: the shared one stays open for a Clot that sees it.
          // Set aside meanwhile, so that a review no Clot can do does not hold the cycle; the next Clot that sees it reopens it.
          if (next.owner === SHARED && held.has(next.file)) {
            store.audit.block(next.owner, next.file);
            continue;
          }
          const claimId = randomUUID();
          store.audit.claim(next.owner, next.file, claimId, h.sessionId, now);
          if (project && next.owner === project.owner) {
            claims.push({ ...this.projectItem(project, next.file), claimId });
            continue;
          }
          claims.push({ ...this.item(present, h.clot, next.owner, next.file)!, claimId });
        }
      }
      for (const owner of [SHARED, h.clot, ...(project ? [project.owner] : [])]) store.audit.settleCycle(owner, now);
      return claims;
    });
  }

  private projectItem(project: ProjectScan, file: string): Item {
    const entry = project.entries.get(file)!;
    const reviewed = this.d.store.audit.reviewedAt(project.owner, file);
    return { family: "project", scope: "shared", owner: project.owner, file, revision: entry.revision, listed: true, ...(project.flag && (reviewed === undefined || reviewed < project.flag.since) ? { flag: project.flag.why } : {}) };
  }

  /** The same for a project, from a look that was whole: what a Clot may not read waits for one that may. */
  private projectQueue(project: ProjectScan): { owner: string; file: string }[] {
    const { audit } = this.d.store;
    const now = this.d.now();
    const { owner, entries, flag } = project;
    let cycle = audit.cycle(owner);
    if (!cycle || (cycle.completedAt !== null && now >= cycle.completedAt + WEEK_MS)) cycle = audit.startCycle(owner);
    if (!cycle.sealed) {
      const after = audit.cursor(owner);
      const rest = [...entries.keys()].sort().filter((file) => file > after);
      audit.discover(owner, rest.slice(0, PAGE).map((file) => ({ file, revision: entries.get(file)!.revision })), rest.length <= PAGE, now);
    }
    for (const known of audit.manifest(owner)) {
      const entry = entries.get(known.file);
      const expired = known.state === "claimed" && known.claimedAt! + CLAIM_MS <= now;
      if (!entry) audit.retire(owner, known.file);
      else if (entry.revision !== known.revision) audit.requeue(owner, known.file, entry.revision, now);
      else if (expired || (known.state === "blocked" && entry.readable)) audit.reopen(owner, known.file);
      // Who may read it changed: it is due again, whatever was concluded before.
      else if (flag && known.state === "done" && (audit.reviewedAt(owner, known.file) ?? 0) < flag.since) audit.reopen(owner, known.file);
      if (entry && !entry.readable) audit.block(owner, known.file);
    }
    return audit.openEntries(owner).map((file) => ({ owner, file }));
  }

  /** Brings an owner's cycle up to what is there now, and returns its open entries in the order to take them. */
  private queue(owner: string, clot: string, files: Map<string, string> | undefined, setup: Present["setup"]): { owner: string; file: string }[] {
    const audit = this.d.store.audit;
    const now = this.d.now();
    // What cannot be read is not gone: nothing of it changes until it can.
    if (files === undefined) return [];
    let cycle = audit.cycle(owner);
    if (!cycle || (cycle.completedAt !== null && now >= cycle.completedAt + WEEK_MS)) cycle = audit.startCycle(owner);
    // A new file waits for the next cycle. A changed one of this cycle's is taken again, done or not.
    if (!cycle.sealed) {
      const after = audit.cursor(owner);
      const rest = [...files.keys()].sort().filter((file) => file > after);
      audit.discover(owner, rest.slice(0, PAGE).map((file) => ({ file, revision: revisionOf(files.get(file)!) })), rest.length <= PAGE, now);
    }
    for (const entry of audit.manifest(owner)) {
      const text = files.get(entry.file);
      const expired = entry.state === "claimed" && entry.claimedAt! + CLAIM_MS <= now;
      // Hidden from, or replaced for, this Clot: set aside for one that sees it. A claim long over is let go first.
      if (text === undefined && owner === SHARED && this.d.sharedExists?.(entry.file)) {
        if (expired) audit.reopen(owner, entry.file);
        audit.block(owner, entry.file);
      } else if (text === undefined) audit.retire(owner, entry.file);
      else if (revisionOf(text) !== entry.revision) audit.requeue(owner, entry.file, revisionOf(text), now);
      // A claim of an attempt that is long over, and a read rule that changed, put an entry back.
      else if (expired || (entry.state === "blocked" && (setup.has(entry.file) || this.d.readable(clot, entry.file)))) audit.reopen(owner, entry.file);
      if (text !== undefined && !setup.has(entry.file) && !this.d.readable(clot, entry.file)) audit.block(owner, entry.file);
    }
    // Something found wrong is looked at in this cycle, not the next.
    const flagged = new Set([...setup].filter(([file, e]) => e.flag !== undefined && files.has(file)).map(([file]) => file));
    for (const file of flagged) audit.add(owner, file, revisionOf(files.get(file)!), now);
    // Formats take turns, so that many of one do not starve another; flagged ones go first.
    const groups = new Map<string, string[]>();
    for (const file of audit.openEntries(owner)) {
      const family = flagged.has(file) ? "" : (setup.get(file)?.family ?? "memory");
      groups.set(family, [...(groups.get(family) ?? []), file]);
    }
    const open = groups.get("") ?? [];
    groups.delete("");
    const rest = [...groups.values()];
    while (rest.some((group) => group.length > 0)) for (const group of rest) if (group.length > 0) open.push(group.shift()!);
    return open.map((file) => ({ owner, file }));
  }

  /** What `setup_inspect` numbers its pages against. */
  private readRevision(text: string): string {
    return digest(text);
  }

  /** Whether everything of an entry was handed over; true for a memory file, which a look returns whole or not at all. */
  wholeRead(clot: string, file: string, revision: string): boolean {
    if (file.startsWith("project:")) return this.d.projectWhole?.(clot, file.slice("project:".length), revision) ?? false;
    const entry = this.d.setup?.(clot).find((e) => `${e.family}:${e.id}` === file);
    if (!entry) return true;
    const [first] = this.d.store.setup.read(clot, file, this.readRevision(entry.text));
    return first !== undefined && first[0] === 0 && first[1] >= entry.text.length;
  }

  /** Records that an entry was reviewed. False when the claim is not live any more, or is of another revision. */
  complete(claimId: string, revision: string): boolean {
    const now = this.d.now();
    return this.d.store.inTransaction(() => {
      const owner = this.d.store.audit.complete(claimId, revision, now);
      if (owner === undefined) return false;
      this.d.store.audit.settleCycle(owner, now);
      return true;
    });
  }

  /** Frees the claims of an attempt that were not completed. */
  release(oldId: string): void {
    this.d.store.audit.release(oldId);
  }

  /** Keeps which entries a main-session turn read, under the input it was for, so that a rewind can drop them. */
  encountered(clot: string, sessionId: string, generation: number, inputId: string, files: string[]): void {
    for (const file of new Set(files)) this.d.store.audit.encounter(clot, sessionId, generation, inputId, file);
  }

  /** What the session of a handoff read, as each entry is now. */
  async session(h: Handoff, project?: ProjectScan): Promise<Item[]> {
    const present = await this.present(h.clot);
    return this.d.store.audit.sessionEncounters(h.sessionId, h.generation).flatMap((file) => {
      if (file.startsWith("project:")) return project?.entries.get(file)?.readable ? [this.projectItem(project, file)] : [];
      // A shipped skill with nothing added to it is nothing to review.
      if (file.startsWith("extension:") && !present.setup.has(file)) return [];
      const owner = present.own?.has(file) ? h.clot : SHARED;
      const item = this.item(present, h.clot, owner, file);
      return item ? [item] : [];
    });
  }
}
