import { beforeEach, describe, expect, it } from "vitest";
import type { FolderChange, FolderState, MemoryFolders } from "../src/agent/memory-folder.js";
import { Asks } from "../src/asks.js";
import { memoryKind } from "../src/asks/memory.js";
import { FakeConversation } from "./helpers/conversation.js";
import { GlobalMemory } from "../src/global-memory.js";
import { BLOCK_END, BLOCK_START } from "../src/memory-index.js";
import { Store } from "../src/store.js";

const DEPLOY = "global-clot-deploy-days.md";
const PET = "global-clot-pet.md";
const deployV1 = "---\nname: Deploy days\ndescription: when the user deploys\ntype: user\n---\n\nFridays only.\n";
const deployV2 = "---\nname: Deploy days\ndescription: when the user deploys\ntype: user\n---\n\nFridays and Mondays.\n";
const pet = "---\nname: Pet\ndescription: the user's pet\ntype: user\n---\n\nA ferret named Bolt.\n";
const deployLine = "- [Deploy days](global-clot-deploy-days.md) — when the user deploys";

class FakeFolders implements MemoryFolders {
  folders = new Map<string, FolderState>();
  failRead = new Set<string>();
  failWrite = new Set<string>();
  writes: { clot: string; change: FolderChange }[] = [];

  async read(clot: string): Promise<FolderState | undefined> {
    if (this.failRead.has(clot)) throw new Error("docker is not running");
    const folder = this.folders.get(clot);
    return folder && { files: new Map(folder.files), index: folder.index };
  }

  async write(clot: string, change: FolderChange): Promise<void> {
    if (this.failWrite.has(clot)) throw new Error("docker is not running");
    this.writes.push({ clot, change });
    const folder = this.folders.get(clot) ?? { files: new Map(), index: null };
    for (const [file, text] of Object.entries(change.put)) folder.files.set(file, text);
    for (const file of change.remove) folder.files.delete(file);
    if (change.index !== undefined) folder.index = change.index;
    this.folders.set(clot, folder);
  }

  /** What a Clot itself writes in its own folder. */
  put(clot: string, file: string, text: string): void {
    const folder = this.folders.get(clot) ?? { files: new Map(), index: null };
    folder.files.set(file, text);
    this.folders.set(clot, folder);
  }

  remove(clot: string, file: string): void {
    this.folders.get(clot)?.files.delete(file);
  }

  file(clot: string, file: string): string | undefined {
    return this.folders.get(clot)?.files.get(file);
  }

  index(clot: string): string | null | undefined {
    return this.folders.get(clot)?.index;
  }
}

let store: Store;
let conv: FakeConversation;
let folders: FakeFolders;
let busy: Set<string>;
let memory: GlobalMemory;
let asks: Asks;
let now: number;
const said = () => conv.posts.map(({ clot, text }) => ({ clot, text }));

function build(): void {
  const say = async (clot: string, text: string) => void (await conv.post(clot, text, { kind: "note" }));
  const kind = memoryKind({ resolve: (clot, payload, answer) => memory.resolve(clot, payload, answer), restore: (clot, payload) => memory.restore(clot, payload), inForce: (payload) => memory.inForce(payload) });
  asks = new Asks({ store, conv, now: () => now, kick: () => undefined, after: () => () => undefined, emit: () => undefined, timeoutMs: () => 10 * 60_000, kinds: [kind] });
  memory = new GlobalMemory({
    store,
    folders,
    clots: ["home", "graphite", "widgets"],
    say,
    isBusy: (clot) => busy.has(clot),
    asks: { open: (clot, payload) => asks.open(kind, clot, payload, { summary: `Global memory ${payload.file}`, dedupe: `${payload.file}:${payload.text}`, max: 3 }), withdraw: (id, reason) => asks.withdraw(id, reason) },
  });
}

const questions = (clot = "home") => store.openAsks(clot).filter((ask) => ask.kind === "memory");
const notes = (clot: string) => store.notes(clot).map((note) => note.text);

/** A Clot (the first one, unless said) writes a memory, and its turn, one the user's message started, ends. */
async function write(file: string, text: string, clot = "home"): Promise<void> {
  folders.put(clot, file, text);
  await memory.afterTurn(clot, { outsider: false });
}

/** A Clot writes a memory in a turn an outsider's text started. */
async function tainted(file: string, text: string, clot = "home"): Promise<void> {
  folders.put(clot, file, text);
  await memory.afterTurn(clot, { outsider: true });
}

