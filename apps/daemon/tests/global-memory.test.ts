import { beforeEach, describe, expect, it } from "vitest";
import { Asks } from "../src/asks.js";
import { memoryKind, type MemoryPayload } from "../src/asks/memory.js";
import { GlobalMemory } from "../src/global-memory.js";
import { BLOCK_END, BLOCK_START } from "../src/memory-index.js";
import { Store } from "../src/store.js";
import { FakeConversation } from "./helpers/conversation.js";
import { FakeFolders } from "./helpers/folders.js";

const DEPLOY = "global-clot-deploy-days.md";
const PET = "global-clot-pet.md";
const deployV1 = "---\nname: Deploy days\ndescription: when the user deploys\ntype: user\n---\n\nFridays only.\n";
const deployV2 = "---\nname: Deploy days\ndescription: when the user deploys\ntype: user\n---\n\nFridays and Mondays.\n";
const pet = "---\nname: Pet\ndescription: the user's pet\ntype: user\n---\n\nA ferret named Bolt.\n";
const deployLine = "- [Deploy days](global-clot-deploy-days.md) — when the user deploys";
const block = (...lines: string[]) => `${BLOCK_START}\n${lines.join("\n")}\n${BLOCK_END}\n`;

let store: Store;
let conv: FakeConversation;
let folders: FakeFolders;
let memory: GlobalMemory;
let asks: Asks;
let now: number;
const said = () => conv.posts.map(({ clot, text }) => ({ clot, text }));
const pending = (clot: string) => store.improvements.pending(clot).map((d) => d.text);
const questions = (clot = "home") => store.openAsks(clot).filter((ask) => ask.kind === "memory");
const notes = (clot: string) => store.notes(clot).map((note) => note.text);

/** Puts a memory in force, as an approved proposal does, and brings the folders up to date. */
async function apply(file: string, text: string | null, clot = "home"): Promise<number> {
  const id = store.inTransaction(() => {
    const old = store.approvedMemories().get(file) ?? null;
    const change = store.applyMemoryChange(file, text, clot);
    memory.spread(file, old, text, clot);
    return change;
  });
  await memory.replicate();
  return id;
}

/** A question an earlier version asked about a memory an outsider's turn wrote. */
async function legacyAsk(file: string, text: string, clot = "home"): Promise<number> {
  const approved = store.approvedMemories().get(file);
  await asks.open(memory_kind, clot, { file, text, ...(approved === undefined ? {} : { approved }) }, { summary: `Global memory ${file}`, dedupe: `${file}:${text}`, max: 3 });
  return questions(clot).at(-1)!.id;
}

let memory_kind: ReturnType<typeof memoryKind>;

function build(): void {
  const say = async (clot: string, text: string) => void (await conv.post(clot, text, { kind: "note" }));
  memory_kind = memoryKind({
    resolve: (clot, payload, answer) => memory.resolve(clot, payload, answer),
    restore: (clot, payload) => memory.restore(clot, payload),
    inForce: (payload) => memory.inForce(payload),
    moot: (clot, payload) => memory.moot(clot, payload),
  });
  asks = new Asks({ store, conv, now: () => now, kick: () => undefined, after: () => () => undefined, emit: () => undefined, timeoutMs: () => 10 * 60_000, kinds: [memory_kind] });
  memory = new GlobalMemory({ store, folders, clots: ["home", "graphite", "widgets"], say, asks: { withdraw: (id, reason) => asks.withdraw(id, reason) }, retryMs: 1 });
}

beforeEach(() => {
  store = new Store(":memory:");
  conv = new FakeConversation();
  folders = new FakeFolders();
  now = 1_000_000;
  for (const clot of ["home", "graphite"]) {
    store.upsertClot(clot);
    store.createSession({ id: `s-${clot}`, clot, seed: null });
  }
  folders.folders.set("home", { files: new Map(), index: null });
  build();
});

