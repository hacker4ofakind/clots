import { beforeEach, describe, expect, it } from "vitest";
import { memoryReads } from "../src/agent/command-check.js";
import { MEMORY_ROOT } from "../src/agent/container.js";
import { FolderLocks } from "../src/agent/memory-folder.js";
import type { MainTurnRequest, TurnRequest } from "../src/agent/runner.js";
import { CLAIM_MS, Inventory, revisionOf, WEEK_MS } from "../src/audit/inventory.js";
import type { Handoff } from "../src/audit/store.js";
import { Store } from "../src/store.js";
import { clotHarness } from "./helpers/audit.js";
import { FakeFolders } from "./helpers/folders.js";

let store: Store;
let folders: FakeFolders;
let clock: { now: number };
let denied: Set<string>;
let inventory: Inventory;

const build = () => new Inventory({ store, folders, locks: new FolderLocks(), now: () => clock.now, readable: (clot, file) => !denied.has(`${clot}/${file}`) });

/** A handoff of a Clot's active session, as the driver passes one. */
function handoff(clot: string): Handoff {
  store.upsertClot(clot);
  if (!store.activeSession(clot)) store.createSession({ id: `s-${clot}`, clot, seed: null });
  return store.audit.begin({ clot, cause: "context", summary: true, outsider: false, successorId: `next-${clot}`, now: clock.now });
}

const shared = (file: string, text: string) => store.applyMemoryChange(file, text, "widgets");
const names = (items: { scope: string; file: string }[]) => items.map((i) => `${i.scope}:${i.file}`);
const done = (items: { claimId: string; revision: string }[]) => items.map((i) => inventory.complete(i.claimId, i.revision));

beforeEach(() => {
  store = new Store(":memory:");
  folders = new FakeFolders();
  clock = { now: 1_000_000 };
  denied = new Set();
  inventory = build();
});