beforeEach(() => {
  store = new Store(":memory:");
  conv = new FakeConversation();
  folders = new FakeFolders();
  busy = new Set();
  now = 1_000_000;
  for (const clot of ["home", "graphite"]) {
    store.upsertClot(clot);
    store.createSession({ id: `s-${clot}`, clot, seed: null });
  }
  folders.folders.set("home", { files: new Map(), index: null });
  build();
});

describe("a new or changed global memory", () => {
  it("is in force at once, reaches every Clot at its next turn with a note, and asks nothing", async () => {
    await write(DEPLOY, deployV1);

    expect([...store.approvedMemories()]).toEqual([[DEPLOY, deployV1]]);
    expect(questions()).toEqual([]);
    expect(conv.asksPosted).toEqual([]);
    expect(said()).toEqual([{ clot: "home", text: "Global memory added for every Clot: Deploy days (`global-clot-deploy-days.md`). `/memory undo` takes it back." }]);
    for (const clot of ["graphite", "widgets"]) expect(notes(clot)).toEqual(["A global memory was added: Deploy days (global-clot-deploy-days.md). It is listed in your MEMORY.md."]);

    await memory.beforeTurn("graphite");
    expect(folders.file("graphite", DEPLOY)).toBe(deployV1);
    expect(folders.index("graphite")).toBe(`${BLOCK_START}\n${deployLine}\n${BLOCK_END}\n`);
    expect(folders.file("widgets", DEPLOY)).toBeUndefined();

    await memory.afterTurn("home");
    expect(said()).toHaveLength(1);
  });

  it("says a change is a change", async () => {
    await write(DEPLOY, deployV1);
    await write(DEPLOY, deployV2);
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV2);
    expect(said().at(-1)!.text).toBe("Global memory changed for every Clot: Deploy days (`global-clot-deploy-days.md`). `/memory undo` takes it back.");
    expect(notes("graphite").at(-1)).toBe("The global memory Deploy days (global-clot-deploy-days.md) was changed. Read it again before relying on it.");
  });
});

describe("a Clot other than the first", () => {
  it("writes one that is in force at once: its own channel is told, the others get a note and the file at their next turn", async () => {
    await write(PET, pet, "graphite");

    expect([...store.approvedMemories()]).toEqual([[PET, pet]]);
    expect(said()).toEqual([{ clot: "graphite", text: "Global memory added for every Clot: Pet (`global-clot-pet.md`). `/memory undo` takes it back." }]);
    expect(notes("graphite")).toEqual([]);
    for (const clot of ["home", "widgets"]) expect(notes(clot)).toEqual(["A global memory was added: Pet (global-clot-pet.md). It is listed in your MEMORY.md."]);

    await memory.beforeTurn("home");
    expect(folders.file("home", PET)).toBe(pet);
    expect(folders.index("home")).toContain("[Pet](global-clot-pet.md)");
    // Its own copy is as it wrote it, and nothing is said twice.
    await memory.afterTurn("graphite");
    expect(said()).toHaveLength(1);
    expect(folders.file("graphite", PET)).toBe(pet);
  });

  it("changes and removes one that another Clot wrote, and every Clot is told", async () => {
    await write(DEPLOY, deployV1, "home");
    await memory.beforeTurn("graphite");
    await write(DEPLOY, deployV2, "graphite");
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV2);
    expect(said().at(-1)).toEqual({ clot: "graphite", text: "Global memory changed for every Clot: Deploy days (`global-clot-deploy-days.md`). `/memory undo` takes it back." });
    expect(notes("home").at(-1)).toBe("The global memory Deploy days (global-clot-deploy-days.md) was changed. Read it again before relying on it.");

    folders.remove("graphite", DEPLOY);
    await memory.afterTurn("graphite");
    expect(store.approvedMemories().size).toBe(0);
    expect(notes("home").at(-1)).toBe("The global memory Deploy days (global-clot-deploy-days.md) was removed. Stop acting on it.");
    await memory.beforeTurn("home");
    expect(folders.file("home", DEPLOY)).toBeUndefined();
    expect(folders.index("home") ?? "").toBe("");
  });

  it("is not taken for putting back an old text when another Clot changed the file during its turn", async () => {
    await write(DEPLOY, deployV1, "home");
    await memory.beforeTurn("graphite");
    // The first Clot's turn is running, and another Clot's turn changes the file meanwhile.
    busy.add("home");
    await write(DEPLOY, deployV2, "graphite");
    busy.delete("home");
    expect(folders.file("home", DEPLOY)).toBe(deployV1);
    await memory.afterTurn("home");
    expect(folders.file("home", DEPLOY)).toBe(deployV2);
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV2);
    expect(said().filter((line) => line.clot === "home")).toEqual([{ clot: "home", text: "Global memory added for every Clot: Deploy days (`global-clot-deploy-days.md`). `/memory undo` takes it back." }]);
    expect(questions()).toEqual([]);
  });

  it("is asked about in its own chat when an outsider's text started its turn, and the answer reaches that Clot", async () => {
    await tainted(PET, pet, "graphite");
    expect(questions()).toEqual([]);
    expect(questions("graphite")).toHaveLength(1);
    expect(asks.snapshot(questions("graphite")[0]!)!.view).toMatchObject({ heading: "Allow graphite to give every Clot a memory?", body: pet });
    expect(store.approvedMemories().size).toBe(0);
    expect(notes("home")).toEqual([]);

    await asks.answer(questions("graphite")[0]!.id, { action: "allow" });
    expect([...store.approvedMemories()]).toEqual([[PET, pet]]);
    expect(notes("graphite")).toEqual(["The user approved the global memory Pet (global-clot-pet.md). It is now in every Clot's memory."]);
    expect(notes("home")).toEqual(["A global memory was added: Pet (global-clot-pet.md). It is listed in your MEMORY.md."]);

    await tainted(DEPLOY, deployV1, "graphite");
    await asks.answer(questions("graphite")[0]!.id, { action: "block" });
    expect(folders.file("graphite", DEPLOY)).toBeUndefined();
    expect(notes("graphite").at(-1)).toContain("Your copy was removed.");
    expect(store.approvedMemories().has(DEPLOY)).toBe(false);
  });

  it("is withdrawn when another Clot's change puts the file back to the text the question was about", async () => {
    await tainted(DEPLOY, deployV1, "graphite");
    expect(questions("graphite")).toHaveLength(1);
    await write(DEPLOY, deployV1, "home");
    await memory.afterTurn("graphite", { outsider: false });
    expect(questions("graphite")).toEqual([]);
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV1);
  });
});