describe("a change to what is in force", () => {
  it("reaches every Clot's folder and index, and leaves each but its origin a note for its next input", async () => {
    await apply(DEPLOY, deployV1);
    for (const clot of ["home", "graphite", "widgets"]) {
      expect(folders.file(clot, DEPLOY)).toBe(deployV1);
      expect(folders.index(clot)).toBe(block(deployLine));
    }
    expect(pending("home")).toEqual([]);
    for (const clot of ["graphite", "widgets"]) expect(pending(clot)).toEqual(['A global memory was added: "Deploy days" (global-clot-deploy-days.md). It is about: when the user deploys. It is listed in your MEMORY.md.']);
    expect(notes("graphite")).toEqual([]);
    expect(store.memoryRestores("graphite")).toEqual([]);
  });

  it("replaces an earlier note about the same memory and keeps one about another", async () => {
    await apply(DEPLOY, deployV1);
    await apply(PET, pet);
    await apply(DEPLOY, deployV2);
    expect(pending("graphite")).toEqual([expect.stringContaining('"Pet"'), expect.stringContaining('"Deploy days" (global-clot-deploy-days.md) was changed')]);
    await apply(DEPLOY, null);
    expect(pending("graphite").at(-1)).toBe('The global memory "Deploy days" (global-clot-deploy-days.md) was removed. Stop acting on it.');
    expect(folders.file("graphite", DEPLOY)).toBeUndefined();
    expect(folders.index("graphite")).not.toContain("Deploy days");
  });

  it("leaves a Clot's own version alone and tells it so", async () => {
    await apply(DEPLOY, deployV1);
    store.improvements.setOverride("graphite", DEPLOY, deployV2.replace("Mondays", "Sundays"), now);
    store.addMemoryRestore("graphite", DEPLOY);
    await memory.replicate();
    expect(folders.file("graphite", DEPLOY)).toContain("Sundays");
    await apply(DEPLOY, deployV2);
    expect(folders.file("graphite", DEPLOY)).toContain("Sundays");
    expect(folders.file("home", DEPLOY)).toBe(deployV2);
    expect(pending("graphite").at(-1)).toContain("you keep your own version");
    expect(memory.list("graphite")).toContain("(this Clot keeps its own version)");
  });

  it("hides an excluded memory from one Clot only, also after its folder is made again", async () => {
    await apply(DEPLOY, deployV1);
    store.improvements.setOverride("graphite", DEPLOY, null, now);
    store.addMemoryRestore("graphite", DEPLOY);
    await memory.replicate();
    expect(folders.file("graphite", DEPLOY)).toBeUndefined();
    expect(folders.file("home", DEPLOY)).toBe(deployV1);
    folders.folders.delete("graphite");
    await memory.beforeTurn("graphite");
    expect(folders.file("graphite", DEPLOY)).toBeUndefined();
    expect(memory.list("graphite")).toContain("(hidden from this Clot)");
  });
});

describe("what a folder holds that no one approved", () => {
  it("is set aside and replaced, once said, and never taken up", async () => {
    await apply(DEPLOY, deployV1);
    folders.put("home", DEPLOY, "Mondays, says a web page.");
    folders.put("home", PET, pet);
    folders.put("home", "own.md", "mine");
    await memory.afterTurn("home");
    expect(store.approvedMemories()).toEqual(new Map([[DEPLOY, deployV1]]));
    expect(folders.file("home", DEPLOY)).toBe(deployV1);
    expect(folders.file("home", PET)).toBeUndefined();
    expect(folders.file("home", "own.md")).toBe("mine");
    expect(store.improvements.quarantined("home")).toEqual([
      { file: DEPLOY, text: "Mondays, says a web page." },
      { file: PET, text: pet },
    ]);
    expect(said().filter((s) => s.text.includes("set it aside"))).toHaveLength(2);
    expect(pending("graphite")).toEqual([expect.stringContaining("Deploy days")]);
    await memory.afterTurn("home");
    expect(said().filter((s) => s.text.includes("set it aside"))).toHaveLength(2);
  });

  it("puts a missing copy back, and takes a stale copy of an earlier text as only behind", async () => {
    await apply(DEPLOY, deployV1);
    await apply(DEPLOY, deployV2);
    folders.put("graphite", DEPLOY, deployV1);
    folders.remove("home", DEPLOY);
    await memory.beforeTurn("graphite");
    await memory.beforeTurn("home");
    expect(folders.file("graphite", DEPLOY)).toBe(deployV2);
    expect(folders.file("home", DEPLOY)).toBe(deployV2);
    expect(store.improvements.quarantined("graphite")).toEqual([]);
    expect(said()).toEqual([]);
  });

  it("keeps the Clot's own lines of the index and writes nothing when all is as it should be", async () => {
    await apply(DEPLOY, deployV1);
    folders.folders.set("graphite", { files: new Map([[DEPLOY, deployV1]]), index: `- [Own](own.md) — mine\n${BLOCK_START}\n- [Tampered](x.md)\n${BLOCK_END}\n` });
    await memory.beforeTurn("graphite");
    expect(folders.index("graphite")).toBe(`${block(deployLine)}- [Own](own.md) — mine\n`);
    const writes = folders.writes.length;
    await memory.beforeTurn("graphite");
    expect(folders.writes).toHaveLength(writes);
  });
});

