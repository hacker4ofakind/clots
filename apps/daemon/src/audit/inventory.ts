import { createHash, randomUUID } from "node:crypto";
import type { FolderLocks, FolderState, MemoryFolders } from "../agent/memory-folder.js";
import { isGlobalFile, LINK } from "../memory-index.js";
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

export interface InventoryDeps {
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
    return { own, shared: store.approvedMemories(), links };
  }

  private item(present: Present, clot: string, owner: string, file: string): Item | undefined {
    const text = (owner === SHARED ? present.shared : present.own)?.get(file);
    return text === undefined || !this.d.readable(clot, file) ? undefined : { scope: owner === SHARED ? "shared" : "private", owner, file, revision: revisionOf(text), listed: present.links.has(file) };
  }

  cycle(owner: string): Cycle | undefined {
    return this.d.store.audit.cycle(owner);
  }

  /** Claims up to `limit` entries for this attempt, shared and private in turn. */
  async claim(h: Handoff, limit: number): Promise<Claim[]> {
    const present = await this.present(h.clot);
    const { store } = this.d;
    const now = this.d.now();
    return store.inTransaction(() => {
      const queues = [SHARED, h.clot].map((owner) => this.queue(owner, h.clot, owner === SHARED ? present.shared : present.own));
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
          claims.push({ ...this.item(present, h.clot, next.owner, next.file)!, claimId });
        }
      }
      for (const owner of [SHARED, h.clot]) store.audit.settleCycle(owner, now);
      return claims;
    });
  }

  /** Brings an owner's cycle up to what is there now, and returns its open entries in the order to take them. */
  private queue(owner: string, clot: string, files: Map<string, string> | undefined): { owner: string; file: string }[] {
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
      if (text === undefined) audit.retire(owner, entry.file);
      else if (revisionOf(text) !== entry.revision) audit.requeue(owner, entry.file, revisionOf(text), now);
      // A claim of an attempt that is long over, and a read rule that changed, put an entry back.
      else if ((entry.state === "claimed" && entry.claimedAt! + CLAIM_MS <= now) || (entry.state === "blocked" && this.d.readable(clot, entry.file))) audit.reopen(owner, entry.file);
      if (text !== undefined && !this.d.readable(clot, entry.file)) audit.block(owner, entry.file);
    }
    return audit.openEntries(owner).map((file) => ({ owner, file }));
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
  async session(h: Handoff): Promise<Item[]> {
    const present = await this.present(h.clot);
    return this.d.store.audit.sessionEncounters(h.sessionId, h.generation).flatMap((file) => {
      const owner = present.own?.has(file) ? h.clot : SHARED;
      const item = this.item(present, h.clot, owner, file);
      return item ? [item] : [];
    });
  }
}