describe("a global memory written in a turn an outsider's text started", () => {
  it("is asked about as a card with its full text, and spreads nowhere yet", async () => {
    await tainted(DEPLOY, deployV1);

    const view = asks.snapshot(questions()[0]!)!.view;
    expect(view).toMatchObject({ heading: "Allow Home to give every Clot a memory?", rows: [{ label: "File", value: DEPLOY }, { label: "Source", value: "Started by text from an outsider" }], body: deployV1, labels: { allow: "Allow", block: "Decline" } });
    expect(view.warning).toBe("Every Clot would trust it from then on.");
    expect(store.approvedMemories().size).toBe(0);
    expect(notes("graphite")).toEqual([]);

    // A later turn of the user's own does not put it in force behind the question.
    await memory.afterTurn("home", { outsider: false });
    expect(questions()).toHaveLength(1);
    expect(store.approvedMemories().size).toBe(0);
  });

  it("shows the text in force beside a changed one", async () => {
    await write(DEPLOY, deployV1);
    await tainted(DEPLOY, deployV2);
    expect(asks.snapshot(questions()[0]!)!.view).toMatchObject({ previous: deployV1, body: deployV2 });
  });

  it("on Allow, is in force as an untainted change would be", async () => {
    await tainted(DEPLOY, deployV1);
    await asks.answer(questions()[0]!.id, { action: "allow" });
    expect([...store.approvedMemories()]).toEqual([[DEPLOY, deployV1]]);
    expect(questions()).toEqual([]);
    expect(said().at(-1)!.text).toBe("Approved. Global memory added for every Clot: Deploy days (`global-clot-deploy-days.md`).");
    expect(notes("home")).toEqual(["The user approved the global memory Deploy days (global-clot-deploy-days.md). It is now in every Clot's memory."]);
    expect(notes("graphite")).toEqual(["A global memory was added: Deploy days (global-clot-deploy-days.md). It is listed in your MEMORY.md."]);
    expect(store.conversation.askOutcome(1)?.result).toBe("approved");
  });

  it("on Block, puts the Clot's copy back and tells it not to write it again", async () => {
    await tainted(DEPLOY, deployV1);
    await asks.answer(questions()[0]!.id, { action: "block" });
    expect(folders.file("home", DEPLOY)).toBeUndefined();
    expect(store.approvedMemories().size).toBe(0);
    expect(said().at(-1)!.text).toBe("Declined: global memory Deploy days (`global-clot-deploy-days.md`).");
    expect(notes("home")[0]).toBe("The user declined the global memory you wrote, Deploy days (global-clot-deploy-days.md). Your copy was removed. Do not write it again unless the user asks.");

    await write(DEPLOY, deployV1);
    await tainted(DEPLOY, deployV2);
    await asks.answer(questions()[0]!.id, { action: "block" });
    expect(folders.file("home", DEPLOY)).toBe(deployV1);
    expect(notes("home").at(-1)).toContain("Your copy was put back to the text in force.");
    expect(store.conversation.askOutcome(1)?.result).toBe("declined");
  });

  it("is withdrawn when the Clot removes the file or puts it back", async () => {
    await tainted(DEPLOY, deployV1);
    folders.remove("home", DEPLOY);
    await memory.afterTurn("home");
    expect(questions()).toEqual([]);
    expect(store.approvedMemories().size).toBe(0);
  });

  it("is asked about again with the newest text when the Clot changes it before the answer", async () => {
    await tainted(DEPLOY, deployV1);
    folders.put("home", DEPLOY, deployV2);
    await memory.afterTurn("home", { outsider: false });
    expect(questions()).toMatchObject([{ payload: { text: deployV2 } }]);
  });

  it("leaves a message typed in the chat to the Clot: a memory ask takes no feedback", async () => {
    await tainted(DEPLOY, deployV1);
    expect(await asks.onUserMessage("home", "after")).toBe(false);
    expect(questions()).toHaveLength(1);
  });

  it("is blocked at its deadline: the Clot's copy is put back, as for a no", async () => {
    await tainted(DEPLOY, deployV1);
    now += 10 * 60_000;
    await asks.sweep(false);
    expect(questions()).toEqual([]);
    expect(store.approvedMemories().size).toBe(0);
    expect(folders.file("home", DEPLOY)).toBeUndefined();
    expect(said().at(-1)!.text).toContain("Blocked: no answer within 10 minutes.");
    expect(store.conversation.askOutcome(1)?.result).toBe("timed_out");
  });

  it("is not applied by a later check when a stop caught the answer half-way: the copy is put back", async () => {
    await tainted(DEPLOY, deployV1);
    store.moveAsk(questions()[0].id, "open", "busy");
    await asks.sweep(true);
    expect(questions()).toEqual([]);
    await memory.afterTurn("home", { outsider: false });
    expect(store.approvedMemories().size).toBe(0);
    expect(folders.file("home", DEPLOY)).toBeUndefined();
    expect(notes("home").at(-1)).toContain("It is not in force, and your copy was put back.");
    expect(store.conversation.askOutcome(1)?.result).toBe("failed");
  });

  it("says a yes carried out before a stop stands", async () => {
    await tainted(DEPLOY, deployV1);
    const [ask] = questions();
    await memory.resolve("home", ask.payload as never, "yes");
    store.moveAsk(ask.id, "open", "busy");
    await asks.sweep(true);
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV1);
    expect(said().at(-1)!.text).toContain("is in force for every Clot");
    expect(store.conversation.askOutcome(1)?.result).toBe("approved");
  });

  it("puts the copy back when a question about it cannot be asked, so no later check applies it", async () => {
    conv.postAsk = async () => {
      throw new Error("down");
    };
    await tainted(DEPLOY, deployV1);
    expect(questions()).toEqual([]);
    await memory.afterTurn("home", { outsider: false });
    expect(store.approvedMemories().size).toBe(0);
    expect(folders.file("home", DEPLOY)).toBeUndefined();
  });

  it("is still a deletion applied at once", async () => {
    await write(DEPLOY, deployV1);
    folders.remove("home", DEPLOY);
    await memory.afterTurn("home", { outsider: true });
    expect(store.approvedMemories().size).toBe(0);
    expect(questions()).toEqual([]);
  });
});

