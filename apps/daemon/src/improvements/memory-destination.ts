import { isMemoryName, type FolderLocks, type MemoryFolders } from "../agent/memory-folder.js";
import { labelOf } from "../clot-name.js";
import type { GlobalMemory } from "../global-memory.js";
import { indexLine, isGlobalFile, LINK, withEntry } from "../memory-index.js";
import type { Store } from "../store.js";
import { compose, memoryParts } from "./memory.js";
import { layerOf, SHARED_LAYER, snapshot, step, unmoved, type Destination, type Part, type Refusal, type ResourceAdapter } from "./resources.js";
import type { ResourceKey, Scope, Step } from "./types.js";

/**
 * Memory as one destination of a change across formats. A memory-only proposal keeps its own writer (memory.ts); this is for
 * a change that also writes guidance, a skill or a rule.
 */

export interface MemoryDestinationDeps {
  store: Store;
  folders: MemoryFolders;
  locks: FolderLocks;
  memory: GlobalMemory;
  clots: string[];
  /** Why a permission rule refuses a write to a Clot's memory file. */
  denied?: (clot: string, file: string) => string | undefined;
  /** Whether the Clot's sessions may read a memory file: what they may not is, to this, not there. */
  readable: (clot: string, file: string) => boolean;
}

export interface MemoryContent {
  title?: string;
  description?: string;
  text: string;
  type?: string;
}

const key = (id: string, layer: string): ResourceKey => ({ family: "memory", authority: "memory", id, layer });
const globalName = (id: string) => (isGlobalFile(id) ? id : `global-clot-${id.slice(0, -3)}.md`);
const fileName = (id: string) => (id.endsWith(".md") ? id : `${id}.md`);

const lineOf = (file: string, text: string | null) => (text === null ? null : indexLine(file, text));

