import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { memoryDir } from "../agent/memory-folder.js";
import { slugOf } from "../clot-name.js";
import { BLOCK_END, BLOCK_START, GLOBAL_PREFIX, withGlobalBlock } from "../memory-index.js";
import type { Store } from "../store.js";

/**
 * Project memories wait on disk until the Clot's container takes them, and are merged into its memory folder between turns:
 * what the Clot already has is never changed, an imported file of a name it has is written beside it, and importing the same
 * memories again writes nothing.
 */

export interface IncomingMemory {
  name: string;
  text: string;
  /** Which source file it is, so it is recognised again; its name when not given. */
  source?: string;
}

export interface ProjectMemoryFolders {
  /** Every markdown file of a Clot's memory folder and its `MEMORY.md`. Undefined when there is no folder; throws when it cannot be read. */
  readAll(clot: string, dir: string): Promise<{ files: Map<string, string>; index: string } | undefined>;
  writeAll(clot: string, dir: string, change: { put: Record<string, string>; index: string }): Promise<void>;
}

/** What Claude Code reads of `MEMORY.md` when a session starts. */
const INDEX_LINES = 200;
const INDEX_BYTES = 25 * 1024;
const SAFE_NAME = /^[A-Za-z0-9._-]+\.md$/;
const LINK = /\]\(<?([^)>]+)>?\)/g;

/** A name WRITE_SCRIPT can take: no spaces and no other characters than letters, digits, dots, hyphens and underscores. */
function safeName(name: string): string {
  const stem = name
    .replace(/\.md$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 100);
  const safe = `${stem === "" ? "memory" : stem}.md`;
  // A global memory's name would be taken for one the Clot shares with every Clot.
  return safe.toLowerCase().startsWith(GLOBAL_PREFIX) ? `imported-${safe}` : safe;
}