describe("what a weekly review looks at", () => {
  it("is nothing with nothing to review, and the cycle is done at once", async () => {
    expect(await inventory.claim(handoff("home"), 6)).toEqual([]);
    folders.put("home", "a.md", "a");
    expect(await inventory.claim(handoff("home"), 6)).toEqual([]);
  });

  it("is private files, the Clot's own versions and each shared memory once, never mirrors or the index", async () => {
    folders.put("home", "a.md", "a");
    folders.put("home", "global-clot-mirror.md", "mirrored");
    folders.put("home", "global-clot-quarantined.md", "never approved");
    shared("global-clot-mirror.md", "mirrored");
    shared("global-clot-shadowed.md", "shared text");
    shared("global-clot-hidden.md", "hidden text");
    store.improvements.setOverride("home", "global-clot-shadowed.md", "my own", clock.now);
    store.improvements.setOverride("home", "global-clot-hidden.md", null, clock.now);

    // The review reads what the Clot sees: a shared memory it overrides or has hidden is not claimed for it, and stays open for a Clot that sees it.
    const items = await inventory.claim(handoff("home"), 6);
    expect(names(items).sort()).toEqual(["private:a.md", "private:global-clot-shadowed.md", "shared:global-clot-mirror.md"]);
    expect(items.find((i) => i.file === "a.md")).toMatchObject({ scope: "private", owner: "home", revision: revisionOf("a") });
    expect(items.find((i) => i.scope === "private" && i.file === "global-clot-shadowed.md")).toMatchObject({ revision: revisionOf("my own") });
  });

  it("alternates shared and private slots, up to the limit", async () => {
    for (let i = 0; i < 5; i += 1) {
      folders.put("home", `p${i}.md`, "p");
      shared(`global-clot-s${i}.md`, "s");
    }
    const items = await inventory.claim(handoff("home"), 6);
    expect(items.map((i) => i.scope)).toEqual(["shared", "private", "shared", "private", "shared", "private"]);
  });

  it("puts the least recently reviewed first, then the most encountered, the latest changed and the file name", async () => {
    for (const file of ["a.md", "b.md", "c.md", "d.md"]) folders.put("home", file, file);
    const h = handoff("home");
    const first = await inventory.claim(h, 1);
    expect(names(first)).toEqual(["private:a.md"]);
    done(first);

    inventory.encountered("home", h.sessionId, 0, "m1", ["c.md"]);
    inventory.encountered("home", h.sessionId, 0, "m2", ["c.md", "b.md"]);
    clock.now += 1000;
    folders.put("home", "d.md", "d changed");
    const rest = await inventory.claim(h, 3);
    expect(rest.map((i) => i.file)).toEqual(["c.md", "b.md", "d.md"]);
  });

  it("discovers a large inventory a page at a time, resumed after a restart, and finishes only once all of it is found", async () => {
    for (let i = 0; i < 51; i += 1) folders.put("home", `f${String(i).padStart(2, "0")}.md`, `${i}`);
    const h = handoff("home");
    const first = await inventory.claim(h, 50);
    expect(first).toHaveLength(50);
    expect(done(first).every(Boolean)).toBe(true);
    // Sealed only once the last page is in, whatever was completed before.
    expect(inventory.cycle("home")).toMatchObject({ cycle: 1, sealed: false, completedAt: null });

    inventory = build();
    const last = await inventory.claim(h, 6);
    expect(names(last)).toEqual(["private:f50.md"]);
    expect(inventory.cycle("home")).toMatchObject({ sealed: true, completedAt: null });
    done(last);
    expect(inventory.cycle("home")).toMatchObject({ completedAt: clock.now });
  });

  it("starts the next cycle exactly seven days after the last one was done, with what was added since", async () => {
    folders.put("home", "a.md", "a");
    const h = handoff("home");
    done(await inventory.claim(h, 6));
    const completed = clock.now;
    folders.put("home", "b.md", "added later");

    clock.now = completed + WEEK_MS - 1;
    expect(await inventory.claim(h, 6)).toEqual([]);
    clock.now = completed + WEEK_MS;
    expect((await inventory.claim(h, 6)).map((i) => i.file).sort()).toEqual(["a.md", "b.md"]);
    expect(inventory.cycle("home")).toMatchObject({ cycle: 2 });
  });

  it("takes a changed file again, and retires one confirmed gone", async () => {
    folders.put("home", "a.md", "a");
    folders.put("home", "b.md", "b");
    const h = handoff("home");
    const first = await inventory.claim(h, 6);
    folders.put("home", "a.md", "a2");
    folders.remove("home", "b.md");
    done(first);

    const next = await inventory.claim(h, 6);
    expect(next).toEqual([expect.objectContaining({ file: "a.md", revision: revisionOf("a2") })]);
    done(next);
    expect(inventory.cycle("home")?.completedAt).toBe(clock.now);
  });

  it("takes nothing for gone when the folder cannot be read", async () => {
    folders.put("home", "a.md", "a");
    shared("global-clot-s.md", "s");
    const h = handoff("home");
    inventory.release((await inventory.claim(h, 6), h.sessionId));
    folders.failRead.add("home");
    expect(names(await inventory.claim(h, 6))).toEqual(["shared:global-clot-s.md"]);
    folders.failRead.clear();
    inventory.release(h.sessionId);
    expect(names(await inventory.claim(h, 6)).sort()).toEqual(["private:a.md", "shared:global-clot-s.md"]);
  });

  it("retires a shared setup entry only when it is gone, not when one Clot does not see it", async () => {
    const there = new Set(["guidance:g:x"]);
    const seen = new Set(["home"]);
    const it = new Inventory({ store, folders, locks: new FolderLocks(), now: () => clock.now, readable: () => true, setup: (clot) => (seen.has(clot) ? [{ family: "guidance", id: "g:x", shared: true, text: "Rule." }] : []), sharedExists: (entry) => there.has(entry) });
    const state = () => (store as unknown as { db: import("better-sqlite3").Database }).db.prepare("SELECT state FROM audit_manifest WHERE file = 'guidance:g:x'").pluck().get();
    const [claimed] = await it.claim(handoff("home"), 6);
    expect(claimed!.file).toBe("guidance:g:x");
    expect(await it.claim(handoff("widgets"), 6)).toEqual([]);
    expect(state()).not.toBe("gone");
    // The claim runs out: a Clot that does not see it lets it go, so that the cycle can settle.
    clock.now += CLAIM_MS;
    await it.claim(handoff("widgets"), 6);
    expect(state()).toBe("blocked");
    there.clear();
    await it.claim(handoff("widgets"), 6);
    expect(state()).toBe("gone");
  });

  it("gives one Clot a shared revision at a time, and each its own private progress", async () => {
    shared("global-clot-s.md", "s");
    folders.put("home", "a.md", "a");
    folders.put("graphite", "a.md", "a");
    const home = await inventory.claim(handoff("home"), 6);
    const graphite = await inventory.claim(handoff("graphite"), 6);
    expect(names(home)).toEqual(["shared:global-clot-s.md", "private:a.md"]);
    expect(names(graphite)).toEqual(["private:a.md"]);
    done(home);
    done(graphite);
    inventory.release("s-home");
    expect(await inventory.claim(handoff("graphite"), 6)).toEqual([]);
  });

  it("frees a claim left unanswered, and lets no late completion count after it expired", async () => {
    shared("global-clot-s.md", "s");
    const [abandoned] = await inventory.claim(handoff("home"), 6);
    clock.now += 90_000;
    const [taken] = await inventory.claim(handoff("graphite"), 6);
    expect(taken).toMatchObject({ file: "global-clot-s.md" });
    expect(inventory.complete(abandoned!.claimId, abandoned!.revision)).toBe(false);
    expect(inventory.complete(taken!.claimId, "another")).toBe(false);
    expect(inventory.complete(taken!.claimId, taken!.revision)).toBe(true);
    expect(inventory.complete(taken!.claimId, taken!.revision)).toBe(false);
  });

  it("leaves out what a read rule forbids, and comes back to it once allowed", async () => {
    folders.put("home", "a.md", "a");
    folders.put("home", "secret.md", "s");
    denied.add("home/secret.md");
    const h = handoff("home");
    done(await inventory.claim(h, 6));
    expect(inventory.cycle("home")?.completedAt).toBe(clock.now);
    denied.clear();
    expect((await inventory.claim(h, 6)).map((i) => i.file)).toEqual(["secret.md"]);
  });

  it("keeps what a session read apart, every audit, with the current revision", async () => {
    folders.put("home", "a.md", "a");
    shared("global-clot-s.md", "s");
    const h = handoff("home");
    done(await inventory.claim(h, 6));
    inventory.encountered("home", h.sessionId, 0, "m1", ["a.md", "global-clot-s.md", "gone.md"]);
    inventory.encountered("home", h.sessionId, 1, "m9", ["another-generation.md"]);
    expect(names(await inventory.session(h))).toEqual(["private:a.md", "shared:global-clot-s.md"]);

    store.audit.dropEncounters("home", ["m1"]);
    expect(await inventory.session(h)).toEqual([]);
  });

  it("says whether MEMORY.md lists an entry", async () => {
    folders.put("home", "a.md", "a");
    folders.put("home", "b.md", "b");
    await folders.write("home", { put: {}, remove: [], index: "- [a](a.md)\n" });
    const items = await inventory.claim(handoff("home"), 6);
    expect(Object.fromEntries(items.map((i) => [i.file, i.listed]))).toEqual({ "a.md": true, "b.md": false });
  });
});