export function memoryDestination(d: MemoryDestinationDeps): Destination {
  const folder = (clot: string) => d.locks.run(clot, () => d.folders.read(clot));

  const adapter: ResourceAdapter = {
    authority: "memory",
    async inspect(k) {
      if (k.layer === SHARED_LAYER) return snapshot(k, d.store.approvedMemories().get(k.id));
      if (isGlobalFile(k.id)) {
        const own = d.store.improvements.overrides(k.layer);
        return snapshot(k, own.get(k.id), own.has(k.id) && own.get(k.id) === null ? "hidden" : undefined);
      }
      const state = await folder(k.layer);
      return snapshot(k, state?.files.get(k.id));
    },

    // A private write is the file and its line in MEMORY.md: a stop between the two leaves the step to be made again.
    async observe(s) {
      const now = (await adapter.inspect(s.key)).revision;
      if (now === s.before.revision) return "before";
      if (now !== s.after.revision) return "conflict";
      const { id, layer } = s.key;
      if (layer === SHARED_LAYER || isGlobalFile(id)) return "after";
      const index = (await folder(layer))?.index ?? "";
      return withEntry(index, id, lineOf(id, s.after.value as string | null)) === index ? "after" : "before";
    },

    refusal(clot, s) {
      return d.denied?.(clot, s.key.id);
    },

    depends(s) {
      return s.key.layer === SHARED_LAYER || isGlobalFile(s.key.id) ? [] : [key("MEMORY.md", s.key.layer)];
    },

    async apply(s: Step, operationId: string, clot: string) {
      const { id, layer } = s.key;
      const after = s.after.value as string | null;
      if (layer === SHARED_LAYER) {
        const proposal = Number(operationId.split(":")[0]);
        await d.memory.serial(async () => {
          const shared = d.store.approvedMemories().get(id) ?? null;
          unmoved(s, shared);
          d.store.inTransaction(() => {
            if (shared !== after) {
              d.store.applyMemoryChange(id, after, clot, proposal);
              d.memory.spread(id, shared, after, clot);
            }
          });
          await d.memory.withdrawMoot();
        });
        await d.memory.beforeTurn(clot);
        void d.memory.replicate();
        return;
      }
      if (isGlobalFile(id)) {
        await d.memory.serial(async () => {
          d.store.inTransaction(() => {
            d.store.improvements.setOverride(layer, id, s.after.presence === "absent" ? undefined : after, Date.now());
            d.store.addMemoryRestore(layer, id);
          });
        });
        await d.memory.beforeTurn(layer);
        return;
      }
      await d.locks.run(layer, async () => {
        const state = (await d.folders.read(layer)) ?? { files: new Map<string, string>(), index: null };
        unmoved(s, state.files.get(id));
        const old = state.index ?? "";
        const index = withEntry(old, id, lineOf(id, after));
        await d.folders.write(layer, { put: after === null ? {} : { [id]: after }, remove: after === null && state.files.has(id) ? [id] : [], ...(index === old ? {} : { index }) });
      });
    },
  };

  /** Files of the same layer that still link to one that is going. */
  async function linksTo(layer: string, file: string): Promise<string[]> {
    const files = layer === SHARED_LAYER ? d.store.approvedMemories() : ((await folder(layer))?.files ?? new Map<string, string>());
    return [...files].filter(([name, text]) => name !== file && [...text.matchAll(LINK)].some((m) => m[2] === file)).map(([name]) => name);
  }

  /** Why a file that others link to stays: a file the Clot may not read is not named. */
  const linked = (clot: string, links: string[], name: string) => {
    const named = links.filter((file) => d.readable(clot, file));
    return `${named.length === links.length ? named.join(", ") : "another file"} links to ${name}; change that too`;
  };

  const preview = (title: string, where: string, before: string | null, after: string | null) => ({
    title,
    where,
    ...(before === null ? {} : { before: memoryParts(before).body }),
    ...(after === null ? {} : { after: memoryParts(after).body }),
  });
  const textOf = (v: unknown) => (typeof v === "string" ? v : null);

  /** The line of MEMORY.md a private write adds, changes or removes. */
  const indexPreview = (name: string, before: string | null, after: string | null) => {
    const was = before === null ? undefined : indexLine(name, before);
    const is = after === null ? undefined : indexLine(name, after);
    return was === is ? [] : [{ title: "Its line in the index", where: "MEMORY.md", ...(was === undefined ? {} : { before: was }), ...(is === undefined ? {} : { after: is }) }];
  };

  async function save(clot: string, scope: Scope, id: string, content: unknown): Promise<Part | Refusal | undefined> {
    const c = content as MemoryContent;
    const name = fileName(id);
    if (!isMemoryName(name) || name === "MEMORY.md") return { refused: "that is not a memory file name" };
    // Looked at before anything is read, so that a file the rules deny is told apart from a missing one by nothing.
    if (![name, globalName(name), "MEMORY.md"].every((file) => d.readable(clot, file))) return { refused: "that cannot be saved from here" };
    const who = labelOf(clot);
    const topic = name.slice(0, -3);
    const effective = d.memory.effective(clot);
    const own = await adapter.inspect(key(name, clot));
    const written = (existing: string | undefined) => compose(existing, { topic, ...c });
    if (scope === "clot") {
      const before = isGlobalFile(name) ? textOf(own.value) : textOf(own.value);
      const after = written(before ?? effective.get(name) ?? undefined);
      const made = step(own, after);
      if (!made) return { steps: [], previews: [], notes: [] };
      return {
        steps: [made],
        previews: [preview(isGlobalFile(name) ? `${who}'s own version of a memory` : `${who}'s own memory`, name, before ?? effective.get(name) ?? null, after), ...(isGlobalFile(name) ? [] : indexPreview(name, before, after))],
        notes: [isGlobalFile(name) ? `${who} gets its own version; every other Clot keeps the shared one.` : `Saved to ${who}'s own memory, with a line in MEMORY.md.`],
      };
    }
    const shared = globalName(name);
    const now = await adapter.inspect(key(shared, SHARED_LAYER));
    const before = textOf(now.value);
    const after = written(before ?? textOf(own.value) ?? undefined);
    const steps = [step(now, after)];
    const previews = [preview("Shared memory, for every Clot", shared, before, after)];
    const notes = ["Saved for every Clot; each other Clot is told with its next message."];
    // What would stand in front of the shared one for this Clot goes: its own version, or its own copy.
    const version = await adapter.inspect(key(shared, clot));
    if (version.presence !== "absent") {
      steps.push(step(version, null, "absent"));
      previews.push(preview(`${who}'s own version, replaced`, shared, textOf(version.value), null));
      notes.push(`${who}'s own version of it is replaced by the shared one.`);
    }
    if (name !== shared && own.presence === "present") {
      steps.push(step(own, null));
      previews.push(preview(`Removed from ${who}'s own memory`, name, textOf(own.value), null), ...indexPreview(name, textOf(own.value), null));
      notes.push(`It moves out of ${who}'s own memory.`);
    }
    return { steps: steps.filter((s) => s !== undefined), previews, notes };
  }

  async function remove(clot: string, scope: Scope, id: string): Promise<Part | Refusal | undefined> {
    const name = fileName(id);
    if (!isMemoryName(name) || ![name, "MEMORY.md"].every((file) => d.readable(clot, file))) return { refused: "there is no memory by that name" };
    const who = labelOf(clot);
    const layer = layerOf(scope, clot);
    const shared = isGlobalFile(name) ? d.store.approvedMemories().get(name) ?? null : null;
    if (scope === "all") {
      if (shared === null) return undefined;
      const made = step(await adapter.inspect(key(name, SHARED_LAYER)), null)!;
      const version = await adapter.inspect(key(name, clot));
      const drop = version.presence === "absent" ? undefined : step(version, null, "absent");
      const links = await linksTo(SHARED_LAYER, name);
      if (links.length > 0) return { refused: linked(clot, links, name) };
      return { steps: [made, ...(drop ? [drop] : [])], previews: [preview("Removed for every Clot", name, shared, null)], notes: ["Removed for every Clot, with its line in each MEMORY.md."] };
    }
    const own = await adapter.inspect(key(name, layer));
    if (shared !== null || (isGlobalFile(name) && d.memory.effective(clot).has(name))) {
      // A shared memory is never removed for one Clot: it is hidden from it.
      const made = step(own, null, "hidden");
      return made ? { steps: [made], previews: [preview(`${who} stops seeing it`, name, d.memory.effective(clot).get(name) ?? shared, null)], notes: [`${who} stops seeing it. Every other Clot keeps it.`] } : undefined;
    }
    if (own.presence !== "present") return { refused: "there is no memory by that name" };
    const links = await linksTo(layer, name);
    if (links.length > 0) return { refused: linked(clot, links, name) };
    return { steps: [step(own, null)!], previews: [preview(`Removed from ${who}'s own memory`, name, textOf(own.value), null), ...indexPreview(name, textOf(own.value), null)], notes: [`Removed from ${who}'s own memory, with its line in MEMORY.md.`] };
  }

  return {
    family: "memory",
    adapter,
    save,
    remove,
    async read(clot, id) {
      const name = fileName(id);
      if (!isMemoryName(name) || !d.readable(clot, name)) return undefined;
      if (isGlobalFile(name)) return d.memory.effective(clot).get(name);
      return (await folder(clot))?.files.get(name);
    },
  };
}