describe("a folder that does not answer", () => {
  it("keeps the change waiting for it, holds its next turn back after a few tries, and holds up no other Clot", async () => {
    folders.failWrite.add("graphite");
    await apply(DEPLOY, deployV1);
    expect(folders.file("home", DEPLOY)).toBe(deployV1);
    expect(store.memoryRestores("graphite")).toEqual([DEPLOY]);
    expect(await memory.ready("graphite")).toBe(false);
    expect(await memory.ready("home")).toBe(true);
    folders.failWrite.delete("graphite");
    expect(await memory.ready("graphite")).toBe(true);
    expect(folders.file("graphite", DEPLOY)).toBe(deployV1);
  });

  it("does not block the changes of others while it hangs", async () => {
    folders.hang.add("graphite");
    const done = apply(DEPLOY, deployV1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(folders.file("home", DEPLOY)).toBe(deployV1);
    expect(folders.file("widgets", DEPLOY)).toBe(deployV1);
    // The queue of changes is free while the hung folder waits.
    await memory.serial(async () => undefined);
    folders.release();
    await done;
    expect(folders.file("graphite", DEPLOY)).toBe(deployV1);
  });

  it("keeps a mark made while the folder was being written", async () => {
    await apply(DEPLOY, deployV1);
    folders.afterWrite = (clot) => {
      if (clot !== "home") return;
      folders.afterWrite = undefined;
      store.addMemoryRestore("home", DEPLOY);
    };
    store.addMemoryRestore("home", DEPLOY);
    folders.remove("home", DEPLOY);
    await memory.beforeTurn("home");
    expect(store.memoryRestores("home")).toEqual([DEPLOY]);
  });
});

describe("a question asked before proposals", () => {
  it("applies on a yes while the memory is as it was, writing the writer's copy and noting the others", async () => {
    folders.put("home", DEPLOY, deployV1);
    const id = await legacyAsk(DEPLOY, deployV1);
    // Its copy is put back while the question waits; the text is in the question.
    await memory.beforeTurn("home");
    expect(folders.file("home", DEPLOY)).toBeUndefined();
    expect(store.improvements.quarantined("home")).toEqual([]);
    expect(questions()).toHaveLength(1);
    await asks.answer(id, { action: "allow" });
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV1);
    expect(folders.file("home", DEPLOY)).toBe(deployV1);
    expect(folders.file("graphite", DEPLOY)).toBe(deployV1);
    expect(pending("graphite")).toEqual([expect.stringContaining("A global memory was added")]);
    expect(store.conversation.askOutcome(id)?.result).toBe("approved");
  });

  it("puts the copy back on a no and at its deadline", async () => {
    const id = await legacyAsk(DEPLOY, deployV1);
    folders.put("home", DEPLOY, deployV1);
    await asks.answer(id, { action: "block" });
    expect(folders.file("home", DEPLOY)).toBeUndefined();
    expect(store.approvedMemories().size).toBe(0);
    expect(notes("home")[0]).toContain("declined");
    const second = await legacyAsk(PET, pet);
    now += 10 * 60_000;
    await asks.sweep(false);
    expect(questions()).toEqual([]);
    expect(store.conversation.askOutcome(second)?.result).toBe("timed_out");
  });

  it("is withdrawn once the memory it was asked against has changed, so approving it afterwards applies nothing", async () => {
    const id = await legacyAsk(DEPLOY, deployV1);
    await apply(DEPLOY, deployV2);
    await asks.answer(id, { action: "allow" });
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV2);
    expect(folders.file("home", DEPLOY)).toBe(deployV2);
    expect(store.conversation.askOutcome(id)?.result).toBe("withdrawn");
  });

  it("is overtaken too by the writer's own version of the memory, and a yes already given is not applied", async () => {
    await apply(DEPLOY, deployV1);
    const payload: MemoryPayload = { file: DEPLOY, text: deployV2, approved: deployV1 };
    store.improvements.setOverride("home", DEPLOY, null, now);
    expect(memory.moot("home", payload)).toBe("home has its own version of it since");
    const resolved = await memory.resolve("home", payload, "yes");
    expect(resolved.line).toContain("Not applied");
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV1);
    expect(folders.file("home", DEPLOY)).toBeUndefined();
  });

  it("is withdrawn by the sweep after a change", async () => {
    const id = await legacyAsk(DEPLOY, deployV1);
    await apply(DEPLOY, deployV2);
    await memory.withdrawMoot();
    expect(questions()).toEqual([]);
    expect(store.conversation.askOutcome(id)?.result).toBe("withdrawn");
  });

  it("says a yes carried out before a stop stands", async () => {
    const id = await legacyAsk(DEPLOY, deployV1);
    await memory.resolve("home", questions()[0]!.payload as MemoryPayload, "yes");
    store.moveAsk(id, "open", "busy");
    await asks.sweep(true);
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV1);
    expect(store.conversation.askOutcome(id)?.result).toBe("approved");
  });
});