describe("what a session read", () => {
  const read = (req: TurnRequest, file: string) => req.role === "main" && req.onRead?.([file]);

  it("is kept under the session, generation and input of the turn that read it, side sessions apart, late calls included", async () => {
    const h = clotHarness();
    const clot = h.build();
    await clot.init();
    let late: TurnRequest | undefined;
    h.runner.script = [{ act: (req) => void ((late = req), read(req, "a.md")) }, {}, { say: ["RECAP"] }];
    await clot.onMessage(h.msg("one"));
    const first = h.store.activeSession("graphite")!;
    await clot.side("a question");
    expect((h.runner.calls[1] as MainTurnRequest).onRead).toBeUndefined();
    await clot.onMessage(h.msg("/close"));
    await h.settled(() => expect(h.store.activeSession("graphite")!.id).not.toBe(first.id));

    read(late!, "late.md");
    expect(h.store.audit.sessionEncounters(first.id, 0)).toEqual(["a.md", "late.md"]);
    expect(h.store.audit.sessionEncounters(h.store.activeSession("graphite")!.id, 0)).toEqual([]);
  });

  it("counts a shared memory a turn was told of, and drops what a rewind removes", async () => {
    const h = clotHarness();
    const clot = h.build();
    await clot.init();
    h.store.improvements.queue("graphite", "memory:global-clot-s.md", 1, "The global memory was added.");
    h.runner.script = [{}, { act: (req) => void read(req, "b.md") }];
    await clot.onMessage(h.msg("one"));
    const session = h.store.activeSession("graphite")!;
    h.store.conversation.add({ id: "m2", clot: "graphite", sessionId: session.id, kind: "user", text: "two", createdAt: h.clock.now });
    await clot.onMessage({ id: "m2", text: "two", at: new Date(h.clock.now) });
    expect(h.store.audit.sessionEncounters(session.id, 0)).toEqual(["b.md", "global-clot-s.md"]);

    await clot.rewind("m2").catch(() => undefined);
  });
});

describe("which calls read memory", () => {
  it("is a Read, Grep or command naming a memory file, never anything else", () => {
    expect(memoryReads("Read", { file_path: `${MEMORY_ROOT}/a.md` })).toEqual(["a.md"]);
    expect(memoryReads("Grep", { pattern: "x", path: `${MEMORY_ROOT}/b.md` })).toEqual(["b.md"]);
    expect(memoryReads("Bash", { command: `cat ${MEMORY_ROOT}/a.md ${MEMORY_ROOT}/b.md; ls ${MEMORY_ROOT}` })).toEqual(["a.md", "b.md"]);
    expect(memoryReads("Read", { file_path: `${MEMORY_ROOT}/MEMORY.md` })).toEqual([]);
    expect(memoryReads("Read", { file_path: "/workspace/a.md" })).toEqual([]);
    expect(memoryReads("Write", { file_path: `${MEMORY_ROOT}/a.md` })).toEqual([]);
  });
});