const linkTarget = (raw: string): string => {
  const bare = raw.trim().replace(/^\.\//, "");
  try {
    return decodeURIComponent(bare);
  } catch {
    return bare;
  }
};

/**
 * What to write for the incoming memories, and the index after. A file of the same name and text is left; one that differs is
 * written as `-imported`, `-imported-2`. The existing index lines stay, and the incoming ones are added after them with links
 * following renames, skipping lines already there and the lines of the files in `skip`.
 */
export function mergeMemories(
  existing: { files: Map<string, string>; index: string },
  incoming: { files: IncomingMemory[]; index?: string; skip?: Set<string> },
): { put: Record<string, string>; index: string } {
  const put: Record<string, string> = {};
  const renames = new Map<string, string>();
  const textOf = (name: string) => put[name] ?? existing.files.get(name);
  const taken = new Set([...existing.files.keys()].map((name) => name.toLowerCase()));
  for (const file of incoming.files) {
    if (file.name.toLowerCase() === "memory.md") continue;
    const safe = safeName(file.name);
    const stem = safe.slice(0, -3);
    let target: string | undefined;
    for (let n = 0; target === undefined; n++) {
      const candidate = n === 0 ? safe : `${stem}-imported${n === 1 ? "" : `-${n}`}.md`;
      if (textOf(candidate) === file.text) target = candidate;
      else if (textOf(candidate) === undefined && !taken.has(candidate.toLowerCase()) && SAFE_NAME.test(candidate)) {
        target = candidate;
        put[candidate] = file.text;
        taken.add(candidate.toLowerCase());
      }
    }
    renames.set(file.name, target);
  }

  if (incoming.index === undefined) return { put, index: existing.index };
  const skip = incoming.skip ?? new Set<string>();
  const lines = incoming.index.replace(/^﻿/, "").replace(/\r\n/g, "\n").split("\n");
  const renamed = lines
    // A line of a skipped file goes, unless it links a memory that is coming over too.
    .filter((line) => {
      const targets = [...line.matchAll(LINK)].map((m) => linkTarget(m[1]!));
      return !targets.some((t) => skip.has(t)) || targets.some((t) => renames.has(t));
    })
    .map((line) =>
      line.replace(LINK, (whole, raw: string) => {
        const to = renames.get(linkTarget(raw));
        return to === undefined ? whole : `](${to})`;
      }),
    );
  // The user's own global block and lines for global memories are the daemon's to write, not an import's.
  const clean = withGlobalBlock(renamed.join("\n"), []).split("\n");
  const have = new Set(existing.index.split("\n").map((line) => line.trim()));
  const added: string[] = [];
  for (const line of clean) {
    const key = line.trim();
    if (key === "" || key === BLOCK_START || key === BLOCK_END || have.has(key)) continue;
    have.add(key);
    added.push(line);
  }
  if (added.length === 0) return { put, index: existing.index };
  const own = existing.index.replace(/\n+$/, "");
  return { put, index: `${own === "" ? "" : `${own}\n`}${added.join("\n")}\n` };
}

/** How many of the merged index's new links Claude Code would not read at a session's start. */
function beyondLimit(index: string, added: Set<string>): number {
  let bytes = 0;
  let count = 0;
  index.split("\n").forEach((line, i) => {
    bytes += Buffer.byteLength(line) + 1;
    if ((i >= INDEX_LINES || bytes > INDEX_BYTES) && [...line.matchAll(LINK)].some((m) => added.has(m[1]!))) count++;
  });
  return count;
}

/** What is said of imported memories that Claude Code does not read at a session's start. */
export const beyondNote = (count: number): string => `${count} imported ${count === 1 ? "memory is" : "memories are"} past what is read of MEMORY.md at a session's start (200 lines or 25 KB).`;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

interface Batch {
  files: IncomingMemory[];
  index?: string;
}

export class HeldMemories {
  private queue = new Map<string, Promise<unknown>>();

  constructor(
    private d: {
      store: Store;
      /** `data/import/memory`. */
      dir: string;
      folders: ProjectMemoryFolders;
      /** The directory a Clot's turns start in, which names its memory folder: decided as the memories are written. */
      cwdOf(clot: string): string;
      isBusy(clot: string): boolean;
      log?(line: string): void;
    },
  ) {}

  private folderOf(clot: string): string {
    const slug = slugOf(clot);
    if (!/^[a-z0-9-]{1,40}$/.test(slug)) throw new Error(`not a Clot name: ${clot}`);
    return path.join(this.d.dir, slug);
  }

  /** Keeps the memories until the Clot's container takes them. */
  hold(clot: string, files: IncomingMemory[], index?: string): void {
    const dir = this.folderOf(clot);
    fs.mkdirSync(dir, { recursive: true });
    const name = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}.json`;
    fs.writeFileSync(path.join(dir, `${name}.tmp`), JSON.stringify({ files, ...(index === undefined ? {} : { index }) } satisfies Batch));
    fs.renameSync(path.join(dir, `${name}.tmp`), path.join(dir, name));
  }

  private batches(clot: string): string[] {
    const dir = this.folderOf(clot);
    return fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter((f) => f.endsWith(".json"))
          .sort()
          .map((f) => path.join(dir, f))
      : [];
  }

  /**
   * Merges what is held into the Clot's memory folder, unless a turn of it is running. Never throws: what fails stays held.
   * Answers how many of the new memories are beyond what Claude Code reads of `MEMORY.md`.
   */
  apply(clot: string): Promise<number> {
    const next = (this.queue.get(clot) ?? Promise.resolve()).then(async () => {
      let beyond = 0;
      try {
        for (const batch of this.batches(clot)) {
          if (this.d.isBusy(clot)) break;
          beyond += await this.applyBatch(clot, batch);
        }
      } catch (error) {
        (this.d.log ?? console.warn)(`[${clot}] writing imported memories failed; they are kept for the next try: ${error instanceof Error ? error.message : String(error)}`);
      }
      return beyond;
    });
    this.queue.set(clot, next);
    return next;
  }

  private async applyBatch(clot: string, file: string): Promise<number> {
    const { store, folders } = this.d;
    const batch = JSON.parse(fs.readFileSync(file, "utf8")) as Batch;
    const folderName = (source: string) => source.slice(0, source.lastIndexOf("/") + 1);
    const known = (item: IncomingMemory) => store.imports.importedMemory(clot, item.source ?? item.name, sha(item.text));
    const incoming = batch.files.filter((item) => !known(item));
    const indexSource = `${folderName(batch.files[0]?.source ?? "")}MEMORY.md`;
    const newIndex = batch.index !== undefined && !store.imports.importedMemory(clot, indexSource, sha(batch.index));
    // An index that has not changed still has lines for a memory that has: they are added again, to point at its new file.
    const changed = new Set(incoming.map((item) => item.name));
    const linking = (line: string) => [...line.matchAll(LINK)].some((m) => changed.has(linkTarget(m[1]!)));
    const index = newIndex ? batch.index : batch.index?.split(/\r?\n/).filter(linking).join("\n") || undefined;

    if (incoming.length > 0 || index !== undefined) {
      const dir = memoryDir(this.d.cwdOf(clot));
      const state = await folders.readAll(clot, dir);
      // A missing folder is about to be made. Every global memory in force is marked to be written into it, so that the
      // next global sync does not read a file missing from it as the Clot having deleted it.
      if (state === undefined) for (const name of store.approvedMemories().keys()) store.addMemoryRestore(clot, name);
      const existing = state ?? { files: new Map<string, string>(), index: "" };
      const skip = new Set(batch.files.filter(known).map((item) => item.name));
      const merged = mergeMemories(existing, { files: incoming, ...(index === undefined ? {} : { index }), skip });
      if (Object.keys(merged.put).length > 0 || merged.index !== existing.index) await folders.writeAll(clot, dir, { put: merged.put, index: merged.index });
      for (const item of incoming) store.imports.recordMemory(clot, item.source ?? item.name, sha(item.text));
      if (newIndex) store.imports.recordMemory(clot, indexSource, sha(batch.index!));
      fs.rmSync(file, { force: true });
      return beyondLimit(merged.index, new Set(Object.keys(merged.put)));
    }
    fs.rmSync(file, { force: true });
    return 0;
  }
}