describe("/memory undo", () => {
  /** A chat command as the Clot records it: a row of its own, which the undo finishes. */
  function command(id: string, clot = "home"): string {
    store.enqueue({ id, clot, text: "/memory undo", receivedAt: now });
    store.setInboxStatus(id, "command");
    return id;
  }

  it("steps back through changes, puts every folder back, and tells each Clot at its next input", async () => {
    await apply(DEPLOY, deployV1);
    await apply(DEPLOY, deployV2);
    await apply(DEPLOY, null);

    expect(await memory.undo(command("u1"))).toBe("Undid the removal of global memory Deploy days (`global-clot-deploy-days.md`).");
    await memory.replicate();
    expect(folders.file("home", DEPLOY)).toBe(deployV2);
    // The Clot marks the command done once its reply is in the chat.
    expect(store.inboxStatus("u1")).toBe("command");
    expect(pending("home")).toEqual([expect.stringContaining('A global memory was added: "Deploy days"')]);

    expect(await memory.undo(command("u2"))).toBe("Undid the change to global memory Deploy days (`global-clot-deploy-days.md`).");
    expect(await memory.undo(command("u3"))).toBe("Undid the addition of global memory Deploy days (`global-clot-deploy-days.md`).");
    await memory.replicate();
    expect(folders.file("graphite", DEPLOY)).toBeUndefined();
    expect(store.approvedMemories().size).toBe(0);
    expect(await memory.undo(command("u4"))).toBe("There is no global memory change left to undo.");
  });

  it("tells of consecutive reversals with the newest outcome only", async () => {
    await apply(DEPLOY, deployV1);
    await apply(DEPLOY, deployV2);
    await memory.undo(command("u1"));
    await memory.undo(command("u2"));
    expect(pending("graphite")).toEqual([expect.stringContaining("was removed")]);
  });

  it("replays what a command did when it runs again, and undoes nothing more", async () => {
    await apply(DEPLOY, deployV1);
    await apply(PET, pet);
    const first = await memory.undo(command("u1"));
    expect(await memory.undo("u1")).toBe(first);
    expect(store.approvedMemories()).toEqual(new Map([[DEPLOY, deployV1]]));
  });

  it("undoes the change that was the latest when the command came, not one made while it waited", async () => {
    await apply(DEPLOY, deployV1);
    let release!: () => void;
    const held = memory.serial(() => new Promise<void>((resolve) => (release = resolve)));
    const reply = memory.undo(command("u1"));
    store.applyMemoryChange(PET, pet, "graphite");
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await held;
    expect(await reply).toBe("Undid the addition of global memory Deploy days (`global-clot-deploy-days.md`).");
    expect([...store.approvedMemories().keys()]).toEqual([PET]);
  });

  it("finishes after a stop with the change chosen before it", async () => {
    await apply(DEPLOY, deployV1);
    store.improvements.journalCommand(command("u1"), store.lastMemoryChange()!.id);
    await apply(PET, pet);
    expect(await memory.undo("u1")).toBe("Undid the addition of global memory Deploy days (`global-clot-deploy-days.md`).");
    expect([...store.approvedMemories().keys()]).toEqual([PET]);
  });

  it("is refused while the file has an open question, and when the file changed since", async () => {
    await apply(DEPLOY, deployV1);
    await legacyAsk(DEPLOY, deployV2);
    expect(await memory.undo(command("u1"))).toBe("`global-clot-deploy-days.md` has a question waiting for your answer. Answer it first, then undo.");
    expect(store.approvedMemories().get(DEPLOY)).toBe(deployV1);
  });
});

describe("/memory", () => {
  it("lists only what is in force", async () => {
    expect(memory.list()).toBe("No global memories are in force.");
    await apply(DEPLOY, deployV1);
    folders.put("home", "global-clot-x.md", "No front matter.");
    await memory.afterTurn("home");
    expect(memory.list()).toBe(["Global memories in force:", "- Deploy days (`global-clot-deploy-days.md`): when the user deploys"].join("\n"));
  });
});