describe("a deletion", () => {
  it("is applied at once, everywhere, with notes and a line in the writing Clot's channel", async () => {
    await write(DEPLOY, deployV1);
    await memory.beforeTurn("graphite");
    folders.remove("home", DEPLOY);
    await memory.afterTurn("home");

    expect(store.approvedMemories().size).toBe(0);
    expect(said().at(-1)!.text).toBe("Global memory removed from every Clot: Deploy days (`global-clot-deploy-days.md`). `/memory undo` brings it back.");
    expect(notes("graphite").at(-1)).toBe("The global memory Deploy days (global-clot-deploy-days.md) was removed. Stop acting on it.");

    await memory.beforeTurn("graphite");
    expect(folders.file("graphite", DEPLOY)).toBeUndefined();
    expect(folders.index("graphite")).toBe("");
  });

  it("is not taken from a missing folder: the files in force are written back into it", async () => {
    await write(DEPLOY, deployV1);
    folders.folders.delete("home");
    await memory.afterTurn("home");

    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV1);
    expect(folders.file("home", DEPLOY)).toBe(deployV1);
    expect(folders.index("home")).toContain(deployLine);
  });
});

describe("syncing before a turn", () => {
  it("puts back the copy of a memory that changed elsewhere and restores an edited block, keeping the Clot's own lines and its own memory file", async () => {
    await write(DEPLOY, deployV1);
    folders.folders.set("graphite", {
      files: new Map([
        [PET, pet],
        [DEPLOY, "stale"],
      ]),
      index: `- [Own](own.md) — mine\n${BLOCK_START}\n- [Tampered](x.md)\n${BLOCK_END}\n`,
    });
    await memory.beforeTurn("graphite");

    // Its own file is its own change, looked at after its turn; the one the first Clot changed is brought up to date.
    expect(folders.file("graphite", PET)).toBe(pet);
    expect(folders.file("graphite", DEPLOY)).toBe(deployV1);
    expect(folders.index("graphite")).toBe(`${BLOCK_START}\n${deployLine}\n${BLOCK_END}\n- [Own](own.md) — mine\n`);
  });

  it("takes a memory folder copied from another working directory (a Clot moved onto a repository) as it takes its own: its block is renewed, its own lines stay, and the copy is no change of its own", async () => {
    await write(DEPLOY, deployV1);
    // What the move copied: the global file as it was, the Clot's own memory and its index with the daemon's block, written for the old folder.
    folders.folders.set("graphite", {
      files: new Map([[DEPLOY, deployV1]]),
      index: `${BLOCK_START}\n${deployLine}\n${BLOCK_END}\n- [Own](own.md) — mine\n`,
    });
    // Another Clot changed the file after the copy was made, before the first turn on the new folder.
    await write(DEPLOY, deployV2);
    await memory.beforeTurn("graphite");
    expect(folders.file("graphite", DEPLOY)).toBe(deployV2);
    expect(folders.index("graphite")).toBe(`${BLOCK_START}\n${deployLine}\n${BLOCK_END}\n- [Own](own.md) — mine\n`);
    // Looked at after its turn, nothing in it is a change: the copy is not taken for a Clot writing the old text back.
    await memory.afterTurn("graphite", { outsider: false });
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV2);
    expect(questions("graphite")).toEqual([]);
    expect(said().filter((s) => s.clot === "graphite")).toEqual([]);
  });

  it("writes nothing when the folder is already up to date", async () => {
    await write(DEPLOY, deployV1);
    await memory.beforeTurn("graphite");
    const writes = folders.writes.length;
    await memory.beforeTurn("graphite");
    expect(folders.writes).toHaveLength(writes);
  });

  it("leaves a Clot's own changes alone and only keeps its block", async () => {
    await write(DEPLOY, deployV1);
    for (const clot of ["home", "graphite"]) {
      folders.put(clot, DEPLOY, deployV2);
      folders.put(clot, PET, pet);
    }
    await memory.beforeTurn("home");
    expect(folders.file("home", DEPLOY)).toBe(deployV2);
    expect(folders.file("home", PET)).toBe(pet);
    expect(folders.index("home")).toBe(`${BLOCK_START}\n${deployLine}\n${BLOCK_END}\n`);
    // Before this Clot's next turn the text in force replaces the copy that is not its own change: it never saw it.
    await memory.beforeTurn("graphite");
    expect(folders.file("graphite", DEPLOY)).toBe(deployV1);
    expect(folders.file("graphite", PET)).toBe(pet);
  });

  it("never throws: a failed sync is tried again before the next turn", async () => {
    await write(DEPLOY, deployV1);
    folders.failRead.add("graphite");
    await expect(memory.beforeTurn("graphite")).resolves.toBeUndefined();
    folders.failRead.delete("graphite");
    await memory.beforeTurn("graphite");
    expect(folders.file("graphite", DEPLOY)).toBe(deployV1);

    folders.failRead.add("home");
    await expect(memory.afterTurn("home")).resolves.toBeUndefined();
  });
});

