import { beforeEach, describe, expect, it } from "vitest";
import type { AgentRunner, TurnRequest, TurnResult, WorkerTurnRequest } from "../../src/agent/runner.js";
import { Clot } from "../../src/clot.js";
import type { EngineName } from "../../src/config.js";
import { changeEngine, chatgptClot, currentEngine, EngineSwitch, forgetChatgptClot } from "../../src/engine/switch.js";
import { DEFAULT_MODELS } from "../../src/models.js";
import { Store } from "../../src/store.js";
import { Workers } from "../../src/workers.js";
import { FakeConversation } from "../helpers/conversation.js";
import { until } from "../helpers/engine.js";

type Turn = { on: EngineName; req: TurnRequest };
let store: Store;
/** What each engine has on record, by session: everything a session was ever told. It outlives a daemon. */
let records: Record<EngineName, Map<string, string[]>>;
let turns: Turn[];
let conv: FakeConversation;
let ids = 0;
let clock: number;
/** What a turn comes to, before it is the default. */
let outcome: ((turn: Turn) => Partial<TurnResult> | Promise<Partial<TurnResult> | undefined> | undefined) | undefined;

const isRecap = (req: TurnRequest) => req.prompt.includes("Write a recap");
/** All that a turn tells its session, what goes ahead of the message too. */
const text = (req: TurnRequest) => `${(req as { context?: string }).context ?? ""}\n${req.prompt}`;
const recaps = () => turns.filter(({ req }) => isRecap(req));
const said = (clot: string, text: string) => conv.posts.filter((post) => post.clot === clot && post.text.includes(text));
const chats = (on: EngineName) => turns.filter((turn) => turn.on === on && turn.req.role === "main" && !isRecap(turn.req));

/** A session that answers with all it was told, so that a recap holds just what came before it. */
const runnerOn = (on: EngineName): AgentRunner => ({
  startTurn(req) {
    const turn = { on, req };
    turns.push(turn);
    const id = req.resume ?? req.newSessionId!;
    const done = (async (): Promise<TurnResult> => {
      const base = { sessionId: id, contextPercent: 5, ok: true, responded: true };
      if (req.resume !== undefined && !records[on].has(id)) return { ...base, ok: false, responded: false, contextPercent: 0, missing: true };
      if (req.newSessionId !== undefined && records[on].has(id)) throw new Error(`session ${id} is there already`);
      const result = await outcome?.(turn);
      if (result?.ok === false && !result.responded) return { ...base, contextPercent: 0, ...result };
      const known = records[on].get(id) ?? [];
      records[on].set(id, [...known, ...(isRecap(req) ? [] : [text(req)])]);
      req.onText?.(isRecap(req) ? `RECAP OF ${known.join(" | ")}` : "ok", "t");
      return { ...base, ...result };
    })();
    return { push: () => false, stop: () => undefined, done };
  },
});

interface World {
  clots: Map<string, Clot>;
  workers: Workers;
  move: EngineSwitch;
  engine: EngineName;
  started: EngineName[];
  timers: { ms: number; job: () => void }[];
}

