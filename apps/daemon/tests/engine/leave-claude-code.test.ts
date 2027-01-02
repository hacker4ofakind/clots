import { beforeEach, describe, expect, it } from "vitest";
import type { AgentRunner, TurnRequest, TurnResult, WorkerTurnRequest } from "../../src/agent/runner.js";
import { NOT_SUMMED_UP } from "../../src/audit/handoff.js";
import { Clot } from "../../src/clot.js";
import { leaveClaudeCode } from "../../src/engine/leave-claude-code.js";
import { DEFAULT_MODELS } from "../../src/models.js";
import { Store } from "../../src/store.js";
import { Workers } from "../../src/workers.js";
import { FakeConversation } from "../helpers/conversation.js";
import { until } from "../helpers/engine.js";

let store: Store;
let turns: TurnRequest[];
let conv: FakeConversation;
let ids: number;
const clock = 1_800_000_000_000;

const runner: AgentRunner = {
  startTurn(req) {
    turns.push(req);
    const done = (async (): Promise<TurnResult> => {
      req.onText("ok");
      return { sessionId: req.resume ?? req.newSessionId!, contextPercent: 5, ok: true, responded: true };
    })();
    return { push: () => false, stop: () => undefined, done };
  },
};

interface World {
  clots: Map<string, Clot>;
  workers: Workers;
}

/** A daemon over the store, as it starts: what is left of Claude Code is marked before any Clot or worker does anything. */
async function daemon(names = ["a"], chatgpt?: string): Promise<World> {
  leaveClaudeCode(store, chatgpt);
  const w = { clots: new Map<string, Clot>() } as World;
  w.workers = new Workers({
    store,
    models: (clot) => (clot === chatgpt ? { plan: "chatgpt", choices: DEFAULT_MODELS.chatgpt } : { plan: "claude", choices: DEFAULT_MODELS.claude }),
    runnerFor: () => runner,
    container: {
      defaultBranch: async () => "main",
      addWorktree: async (_clot, { workerId }) => `/workspace/worktrees/${workerId}`,
      removeWorktree: async () => undefined,
      worktreeExists: async () => true,
    },
    prsForBranch: async () => [],
    knows: () => true,
    repoOf: () => "o/r",
    limit: 3,
    now: () => clock,
    newId: () => `w${(ids += 1)}`,
    random: () => "ab",
    every: () => () => undefined,
    after: () => () => undefined,
    kick: (clot) => w.clots.get(clot)?.kick(),
    pause: async () => undefined,
    announce: async () => undefined,
    timeZone: "UTC",
  } as ConstructorParameters<typeof Workers>[0]);
  for (const name of names) {
    const clot = new Clot({ name, store, conv, timeZone: "UTC", rolloverPercent: 65, now: () => new Date(clock), newId: () => `s${(ids += 1)}`, schedule: () => undefined, runner, workerLines: (of) => w.workers.lines(of) });
    w.clots.set(name, clot);
    await clot.init();
  }
  await w.workers.startUp();
  return w;
}

const tell = async (w: World, clot: string, text: string) => {
  const id = `m${(ids += 1)}`;
  store.conversation.add({ id, clot, sessionId: null, kind: "user", text, createdAt: clock });
  await w.clots.get(clot)!.onMessage({ id, text, at: new Date(clock) });
};

/** A Clot that has talked, as an earlier daemon left it: a started session, and its chat. */
function talked(clot: string, o: { onEngine?: boolean } = {}): string {
  const id = `old-${clot}`;
  store.upsertClot(clot);
  store.createSession({ id, clot, seed: null });
  store.markSessionStarted(id);
  if (o.onEngine) store.engine.begin(id, clot);
  store.conversation.add({ id: `said-${clot}`, clot, sessionId: id, kind: "user", text: `The word of ${clot} is HERON-${clot}.`, createdAt: clock });
  return id;
}

const brief = "Fix the HEADER in a.ts.";
/** A worker that has run one turn, and waits to be told more. */
function worked(id: string, clot: string, o: { onEngine?: boolean } = {}): void {
  store.createWorker({ id, clot, title: "Fix", brief, model: "sonnet", effort: "high", branch: `clot/fix-${id}`, base: "main", worktree: `/workspace/worktrees/${id}`, urgent: false, gateOk: true });
  store.setWorker(id, { status: "idle", started: true, turnSeq: 1 });
  if (o.onEngine) store.engine.begin(id, clot);
}

const mains = (clot: string) => turns.filter((turn) => turn.role === "main" && turn.prompt.includes(`for ${clot}`));
const ofWorker = (id: string) => turns.filter((turn): turn is WorkerTurnRequest => turn.role === "worker" && (turn.resume ?? turn.newSessionId) === id);
const said = (clot: string) => conv.posts.filter((post) => post.clot === clot && post.text === NOT_SUMMED_UP);
const text = (turn: TurnRequest) => `${turn.context ?? ""}\n${turn.prompt}`;