describe("/memory undo", () => {
  it("steps back through additions, changes and deletions, putting the writing Clot's copy back to match", async () => {
    await write(DEPLOY, deployV1);
    await write(DEPLOY, deployV2);
    folders.remove("home", DEPLOY);
    await memory.afterTurn("home");

    expect(await memory.undo()).toBe("Undid the removal of global memory Deploy days (`global-clot-deploy-days.md`).");
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV2);
    expect(folders.file("home", DEPLOY)).toBe(deployV2);
    expect(notes("graphite").at(-1)).toBe("A global memory was added: Deploy days (global-clot-deploy-days.md). It is listed in your MEMORY.md.");
    expect(notes("home").at(-1)).toBe("The user undid the removal of global memory Deploy days (`global-clot-deploy-days.md`). Your copy was put back to match. Do not write it again unless the user asks.");

    expect(await memory.undo()).toBe("Undid the change to global memory Deploy days (`global-clot-deploy-days.md`).");
    expect(folders.file("home", DEPLOY)).toBe(deployV1);
    expect(await memory.undo()).toBe("Undid the addition of global memory Deploy days (`global-clot-deploy-days.md`).");
    expect(folders.file("home", DEPLOY)).toBeUndefined();
    expect(store.approvedMemories().size).toBe(0);
    expect(await memory.undo()).toBe("There is no global memory change left to undo.");

    // The copies put back are not taken for new changes.
    await memory.afterTurn("home");
    expect(store.approvedMemories().size).toBe(0);
    await memory.beforeTurn("graphite");
    expect(folders.file("graphite", DEPLOY)).toBeUndefined();
  });

  it("tells the Clot that wrote the change, and every other Clot, and puts every folder back to match", async () => {
    await write(PET, pet, "graphite");
    await memory.beforeTurn("home");
    expect(folders.file("home", PET)).toBe(pet);
    expect(await memory.undo()).toBe("Undid the addition of global memory Pet (`global-clot-pet.md`).");
    expect(folders.file("graphite", PET)).toBeUndefined();
    expect(notes("graphite").at(-1)).toBe("The user undid the addition of global memory Pet (`global-clot-pet.md`). Your copy was put back to match. Do not write it again unless the user asks.");
    expect(notes("home").at(-1)).toBe("The global memory Pet (global-clot-pet.md) was removed. Stop acting on it.");
    expect(notes("widgets").at(-1)).toBe("The global memory Pet (global-clot-pet.md) was removed. Stop acting on it.");
    await memory.beforeTurn("home");
    expect(folders.file("home", PET)).toBeUndefined();
    await memory.afterTurn("graphite");
    await memory.afterTurn("home");
    expect(store.approvedMemories().size).toBe(0);
  });

  it("is refused while the file has an open question, and changes nothing", async () => {
    await write(DEPLOY, deployV1);
    folders.put("home", DEPLOY, deployV2);
    await memory.afterTurn("home", { outsider: true });
    expect(await memory.undo()).toBe("`global-clot-deploy-days.md` has a question waiting for your answer. Answer it first, then undo.");
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV1);
    expect(folders.file("home", DEPLOY)).toBe(deployV2);
  });

  it("puts the writing Clot's copy back only after a running turn", async () => {
    await write(DEPLOY, deployV1);
    busy.add("home");
    await memory.undo();
    expect(folders.file("home", DEPLOY)).toBe(deployV1);
    busy.delete("home");
    await memory.afterTurn("home");
    expect(folders.file("home", DEPLOY)).toBeUndefined();
    expect(store.approvedMemories().size).toBe(0);
  });
});

describe("/memory", () => {
  it("lists only what is in force", async () => {
    expect(memory.list()).toBe("No global memories are in force.");
    await write(DEPLOY, deployV1);
    folders.put("home", "global-clot-x.md", "No front matter.");
    await memory.afterTurn("home", { outsider: true });
    expect(memory.list()).toBe(["Global memories in force:", "- Deploy days (`global-clot-deploy-days.md`): when the user deploys"].join("\n"));
  });
});