/** A daemon over the store, as it starts. `fails`: why an engine cannot be started. */
async function daemon(o: { clots?: string[]; fails?: Partial<Record<EngineName, string>>; hangs?: EngineName } = {}): Promise<World> {
  const names = o.clots ?? ["a", "b", "c"];
  const test = chatgptClot(store, undefined, (name) => names.includes(name));
  const w = { clots: new Map<string, Clot>(), engine: currentEngine(store, "opencode"), started: [], timers: [] } as unknown as World;
  const runners = { "claude-code": runnerOn("claude-code"), opencode: runnerOn("opencode") };
  const onEngine = (clot: string) => clot === test || w.engine === "opencode";
  const runnerOf = (clot: string) => runners[onEngine(clot) ? "opencode" : "claude-code"];
  w.workers = new Workers({
    store,
    engine: { has: onEngine, ready: () => true, moving: (clot) => (clot === test ? undefined : w.move.holdsWorkers()) },
    models: (clot) => (clot === test ? { plan: "chatgpt", choices: DEFAULT_MODELS.chatgpt } : { plan: "claude", choices: DEFAULT_MODELS.claude }),
    runnerFor: runnerOf,
    container: {
      defaultBranch: async () => "main",
      addWorktree: async (_clot, { workerId }) => `/workspace/worktrees/${workerId}`,
      removeWorktree: async () => undefined,
      worktreeExists: async () => true,
      sessionExists: async (_clot, id) => records["claude-code"].has(id),
      removeSession: async (_clot, id) => void records["claude-code"].delete(id),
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
  w.move = new EngineSwitch({
    store,
    clots: () => new Map([...w.clots].filter(([name]) => name !== test)),
    workers: w.workers,
    engines: {
      start: async (to) => {
        w.started.push(to);
        if (o.hangs === to) await new Promise(() => undefined);
        if (o.fails?.[to]) throw new Error(o.fails[to]);
      },
      serve: async (to) => void (w.engine = to),
    },
    post: async (clot, text) => void (await conv.post(clot, text, { kind: "note" })),
    clock: () => "12:00",
    now: () => clock,
    after: (ms, job) => void w.timers.push({ ms, job }),
    onState: () => undefined,
    log: () => undefined,
    retryMs: 1,
  });
  for (const name of names) {
    const clot = new Clot({
      name, store, conv, timeZone: "UTC", rolloverPercent: 65, now: () => new Date(clock), newId: () => `s${(ids += 1)}`, schedule: () => undefined,
      runner: { startTurn: (req) => runnerOf(name).startTurn(req) },
      held: () => name !== test && w.move.holdsChats(),
      onEngine: () => onEngine(name),
      mainModel: () => DEFAULT_MODELS[name === test ? "chatgpt" : "claude"].main,
      workerLines: (of) => w.workers.lines(of),
    });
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

/** Three Clots that have each talked on Claude Code, from before there was an engine. */
async function before(names = ["a", "b", "c"]): Promise<World> {
  store.setState("engine:current", "claude-code");
  const w = await daemon({ clots: names });
  for (const name of names) await tell(w, name, `The word of ${name} is HERON-${name}.`);
  store.deleteState("engine:current");
  return w;
}

beforeEach(() => {
  store = new Store(":memory:");
  records = { "claude-code": new Map(), opencode: new Map() };
  turns = [];
  conv = new FakeConversation();
  clock = 1_800_000_000_000;
  outcome = undefined;
});

describe("which engine serves", () => {
  it("is Claude Code for a database with its sessions and no word of it, and what is configured for a fresh one", async () => {
    expect(currentEngine(store, "opencode")).toBe("opencode");
    store = new Store(":memory:");
    await before(["a"]);
    expect(currentEngine(store, "opencode")).toBe("claude-code");
    // From then on what is written down counts, not the configuration.
    expect(currentEngine(store, "opencode")).toBe("claude-code");
  });

  it("is the engine where only the Clot on ChatGPT has run", () => {
    store.createSession({ id: "s", clot: "x", seed: null });
    store.markSessionStarted("s");
    store.engine.begin("s", "x");
    expect(currentEngine(store, "opencode")).toBe("opencode");
  });

  it("keeps the Clot that the old key named on its ChatGPT plan, unless its session is Claude Code's, until it is deleted", () => {
    const there = () => true;
    store.createSession({ id: "s", clot: "x", seed: null });
    store.markSessionStarted("s");
    expect(chatgptClot(store, "x", there)).toBeUndefined();
    store.engine.begin("s", "x");
    expect(chatgptClot(store, "x", there)).toBe("x");
    expect(chatgptClot(store, undefined, there)).toBe("x");
    forgetChatgptClot(store, "another");
    expect(chatgptClot(store, undefined, there)).toBe("x");
    forgetChatgptClot(store, "x");
    expect(chatgptClot(store, undefined, there)).toBeUndefined();
  });
});

describe("the switch", () => {
  it("moves every Clot from its recap, two at a time, says so, and runs the next turn on the engine", async () => {
    await before();
    const w = await daemon();
    let now = 0;
    let most = 0;
    outcome = async () => {
      most = Math.max(most, (now += 1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      now -= 1;
      return undefined;
    };
    expect(await w.move.switchEngine("opencode")).toBe("done");
    expect([most, recaps().length]).toEqual([2, 3]);
    expect(store.getState("engine:current")).toBe("opencode");
    expect(said("a", "Moving to the new engine. Writing a recap…")).toHaveLength(1);
    const [intro] = said("a", "New session on the new engine. This is the recap of the previous one.");
    expect(intro).toMatchObject({ recap: true, kind: "note" });
    expect(intro!.text).toContain("HERON-a");
    await tell(w, "a", "Which word?");
    expect(text(chats("opencode").at(-1)!.req)).toContain("HERON-a");
    expect(text(chats("opencode").at(-1)!.req)).toContain("because the program your sessions run in was replaced");
    // No recap is left for a later move to take for its own.
    expect(store.statesWithPrefix("engine:recap")).toEqual([]);
    expect(await w.move.switchEngine("opencode")).toBe("done");
    expect(recaps()).toHaveLength(3);
  });

  it("moves none while one is at its limit, says so once in each chat, and moves all after the reset", async () => {
    await before();
    const w = await daemon();
    const resetsAt = clock / 1000 + 3600;
    let limited = true;
    outcome = ({ req }) => (limited && isRecap(req) && records["claude-code"].get(req.resume!)!.join().includes("HERON-b") ? { ok: false, responded: false, limit: { resetsAt } } : undefined);
    expect(await w.move.switchEngine("opencode")).toBe("waiting");
    expect([w.engine, w.started]).toEqual(["claude-code", []]);
    expect(w.move.holdsWorkers()).toBeUndefined();
    await w.move.switchEngine("opencode");
    for (const name of ["a", "b", "c"]) expect(said(name, "The move to the new engine waits until the usage limit resets at 12:00.")).toHaveLength(1);
    // The others work on where they are.
    await tell(w, "a", "Still there?");
    expect(chats("claude-code").at(-1)!.req.prompt).toContain("Still there?");

    limited = false;
    clock += 3_700_000;
    store.setPausedUntil("b", null);
    expect(w.timers[0]!.ms).toBeGreaterThanOrEqual(3_600_000);
    w.timers[0]!.job();
    await until(() => w.engine === "opencode");
    expect(w.clots.size).toBe(3);
    await until(() => said("c", "New session on the new engine").length === 1);
    for (const name of ["a", "b"]) expect(said(name, "New session on the new engine")[0]!.text).toContain(`HERON-${name}`);
  });

  it("sums up again what a Clot was told after its recap, without announcing it again", async () => {
    await before(["a", "b"]);
    const w = await daemon({ clots: ["a", "b"] });
    // While the second one writes its recap, the first, which has its own by then, is talked to.
    outcome = async ({ req }) => {
      if (isRecap(req) && records["claude-code"].get(req.resume!)!.join().includes("HERON-b")) {
        await until(() => store.getState("engine:recap:a") !== undefined);
        await tell(w, "a", "The second word is OSPREY.");
      }
      return undefined;
    };
    expect(await w.move.switchEngine("opencode")).toBe("done");
    expect(recaps()).toHaveLength(3);
    await tell(w, "a", "Which words?");
    expect(text(chats("opencode").at(-1)!.req)).toContain("OSPREY");
    expect(said("a", "Moving to the new engine")).toHaveLength(1);
  });

  it("starts from the last messages where a session failed three times to be summed up", async () => {
    await before(["a", "b"]);
    const w = await daemon({ clots: ["a", "b"] });
    outcome = ({ req }) => (isRecap(req) && records["claude-code"].get(req.resume!)!.join().includes("HERON-a") ? { ok: false, responded: false } : undefined);
    expect(await w.move.switchEngine("opencode")).toBe("done");
    expect(recaps()).toHaveLength(4);
    expect(said("a", "This Clot's session could not be summed up, so it starts again from its last messages.")).toHaveLength(1);
    await tell(w, "a", "Which word?");
    const prompt = text(chats("opencode").at(-1)!.req);
    expect(prompt).toContain("HERON-a");
    expect(prompt).toContain("These are the last messages of your chat");
  });

  it("leaves a message that still waits out of the last messages it starts from", async () => {
    await before(["a"]);
    const w = await daemon({ clots: ["a"] });
    store.conversation.add({ id: "waits", clot: "a", sessionId: null, kind: "user", text: "PLOVER", createdAt: clock });
    store.enqueue({ id: "waits", clot: "a", text: "PLOVER", receivedAt: clock });
    // A long row of them hides nothing that was said before it.
    for (let i = 0; i < 70; i++) {
      store.conversation.add({ id: `more-${i}`, clot: "a", sessionId: null, kind: "user", text: "PLOVER", createdAt: clock });
      store.enqueue({ id: `more-${i}`, clot: "a", text: "PLOVER", receivedAt: clock });
    }
    outcome = ({ req }) => (isRecap(req) ? { ok: false, responded: false } : undefined);
    const clot = w.clots.get("a")!;
    for (let tries = 0; tries < 3; tries++) await clot.prepareMove("opencode");
    clot.move();
    expect(store.activeSession("a")!.seed).toContain("HERON-a");
    expect(store.activeSession("a")!.seed).not.toContain("PLOVER");
  });

  it("passes over a Clot that has no session yet, and one that another replaced while it held its queue", async () => {
    await before(["a"]);
    const w = await daemon({ clots: ["a"] });
    const unmade = new Clot({ name: "late", store, conv, timeZone: "UTC", rolloverPercent: 65, now: () => new Date(clock), newId: () => "late-1", schedule: () => undefined, runner: runnerOn("claude-code") });
    expect(await unmade.prepareMove("opencode")).toBe("ready");
    unmade.move();
    expect(store.activeSession("late")).toBeUndefined();
    const replaced = w.clots.get("a")!;
    expect(await replaced.beginMove()).toEqual({ ok: true });
    const asked = replaced.prepareMove("opencode");
    replaced.retire();
    expect(await asked).toBe("ready");
  });

  it("goes back to the old engine when the switch itself cannot be written down", async () => {
    await before(["a"]);
    const w = await daemon({ clots: ["a"] });
    w.clots.get("a")!.move = () => {
      throw new Error("the database is full");
    };
    expect(await w.move.switchEngine("opencode")).toBe("failed");
    expect(w.started).toEqual(["opencode", "claude-code"]);
    expect([w.engine, store.getState("engine:current")]).toEqual(["claude-code", "claude-code"]);
  });

  it("goes on from where a stop caught it, after each step", async () => {
    await before(["a", "b"]);
    // In the middle of the recaps: the one that was written is not written again.
    let w = await daemon({ clots: ["a", "b"] });
    outcome = ({ req }) => (isRecap(req) && records["claude-code"].get(req.resume!)!.join().includes("HERON-b") ? new Promise(() => undefined) : undefined);
    void w.move.switchEngine("opencode");
    await until(() => store.getState("engine:recap:a") !== undefined);
    outcome = undefined;
    // While the new engine starts: nothing has changed yet.
    w = await daemon({ clots: ["a", "b"], hangs: "opencode" });
    const from = recaps().length;
    void w.move.switchEngine("opencode");
    await until(() => w.started.includes("opencode"));
    expect(recaps().slice(from)).toHaveLength(1);
    expect([store.getState("engine:current"), store.activeSession("a")!.started]).toEqual(["claude-code", true]);
    w = await daemon({ clots: ["a", "b"] });
    expect(w.engine).toBe("claude-code");
    expect(await w.move.switchEngine("opencode")).toBe("done");
    expect(recaps()).toHaveLength(from + 1);

    // After the transaction, before the first notes.
    conv.posts = [];
    store.setState("engine:intro:a", store.activeSession("a")!.id);
    w = await daemon({ clots: ["a", "b"] });
    expect(w.engine).toBe("opencode");
    expect(said("a", "New session on the new engine")).toHaveLength(1);
    expect(said("a", "another engine now")).toEqual([]);
    conv.posts = [];
    w = await daemon({ clots: ["a", "b"] });
    expect(conv.posts).toEqual([]);
  });

  it("leaves every Clot at work on the old engine when the new one does not get ready, and tries again at the next start", async () => {
    await before(["a", "b"]);
    let w = await daemon({ clots: ["a", "b"], fails: { opencode: "the image clots-engine:dev is missing" } });
    expect(await w.move.switchEngine("opencode")).toBe("failed");
    expect(w.move.failed()).toBe("the new one can't start. The image clots-engine:dev is missing. Restart the daemon to try again");
    // The chat does not end on the recap it was told of.
    for (const name of ["a", "b"]) expect(conv.posts.filter((post) => post.clot === name).at(-1)!.text).toBe("The new engine could not be started, so this session goes on with the old one. Nothing was lost.");
    expect(w.started).toEqual(["opencode", "claude-code"]);
    expect([w.move.holdsChats(), w.move.holdsWorkers(), store.getState("engine:current")]).toEqual([false, undefined, "claude-code"]);
    expect(store.statesWithPrefix("engine:recap")).toEqual([]);
    await tell(w, "a", "Still there?");
    expect(chats("claude-code").at(-1)!.req).toMatchObject({ resume: store.activeSession("a")!.id });
    expect(said("a", "New session")).toEqual([]);
    w = await daemon({ clots: ["a", "b"] });
    expect(await w.move.switchEngine("opencode")).toBe("done");
  });

  it("finishes a close that is under way, and starts its successor on the engine as it would have started here", async () => {
    await before(["a"]);
    const w = await daemon({ clots: ["a"] });
    const closing = tell(w, "a", "/close");
    expect(await w.move.switchEngine("opencode")).toBe("done");
    await closing;
    expect(store.activeSession("a")).toMatchObject({ seedReason: "user", started: false });
    expect(said("a", "New session on the new engine")).toEqual([]);
    await tell(w, "a", "Which word?");
    expect(text(chats("opencode").at(-1)!.req)).toContain("HERON-a");
  });

  it("goes back from recaps too, with the chats as they were and no note on another engine", async () => {
    await before(["a"]);
    const w = await daemon({ clots: ["a"] });
    await w.move.switchEngine("opencode");
    await tell(w, "a", "The third word is EGRET.");
    store.engine.begin(store.activeSession("a")!.id, "a");
    expect(await w.move.switchEngine("claude-code")).toBe("done");
    const again = await daemon({ clots: ["a"] });
    expect(again.engine).toBe("claude-code");
    await tell(again, "a", "Which words?");
    const prompt = text(chats("claude-code").at(-1)!.req);
    for (const word of ["HERON-a", "EGRET"]) expect(prompt).toContain(word);
    expect(said("a", "I run on another engine now")).toEqual([]);
    expect(said("a", "Moving back to the old engine. Writing a recap…")).toHaveLength(1);
    expect(said("a", "New session on the old engine. This is the recap of the previous one.")).toHaveLength(1);
    // The way there only.
    expect([said("a", "Moving to the new engine"), said("a", "New session on the new engine")].map((posts) => posts.length)).toEqual([1, 1]);
    expect(store.conversation.list("a", undefined, 60).filter((m) => m.kind === "user")).toHaveLength(3);
  });

  it("says of the way back that it waits, and that it did not happen", async () => {
    await before(["a"]);
    let w = await daemon({ clots: ["a"], fails: { "claude-code": "no" } });
    await w.move.switchEngine("opencode");
    await tell(w, "a", "Hello");
    const resetsAt = clock / 1000 + 3600;
    outcome = ({ req }) => (isRecap(req) ? { ok: false, responded: false, limit: { resetsAt } } : undefined);
    expect(await w.move.switchEngine("claude-code")).toBe("waiting");
    expect(said("a", "The move back to the old engine waits until the usage limit resets at 12:00.")).toHaveLength(1);
    outcome = undefined;
    clock += 3_700_000;
    store.setPausedUntil("a", null);
    w = await daemon({ clots: ["a"], fails: { "claude-code": "no" } });
    expect(await w.move.switchEngine("claude-code")).toBe("failed");
    expect(conv.posts.at(-1)!.text).toBe("The old engine could not be started, so this session goes on with the new one. Nothing was lost.");
  });

  it("gives Claude Code its sign-in back without waiting for the engine of the Clot on ChatGPT", async () => {
    const steps: string[] = [];
    const step = (name: string) => async () => void steps.push(name);
    const holders = (chatgpt: boolean) => ({
      chatgpt: () => chatgpt,
      engineHas: (claude: boolean) => void steps.push(claude ? "the engine's" : "not the engine's"),
      claudeCode: { release: step("released"), signedIn: step("signed in") },
      // It begins, and whether it ever gets up is not waited for.
      engine: { bring: step("brought"), stop: step("stopped"), start: () => void steps.push("starting") },
    });
    await changeEngine("claude-code", holders(true));
    expect(steps.splice(0)).toEqual(["not the engine's", "stopped", "starting", "signed in"]);
    await changeEngine("claude-code", holders(false));
    expect(steps.splice(0)).toEqual(["not the engine's", "stopped", "signed in"]);
    await changeEngine("opencode", holders(true));
    expect(steps).toEqual(["the engine's", "released", "brought"]);
  });

  it("leaves the Clot on ChatGPT alone: its session goes on, and it writes no recap", async () => {
    await before(["a"]);
    store.createSession({ id: "gpt", clot: "x", seed: null });
    store.markSessionStarted("gpt");
    store.engine.begin("gpt", "x");
    records.opencode.set("gpt", []);
    chatgptClot(store, "x", () => true);
    const w = await daemon({ clots: ["a", "x"] });
    expect(await w.move.switchEngine("opencode")).toBe("done");
    await w.move.switchEngine("claude-code");
    expect(store.activeSession("x")!.id).toBe("gpt");
    expect(conv.posts.filter((post) => post.clot === "x")).toEqual([]);
    await tell(w, "x", "Hello");
    expect(chats("opencode").at(-1)!.req).toMatchObject({ resume: "gpt", model: "gpt-6.3-astra" });
  });
});

describe("workers in the switch", () => {
  const brief = { title: "Fix", brief: "Fix the HEADER in a.ts.", role: "everyday" as const, urgent: false, gateOk: true };
  const mine = (on: EngineName) => turns.filter((turn): turn is Turn & { req: WorkerTurnRequest } => turn.on === on && turn.req.role === "worker");
  const idle = (id: string) => until(() => store.getWorker(id)!.status === "idle");

  it("go on both ways from their brief, last report, branch and pull request, when they are next told something", async () => {
    await before(["a"]);
    let w = await daemon({ clots: ["a"] });
    outcome = ({ req }) => void (req.role === "worker" && req.onText?.("REPORT-ONE: the header is fixed.", "r"));
    await w.workers.start("a", brief as never);
    const { id, branch } = store.workersOf("a")[0]!;
    await idle(id);
    // As if it had run on the engine once before.
    const first = store.engine.begin(id, "a");
    store.engine.addCost(id, "step-1", 2);
    store.setWorker(id, { prUrl: "https://github.com/o/r/pull/7", prNumber: 7 } as never);
    expect(await w.move.switchEngine("opencode")).toBe("done");
    // A restart in between wakes none that has nothing to do.
    w = await daemon({ clots: ["a"] });
    expect(mine("opencode")).toEqual([]);
    for (const to of ["opencode", "claude-code"] as const) {
      if (to === "claude-code") await w.move.switchEngine(to);
      const from = mine(to).length;
      // One new session of the engine's for the move, whose cost goes on; the old one stays on record, to be deleted.
      const moved = store.engine.get(id)!;
      expect(moved.engineId).not.toBe(first.engineId);
      expect(moved.cost).toBe(2);
      expect(store.engine.all().map((row) => row.engineId)).toContain(first.engineId);
      await w.workers.message("a", id, `Add a line to it, for ${to}.`);
      await until(() => mine(to).length > from);
      await idle(id);
      const { req } = mine(to).at(-1)!;
      expect(req.newSessionId).toBe(id);
      // No turn that is tried again takes another.
      expect(store.engine.get(id)!.engineId).toBe(moved.engineId);
      for (const part of [brief.brief, "REPORT-ONE", branch!, "https://github.com/o/r/pull/7", `for ${to}`, "git log"]) expect(req.prompt).toContain(part);
      // The turn after that is the same session's.
      await w.workers.message("a", id, "And another.");
      await until(() => mine(to).length > from + 1);
      await idle(id);
      expect(mine(to).at(-1)!.req).toMatchObject({ resume: id });
      expect(mine(to).at(-1)!.req.prompt).not.toContain(brief.brief);
    }
  });

  it("one that waits for an answer gets it with what it had asked", async () => {
    await before(["a"]);
    const w = await daemon({ clots: ["a"] });
    outcome = async ({ req }) => {
      if (req.role === "worker" && req.newSessionId && !req.prompt.includes("could not come along")) await req.workerTools!.askMain({ question: "Blue or GREEN?" });
      return undefined;
    };
    await w.workers.start("a", brief as never);
    const { id } = store.workersOf("a")[0]!;
    await idle(id);
    expect(await w.move.switchEngine("opencode")).toBe("done");
    await w.workers.message("a", id, "Take the green one.");
    await until(() => mine("opencode").length === 1);
    for (const part of ["Blue or GREEN?", "Take the green one.", brief.brief]) expect(mine("opencode")[0]!.req.prompt).toContain(part);
  });

  it("a new one waits for the move, and a running one ends first while the chat goes on", async () => {
    await before(["a"]);
    const w = await daemon({ clots: ["a"] });
    let end: () => void = () => undefined;
    outcome = ({ req }) => (req.role === "worker" && req.prompt.includes("LONG") ? new Promise<undefined>((resolve) => (end = () => resolve(undefined))) : undefined);
    await w.workers.start("a", { ...brief, brief: "LONG" } as never);
    await until(() => mine("claude-code").length === 1);
    const moving = w.move.switchEngine("opencode");
    await until(() => w.move.holdsWorkers() === "all");
    expect(await w.workers.start("a", { ...brief, brief: "NEW-ONE" } as never)).toContain("Queued worker");
    await tell(w, "a", "Still there?");
    expect(chats("claude-code").at(-1)!.req.prompt).toContain("Still there?");
    expect(w.started).toEqual([]);
    end();
    expect(await moving).toBe("done");
    await until(() => mine("opencode").some((turn) => turn.req.prompt.includes("NEW-ONE")));
    expect(mine("claude-code")).toHaveLength(1);
    expect(mine("opencode").find((turn) => turn.req.prompt.includes("NEW-ONE"))!.req.prompt).not.toContain("could not come along");
  });
});