beforeEach(() => {
  store = new Store(":memory:");
  turns = [];
  conv = new FakeConversation();
  ids = 0;
});

describe("a database last used by Claude Code", () => {
  it.each([["said so", "claude-code"], ["says nothing of it", undefined]])("that %s starts, and each Clot says once that it starts again from its last messages", async (_name, current) => {
    if (current) store.setState("engine:current", current);
    talked("a");
    talked("b");
    await daemon(["a", "b"]);
    const w = await daemon(["a", "b"]);
    expect([said("a").length, said("b").length]).toEqual([1, 1]);
    for (const clot of ["a", "b"]) {
      await tell(w, clot, `Which word, for ${clot}?`);
      const turn = mains(clot).at(-1)!;
      expect(turn.resume).toBeUndefined();
      expect(turn.newSessionId).not.toBe(`old-${clot}`);
      expect(text(turn)).toContain(`HERON-${clot}`);
    }
    // The session it begins is gone on with, across another restart too.
    const again = await daemon(["a", "b"]);
    await tell(again, "a", "And now, for a?");
    expect(mains("a").at(-1)).toMatchObject({ resume: mains("a")[0]!.newSessionId });
    expect([said("a").length, said("b").length]).toEqual([1, 1]);
  });

  it("tells a turn that a stop cut off once, as the prompt and not in the history too", async () => {
    store.setState("engine:current", "claude-code");
    talked("a");
    store.conversation.add({ id: "ran", clot: "a", sessionId: "old-a", kind: "user", text: "PLOVER for a", createdAt: clock });
    store.enqueue({ id: "ran", clot: "a", text: "PLOVER for a", receivedAt: clock });
    store.setInboxStatus("ran", "running");
    await daemon();
    await until(() => turns.length > 0);
    expect(text(turns[0]!).split("PLOVER")).toHaveLength(2);
    expect(text(turns[0]!)).toContain("HERON-a");
  });

  it("goes on after the reset with what a usage limit cut off", async () => {
    store.setState("engine:current", "claude-code");
    const old = talked("a");
    store.setInterrupted(old, true, "digest", "event-1", true);
    store.setPausedUntil("a", clock / 1000 + 3600);
    await daemon();
    expect(store.activeSession("a")).toMatchObject({ interrupted: true, interruptedKind: "digest", interruptedEvent: "event-1", interruptedOutsider: true });
    expect(store.activeSession("a")!.id).not.toBe(old);
  });

  it("gives a handover that a usage limit cut off its task again, as the handover it was", async () => {
    store.setState("engine:current", "claude-code");
    const old = talked("a");
    store.enqueue({ id: "task", clot: "a", text: "Look into the PLOVER export.", receivedAt: clock, kind: "message", handoffId: "h-1", outsider: true });
    store.setInboxStatus("task", "done");
    store.enqueue({ id: "later", clot: "a", text: "Another thing, long done.", receivedAt: clock + 1, kind: "message" });
    store.setInboxStatus("later", "done");
    store.setInterrupted(old, true, "message", null, true, "h-1");
    store.setPausedUntil("a", clock / 1000 + 3600);
    await daemon();
    expect(turns).toEqual([]);
    expect(store.inboxStatus("task")).toBe("pending");
    store.setPausedUntil("a", null);
    const w = await daemon();
    w.clots.get("a")!.kick();
    await until(() => turns.length > 0);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toContain("Look into the PLOVER export.");
    expect(text(turns[0]!)).not.toContain("Another thing");
    expect(store.inboxStatus("task")).toBe("done");
  });

  it("does not run again what the user stopped", async () => {
    store.setState("engine:current", "claude-code");
    const old = talked("a");
    store.enqueue({ id: "stopped", clot: "a", text: "Delete the PLOVER branch.", receivedAt: clock, kind: "message" });
    store.setInboxStatus("stopped", "done");
    store.setInterrupted(old, true, "message");
    const w = await daemon();
    w.clots.get("a")!.kick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(turns).toEqual([]);
    expect(store.inboxStatus("stopped")).toBe("done");
    expect(store.activeSession("a")).toMatchObject({ interrupted: true });
  });

  it("gives its brief to a worker whose first turn was cut off before a word came", async () => {
    store.setState("engine:current", "claude-code");
    talked("a");
    worked("w-cut", "a");
    store.setWorker("w-cut", { started: false, interrupted: true });
    store.queueWorker("w-cut");
    await daemon();
    await until(() => ofWorker("w-cut").length > 0);
    expect(ofWorker("w-cut")[0]!.resume).toBeUndefined();
    expect(ofWorker("w-cut")[0]!.prompt).toContain("HEADER");
  });

  it("loses no message that waited", async () => {
    store.setState("engine:current", "claude-code");
    talked("a");
    store.conversation.add({ id: "waits", clot: "a", sessionId: null, kind: "user", text: "PLOVER for a", createdAt: clock });
    store.enqueue({ id: "waits", clot: "a", text: "PLOVER for a", receivedAt: clock });
    const w = await daemon();
    w.clots.get("a")!.kick();
    await until(() => store.pendingRows("a").length === 0 && turns.length > 0);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toContain("PLOVER");
    expect(turns[0]!.resume).toBeUndefined();
    // It is given once: as the message, not among the last ones too.
    expect(text(turns[0]!).split("PLOVER")).toHaveLength(2);
  });

  it("has a worker begin again from its brief, in a new session, with a note", async () => {
    store.setState("engine:current", "claude-code");
    talked("a");
    worked("w-old", "a");
    // One that had gone back to Claude Code still has a record, of an older session of its ID.
    worked("w-back", "a", { onEngine: true });
    const before = store.engine.get("w-back")!.engineId;
    await daemon();
    expect(store.engine.get("w-back")!.engineId).not.toBe(before);
    // A restart wakes none that has nothing to do.
    await daemon();
    expect(turns).toEqual([]);
    for (const id of ["w-old", "w-back"]) {
      const world = await daemon();
      await world.workers.message("a", id, "Add a line to it.");
      await until(() => ofWorker(id).length === 1 && store.getWorker(id)!.status === "idle");
      const [first] = ofWorker(id);
      expect(first!.newSessionId).toBe(id);
      for (const part of [brief, `clot/fix-${id}`, "could not come along", "git log", "Add a line to it."]) expect(first!.prompt).toContain(part);
      await world.workers.message("a", id, "And another.");
      await until(() => ofWorker(id).length === 2 && store.getWorker(id)!.status === "idle");
      expect(ofWorker(id)[1]).toMatchObject({ resume: id });
      expect(ofWorker(id)[1]!.prompt).not.toContain(brief);
    }
  });

  it("leaves a Clot and a worker alone that were on the engine already", async () => {
    // Of an install that moved to the engine but never wrote which: its records are the sessions'.
    talked("b", { onEngine: true });
    worked("w-b", "b", { onEngine: true });
    const before = store.engine.get("w-b")!.engineId;
    const w = await daemon(["b"]);
    expect(said("b")).toEqual([]);
    expect(store.activeSession("b")!.id).toBe("old-b");
    expect(store.engine.get("w-b")!.engineId).toBe(before);
    await w.workers.message("b", "w-b", "Go on.");
    await until(() => ofWorker("w-b").length === 1);
    expect(ofWorker("w-b")[0]).toMatchObject({ resume: "w-b" });
    expect(ofWorker("w-b")[0]!.prompt).not.toContain(brief);
  });

  it("leaves the ChatGPT Clot and its worker alone: they were the engine's all along", async () => {
    store.setState("engine:current", "claude-code");
    talked("x", { onEngine: true });
    worked("w-x", "x", { onEngine: true });
    const before = store.engine.get("w-x")!.engineId;
    const w = await daemon(["x"], "x");
    expect(said("x")).toEqual([]);
    expect(store.activeSession("x")!.id).toBe("old-x");
    expect(store.engine.get("w-x")!.engineId).toBe(before);
    await w.workers.message("x", "w-x", "Go on.");
    await until(() => ofWorker("w-x").length === 1);
    expect(ofWorker("w-x")[0]).toMatchObject({ resume: "w-x" });
  });

  it("is marked once: a second start changes nothing", async () => {
    store.setState("engine:current", "claude-code");
    talked("a");
    const w = await daemon();
    await tell(w, "a", "Hello for a");
    const session = store.activeSession("a")!.id;
    // The session that began since has run, and has no record here: it is not taken for an old one.
    await daemon();
    expect(store.activeSession("a")!.id).toBe(session);
    expect(said("a")).toHaveLength(1);
    expect(store.statesWithPrefix("engine:left:")).toEqual([]);
  });
});

describe("a fresh install", () => {
  it("marks nothing, and never says it", async () => {
    await daemon();
    const w = await daemon();
    await tell(w, "a", "Hello for a");
    await daemon();
    expect(said("a")).toEqual([]);
    expect(store.statesWithPrefix("engine:left:")).toEqual([]);
    expect(store.statesWithPrefix("worker-afresh:")).toEqual([]);
  });
});
