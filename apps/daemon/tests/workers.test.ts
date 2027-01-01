import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRunner, TurnHandle, TurnRequest, TurnResult, WorkerTurnRequest } from "../src/agent/runner.js";
import { DEFAULT_MODELS, type RoleChoices } from "../src/models.js";
import { Store, type InboxInsert } from "../src/store.js";
import { makeSharedTools, makeTools, type ToolDeps, type TurnContext } from "../src/tools.js";
import type { TurnActivity } from "../src/types.js";
import { pushVerdict } from "../src/agent/worker-guard.js";
import type { GateState } from "../src/gates.js";
import { PEER_MESSAGES_PER_DAY, Workers, type WorkersDeps } from "../src/workers.js";

/** A live worker turn the test ends by hand. */
interface Live {
  req: WorkerTurnRequest;
  pushes: string[];
  /** Whether any push claimed to be the user's typing: a worker's never is. */
  typed: boolean;
  acceptPushes: boolean;
  stopped: boolean;
  end(result?: Partial<TurnResult>): void;
}

class FakeRunner implements AgentRunner {
  turns: Live[] = [];
  startTurn(req: TurnRequest): TurnHandle {
    let resolve!: (r: TurnResult) => void;
    const done = new Promise<TurnResult>((r) => (resolve = r));
    const live: Live = {
      req: req as WorkerTurnRequest,
      pushes: [],
      typed: false,
      acceptPushes: true,
      stopped: false,
      end: (result = {}) => resolve({ sessionId: "", contextPercent: 5, ok: true, responded: true, ...result }),
    };
    this.turns.push(live);
    return {
      push: (text, _images, promptId, typed) => {
        if (promptId) ids_pushed.push(promptId);
        if (typed) live.typed = true;
        if (live.acceptPushes) live.pushes.push(text);
        return live.acceptPushes;
      },
      stop: () => {
        live.stopped = true;
        live.end({ ok: false });
      },
      done,
    };
  }
  /** The turns still running. */
  running(): Live[] {
    return this.turns.filter((t) => !t.stopped && !ended.has(t));
  }
}

const ended = new Set<Live>();
const ids_pushed: string[] = [];
function finishTurn(t: Live, result: Partial<TurnResult> = {}): void {
  ended.add(t);
  t.end(result);
}

interface Timer {
  at: number;
  fn: () => void;
  every?: number;
  cancelled: boolean;
}

let store: Store;
let runner: FakeRunner;
let clock: number;
let timers: Timer[];
let announced: { clot: string; turnId: string }[];
let toMain: { clot: string; id: string; text: string; workerId: string; outsider: boolean }[];
let enqueued: InboxInsert[];
let paused: { clot: string; resetsAt: number }[];
let removed: string[];
let addFails: string | undefined;
let existing: Set<string>;
let prs: Map<string, { number: number; url: string; state: string }[]>;
let ids: number;
let deps: WorkersDeps;
let workers: Workers;

/** Moves the fake clock on, firing the timers that fall due in order. */
async function advance(ms: number): Promise<void> {
  const until = clock + ms;
  for (;;) {
    const due = timers.filter((t) => !t.cancelled && t.at <= until).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    clock = due.at;
    if (due.every) due.at += due.every;
    else due.cancelled = true;
    due.fn();
    await settle();
  }
  clock = until;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function build(overrides: Partial<WorkersDeps> = {}): Workers {
  deps = {
    store,
    runnerFor: () => runner,
    container: {
      defaultBranch: async () => "main",
      addWorktree: async (_clot, o) => {
        if (addFails) throw new Error(addFails);
        const path = o.base === null ? `/workspace/workers/${o.workerId}` : `/workspace/worktrees/${o.workerId}`;
        existing.add(path);
        return path;
      },
      removeWorktree: async (_clot, path) => {
        removed.push(path);
        existing.delete(path);
      },
      worktreeExists: async (_clot, path) => existing.has(path),
      sessionExists: async () => false,
    },
    prsForBranch: async (_clot, branch) => prs.get(branch) ?? [],
    knows: (clot) => clot === "graphite" || clot === "shop" || clot === "home",
    repoOf: (clot) => (clot === "home" ? null : clot === "shop" ? "o/shop" : "o/r"),
    limit: 3,
    now: () => clock,
    newId: () => `${String(++ids).padStart(8, "0")}-0000-0000-0000-000000000000`,
    random: () => "1a2b",
    every: (ms, fn) => {
      const timer: Timer = { at: clock + ms, fn, every: ms, cancelled: false };
      timers.push(timer);
      return () => void (timer.cancelled = true);
    },
    after: (ms, fn) => {
      const timer: Timer = { at: clock + ms, fn, cancelled: false };
      timers.push(timer);
      return () => void (timer.cancelled = true);
    },
    // The rows the workers stored for the main session, as the kicked drain would take them.
    kick: (clot) => {
      for (const row of enqueued.filter((r) => r.clot === clot && !toMain.some((t) => t.id === r.id))) {
        toMain.push({ clot, id: row.id, text: row.text, workerId: row.workerId!, outsider: row.outsider === true });
      }
    },
    pause: async (clot, resetsAt) => void paused.push({ clot, resetsAt }),
    announce: async (clot, turnId) => void announced.push({ clot, turnId }),
    ...overrides,
  };
  return new Workers(deps);
}

/** Workers made again with other dependencies, started as the suite's are. */
async function rebuild(overrides: Partial<WorkersDeps>): Promise<void> {
  workers = build(overrides);
  workers.recover();
  await workers.startUp();
}

const onChatGpt = { title: "Fix X", brief: "Fix X in a.ts. Done when npm test passes.", urgent: false, gateOk: true };
const fix = { title: "Fix X", brief: "Fix X in a.ts. Done when npm test passes.", model: "sonnet" as const, effort: "medium" as const, urgent: false, gateOk: true };

beforeEach(async () => {
  store = new Store(":memory:");
  enqueued = [];
  const enqueue = store.enqueue.bind(store);
  store.enqueue = (row) => (enqueued.push(row), enqueue(row));
  for (const name of ["graphite", "shop", "home"]) {
    store.upsertClot(name);
    store.createSession({ id: `s-${name}`, clot: name, seed: null });
  }
  runner = new FakeRunner();
  ended.clear();
  clock = 1_000_000;
  timers = [];
  announced = [];
  toMain = [];
  paused = [];
  removed = [];
  addFails = undefined;
  existing = new Set();
  prs = new Map();
  ids = 0;
  workers = build();
  workers.recover();
  await workers.startUp();
  // Nothing was queued, so nothing is paced.
});

describe("Workers", () => {
  it("makes the worktree and starts a turn with the brief, on Sonnet 5.6 medium", async () => {
    const reply = await workers.start("graphite", fix);
    expect(reply).toContain("Started worker 00000001 on branch clot/fix-x-1a2b");
    expect(runner.turns).toHaveLength(1);
    expect(runner.turns[0].req).toMatchObject({ role: "worker", model: "claude-sonnet-5-6", effort: "medium", cwd: "/workspace/worktrees/00000001-0000-0000-0000-000000000000", prompt: fix.brief, guard: { branch: "clot/fix-x-1a2b", base: "main", repo: "o/r" }, env: { PORT: "4100" } });
    expect(runner.turns[0].req.systemPrompt).toContain("You are a worker for the Clot graphite");
    expect(workers.lines("graphite")).toEqual(['- 00000001 "Fix X": running, Sonnet 5.6 medium, branch clot/fix-x-1a2b, pull request none yet']);
  });

  it("runs a role on what is chosen for it when it starts, and keeps that when the choice changes", async () => {
    let choices: RoleChoices = { ...DEFAULT_MODELS.claude, light: { model: "haiku", effort: "high" } };
    await rebuild({ models: () => ({ plan: "claude", choices }) });
    const { model: _m, effort: _e, ...plain } = fix;
    await workers.start("graphite", { ...plain, role: "light" });
    expect(runner.turns[0].req).toMatchObject({ model: "claude-haiku-5-5", effort: "high" });
    choices = { ...choices, light: { model: "opus", effort: "xhigh" } };
    finishTurn(runner.turns[0]);
    await settle();
    await workers.message("graphite", "00000001", "go on");
    await settle();
    expect(runner.turns[1].req).toMatchObject({ model: "claude-haiku-5-5", effort: "high" });
    await workers.start("graphite", { ...plain, title: "Fix Y", role: "light" });
    expect(runner.turns[2].req).toMatchObject({ model: "claude-opus-5-6", effort: "xhigh" });
    // With no role it is everyday work; an effort the user asked for goes with the role's model.
    await workers.start("graphite", { ...plain, title: "Fix Z", effort: "high" });
    expect(runner.turns[3].req).toMatchObject({ model: "claude-sonnet-5-6", effort: "high" });
  });

  it("groups the workers a turn starts under the turn, and asks for its card with the first", async () => {
    await workers.start("graphite", { ...fix, turnId: "turn-1" });
    await workers.start("graphite", { ...fix, title: "Fix Y", turnId: "turn-1" });
    await workers.start("graphite", { ...fix, title: "Fix Z", turnId: "turn-2" });
    expect(store.workersOfTurn("turn-1").map((w) => w.title)).toEqual(["Fix X", "Fix Y"]);
    expect(store.workersOfTurn("turn-2").map((w) => w.title)).toEqual(["Fix Z"]);
    expect(announced.map((a) => a.turnId)).toEqual(["turn-1", "turn-1", "turn-2"]);
  });

  it("says nothing in the chat itself when a worker starts, queues, finishes or fails: the card shows it", async () => {
    await workers.start("graphite", { ...fix, turnId: "turn-1" });
    finishTurn(runner.turns[0]);
    await settle();
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("idle");
  });

  it("queues beyond the limit, and starts the next when a turn ends, urgent first", async () => {
    for (const title of ["One", "Two", "Three"]) await workers.start("graphite", { ...fix, title });
    expect(await workers.start("graphite", { ...fix, title: "Four" })).toContain("Queued");
    await workers.start("shop", { ...fix, title: "Five", urgent: true });
    expect(runner.turns).toHaveLength(3);
    expect(store.workersOf("graphite").map((w) => [w.title, w.status])).toEqual([["One", "running"], ["Two", "running"], ["Three", "running"], ["Four", "queued"]]);

    finishTurn(runner.turns[0]);
    await settle();
    expect(runner.turns).toHaveLength(4);
    expect(runner.turns[3].req.guard.repo).toBe("o/shop");
  });

  it("never runs more turns than the limit when two end together", async () => {
    for (const title of ["One", "Two", "Three", "Four", "Five", "Six"]) await workers.start("graphite", { ...fix, title });
    expect(runner.turns).toHaveLength(3);
    finishTurn(runner.turns[0]);
    finishTurn(runner.turns[1]);
    await settle();
    await settle();
    expect(runner.turns).toHaveLength(5);
    expect(runner.running()).toHaveLength(3);
    expect(runner.turns.slice(3).map((t) => t.req.prompt)).toEqual([fix.brief, fix.brief]);
  });

  it("reports only what was written after the last step, and stores the pull request it names", async () => {
    await workers.start("graphite", fix);
    const t = runner.turns[0];
    t.req.onText("Looking at a.ts.");
    t.req.onStep("Edit");
    t.req.onText("Changed\n- a.ts\nPull request\nhttps://github.com/o/r/pull/9");
    finishTurn(t, { activity: { files: [{ path: "a.ts", added: 1, removed: 0 }], commands: [] } });
    await settle();
    expect(toMain).toHaveLength(1);
    expect(toMain[0].text).toBe('[Report from worker 00000001, "Fix X". Written by your worker, not by the user.]\nChanged\n- a.ts\nPull request\nhttps://github.com/o/r/pull/9');
    expect(toMain[0].id).toBe("worker:00000001-0000-0000-0000-000000000000:1");
    expect(store.nextPending("graphite")).toMatchObject({ kind: "worker", workerId: "00000001-0000-0000-0000-000000000000" });
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")).toMatchObject({ status: "idle", prUrl: "https://github.com/o/r/pull/9", started: true });
  });

  it("sends a question instead of a report after ask_main, and a later message starts a turn with it", async () => {
    await workers.start("graphite", fix);
    const t = runner.turns[0];
    expect(await t.req.workerTools.askMain({ question: "Keep the old API?" })).toContain("End your turn now");
    finishTurn(t);
    await settle();
    expect(toMain[0].text).toBe('[Question from worker 00000001, "Fix X". Answer it with message_worker, or ask the user.]\nKeep the old API?');

    expect(await workers.message("graphite", "00000001", "Yes, keep it.")).toContain("Sent");
    await settle();
    expect(runner.turns).toHaveLength(2);
    expect(runner.turns[1].req).toMatchObject({ prompt: "[From the main session]\nYes, keep it.", resume: "00000001-0000-0000-0000-000000000000" });
  });

  it("pushes a message into a live turn, and stores it when the push is refused", async () => {
    await workers.start("graphite", fix);
    const t = runner.turns[0];
    await workers.message("graphite", "00000001", "Also b.ts.");
    expect(t.pushes).toEqual(["[From the main session]\nAlso b.ts."]);
    expect([t.req, t.typed]).toEqual([expect.not.objectContaining({ typed: true }), false]);
    t.acceptPushes = false;
    await workers.message("graphite", "00000001", "And c.ts.");
    finishTurn(t);
    await settle();
    expect(runner.turns).toHaveLength(2);
    expect(runner.turns[1].req.prompt).toBe("[From the main session]\nAnd c.ts.");
  });

  it("reports nothing to the main session for a turn that ended waiting on the user, and resumes the worker with the outcome once", async () => {
    await workers.start("graphite", fix);
    const t = runner.turns[0];
    workers.wait("00000001-0000-0000-0000-000000000000");
    finishTurn(t);
    await settle();
    expect(toMain).toEqual([]);
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")).toMatchObject({ status: "idle" });

    await workers.resume("graphite", "00000001-0000-0000-0000-000000000000", "The user allowed it.");
    await settle();
    expect(runner.turns).toHaveLength(2);
    expect(runner.turns[1].req.prompt).toBe("[From the daemon]\nThe user allowed it.");
    // The next turn ends with an ordinary report.
    finishTurn(runner.turns[1]);
    await settle();
    expect(toMain).toHaveLength(1);
  });

  it("resumes a worker whose turn has not ended yet by pushing into it, and keeps its report", async () => {
    await workers.start("graphite", fix);
    const t = runner.turns[0];
    workers.wait("00000001-0000-0000-0000-000000000000");
    await workers.resume("graphite", "00000001-0000-0000-0000-000000000000", "The user blocked it.");
    expect(t.pushes).toEqual(["[From the daemon]\nThe user blocked it."]);
    finishTurn(t);
    await settle();
    expect(toMain).toHaveLength(1);
  });

  it("queues the outcome for a turn that is ending when the push is refused, and still reports nothing for that turn", async () => {
    await workers.start("graphite", fix);
    const t = runner.turns[0];
    workers.wait("00000001-0000-0000-0000-000000000000");
    t.acceptPushes = false;
    await workers.resume("graphite", "00000001-0000-0000-0000-000000000000", "The deadline passed.");
    finishTurn(t);
    await settle();
    expect(toMain).toEqual([]);
    expect(runner.turns).toHaveLength(2);
    expect(runner.turns[1].req.prompt).toBe("[From the daemon]\nThe deadline passed.");
  });

  it("says which turn reads what it tells a worker: the running one, else the next", async () => {
    const id = "00000001-0000-0000-0000-000000000000";
    await workers.start("graphite", fix);
    expect(await workers.resume("graphite", id, "pushed in")).toBe(1);
    runner.turns[0].acceptPushes = false;
    expect(await workers.resume("graphite", id, "queued behind")).toBe(2);
    finishTurn(runner.turns[0]);
    await settle();
    expect(runner.turns[1].req.prompt).toBe("[From the daemon]\nqueued behind");
    finishTurn(runner.turns[1]);
    await settle();
    expect(await workers.resume("graphite", id, "while idle")).toBe(3);
  });

  it("does nothing for a worker that is gone", async () => {
    await workers.start("graphite", fix);
    await workers.stop("graphite", "00000001");
    expect(await workers.resume("graphite", "00000001-0000-0000-0000-000000000000", "late")).toBeUndefined();
    await settle();
    expect(runner.turns).toHaveLength(1);
  });

  it("puts a message to a queued worker in its first prompt, after the brief", async () => {
    for (const title of ["One", "Two", "Three", "Four"]) await workers.start("graphite", { ...fix, title });
    await workers.message("graphite", "00000004", "Use the new client.");
    finishTurn(runner.turns[0]);
    await settle();
    expect(runner.turns[3].req.prompt).toBe(`${fix.brief}\n\n[From the main session]\nUse the new client.`);
  });

  it("stops a live turn, removes the worktree, and sends nothing to the main session", async () => {
    await workers.start("graphite", fix);
    expect(await workers.stop("graphite", "00000001")).toContain("Stopped worker 00000001");
    expect(runner.turns[0].stopped).toBe(true);
    await settle();
    expect(removed).toEqual(["/workspace/worktrees/00000001-0000-0000-0000-000000000000"]);
    expect(toMain).toEqual([]);
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("stopped");
    expect(await workers.message("graphite", "00000001", "x")).toContain("Refused");
  });

  it("answers an id of another Clot's worker as unknown", async () => {
    await workers.start("shop", fix);
    expect(await workers.message("graphite", "00000001", "x")).toBe("No worker 00000001 here.");
    expect(await workers.stop("graphite", "00000001")).toBe("No worker 00000001 here.");
  });

  it("pauses every worker start on the usage limit, posts the notice once, and wakes the cut-off workers", async () => {
    await workers.start("graphite", fix);
    await workers.start("shop", { ...fix, title: "Fix Y" });
    const resetsAt = Math.floor(clock / 1000) + 3600;
    finishTurn(runner.turns[0], { ok: false, limit: { resetsAt } });
    finishTurn(runner.turns[1], { ok: false, limit: { resetsAt } });
    await settle();
    expect(paused).toEqual([{ clot: "graphite", resetsAt }]);
    // The main session is told each worker was cut off, after the pause, so its turn waits for the reset.
    expect(toMain.map((t) => t.text).sort()).toEqual([
      '[Worker 00000001, "Fix X", was cut off by the usage limit. It carries on by itself after the reset at 01:16. Sent by the daemon.]',
      '[Worker 00000002, "Fix Y", was cut off by the usage limit. It carries on by itself after the reset at 01:16. Sent by the daemon.]',
    ]);
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")).toMatchObject({ status: "idle", interrupted: true });

    expect(await workers.start("graphite", { ...fix, title: "Fix Z" })).toContain("Queued");
    expect(runner.turns).toHaveLength(2);

    await advance(3600 * 1000);
    expect(runner.turns).toHaveLength(5);
    const resumed = runner.turns.slice(2).find((t) => t.req.resume === "00000001-0000-0000-0000-000000000000")!;
    expect(resumed.req.prompt.startsWith("[Your previous turn was cut off")).toBe(true);
    expect(resumed.req.prompt.endsWith("(The usage limit has reset. Continue where you left off.)")).toBe(true);
  });

  it("queues instead of starting while a main session's limit holds", async () => {
    workers.onLimit(Math.floor(clock / 1000) + 600);
    expect(await workers.start("graphite", fix)).toContain("Queued");
    expect(runner.turns).toHaveLength(0);
    await advance(600 * 1000);
    expect(runner.turns).toHaveLength(1);
  });

  it("retries a turn that failed before any model response after 1, 5 and 15 minutes, then gives up", async () => {
    await workers.start("graphite", fix);
    for (const wait of [1, 5, 15]) {
      finishTurn(runner.turns.at(-1)!, { ok: false, responded: false });
      await settle();
      const count = runner.turns.length;
      await advance(wait * 60_000 - 1);
      expect(runner.turns).toHaveLength(count);
      await advance(1);
      expect(runner.turns).toHaveLength(count + 1);
    }
    expect(runner.turns.at(-1)!.req.prompt).toBe(fix.brief);
    finishTurn(runner.turns.at(-1)!, { ok: false, responded: false });
    await settle();
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("failed");
    expect(toMain[0].text).toContain("failed: its session could not be started");
  });

  it("stops a turn still live at 90 minutes and reports it as a failure, leaving the worker idle", async () => {
    await workers.start("graphite", fix);
    await advance(90 * 60_000);
    await settle();
    expect(runner.turns[0].stopped).toBe(true);
    expect(toMain[0].text).toBe('[Worker 00000001, "Fix X", failed: ran past 90 minutes.]');
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("idle");
  });

  it("reports a session that ended with an error", async () => {
    await workers.start("graphite", fix);
    finishTurn(runner.turns[0], { ok: false, responded: true });
    await settle();
    expect(toMain[0].text).toBe('[Worker 00000001, "Fix X", failed: its session ended with an error.]');
  });

  it("marks failed a worker whose worktree could not be made", async () => {
    addFails = "fatal: a branch named 'clot/fix-x-1a2b' already exists";
    expect(await workers.start("graphite", fix)).toBe("Not started: fatal: a branch named 'clot/fix-x-1a2b' already exists.");
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("failed");
  });

  it("stops the oldest finished worker to make room when the list is full of finished ones", async () => {
    for (let i = 0; i < 20; i += 1) {
      await workers.start("graphite", { ...fix, title: `Task ${i}` });
      finishTurn(runner.turns.at(-1)!);
      await settle();
    }
    expect(store.listedWorkers("graphite").every((w) => w.status === "idle")).toBe(true);
    const text = await workers.start("graphite", { ...fix, title: "One more" });
    expect(text).toContain("Started worker");
    expect(text).toContain('the finished worker "Task 0" was stopped');
    expect(store.workersOf("graphite").find((w) => w.title === "Task 0")!.status).toBe("stopped");
    expect(store.listedWorkers("graphite")).toHaveLength(20);
  });

  it("refuses an effort there is not, a bad title and a twenty-first listed worker", async () => {
    expect(await workers.start("graphite", { ...fix, effort: "max" as never })).toBe("Refused: the effort is low, medium, high, xhigh.");
    expect(await workers.start("graphite", { ...fix, title: "X" })).toContain("Refused");
    for (let i = 0; i < 20; i += 1) await workers.start("graphite", { ...fix, title: `Task ${i}` });
    expect(await workers.start("graphite", { ...fix, title: "One more" })).toBe("Refused: graphite already has 20 workers listed, all busy or waiting. Stop one first.");
  });

  it("closes a worker when its pull request closes, once, and ignores a fork's", async () => {
    await workers.start("graphite", fix);
    finishTurn(runner.turns[0]);
    await settle();
    const pr = { repo: "O/R", branch: "clot/fix-x-1a2b", number: 9, url: "https://github.com/o/r/pull/9" };
    await workers.onPullRequest({ ...pr, headRepo: "o/r", action: "opened" });
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")).toMatchObject({ prNumber: 9, prUrl: pr.url });

    await workers.onPullRequest({ ...pr, headRepo: "fork/r", action: "closed" });
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("idle");
    // New commits never close it.
    await workers.onPullRequest({ ...pr, headRepo: "o/r", action: "synchronize" });
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("idle");

    await workers.onPullRequest({ ...pr, headRepo: "o/r", action: "closed" });
    await workers.onPullRequest({ ...pr, headRepo: "o/r", action: "closed" });
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("closed");
    expect(removed).toHaveLength(1);
    expect(store.notes("graphite").map((n) => n.text)).toEqual(['Worker 00000001 "Fix X": its pull request was merged or closed, and its worktree removed.']);
    // The main session is woken once, with the pull request's link.
    expect(toMain.filter((t) => t.id.endsWith(":closed")).map((t) => t.text)).toEqual(['[Worker 00000001, "Fix X": its pull request https://github.com/o/r/pull/9 was merged or closed, so the worker is closed and its worktree removed. Sent by the daemon.]']);
    expect(workers.lines("graphite")).toEqual([]);
  });

  it("stops a live turn when its pull request closes, and the turn's end leaves it closed", async () => {
    await workers.start("graphite", fix);
    await workers.onPullRequest({ repo: "o/r", branch: "clot/fix-x-1a2b", headRepo: "o/r", number: 9, url: "u", action: "closed" });
    expect(runner.turns[0].stopped).toBe(true);
    await settle();
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("closed");
    expect(toMain.map((t) => t.id)).toEqual(["worker:00000001-0000-0000-0000-000000000000:closed"]);
  });

  it("gives a worker of a Clot with no repository a plain directory and its own prompt", async () => {
    await workers.start("home", { ...fix, title: "Add editorconfig" });
    expect(runner.turns[0].req).toMatchObject({ cwd: "/workspace/workers/00000001-0000-0000-0000-000000000000", guard: { branch: "clot/add-editorconfig-1a2b", base: null, repo: null } });
    expect(runner.turns[0].req.systemPrompt).toContain("The current directory is empty.");
  });
});

describe("Workers after a restart", () => {
  it("queues a running worker as cut off, marks failed one whose worktree is gone, and spaces the starts", async () => {
    await workers.start("graphite", fix);
    await workers.start("graphite", { ...fix, title: "Fix Y" });
    await workers.start("graphite", { ...fix, title: "Fix Z" });
    existing.delete("/workspace/worktrees/00000002-0000-0000-0000-000000000000");

    // The daemon stops: a fresh Workers on the same database.
    runner = new FakeRunner();
    timers = [];
    announced = [];
    const again = build();
    again.recover();
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")).toMatchObject({ status: "queued", interrupted: true });
    await again.startUp();
    await settle();
    expect(store.getWorker("00000002-0000-0000-0000-000000000000")).toMatchObject({ status: "failed", failure: "its worktree is gone" });
    expect(runner.turns).toHaveLength(1);
    expect(runner.turns[0].req.prompt.startsWith("[Your previous turn was cut off")).toBe(true);
    expect(announced).toEqual([]);
    await advance(30_000);
    await settle();
    expect(runner.turns).toHaveLength(2);
  });

  it("does not take a worker a Clot's backlog turn started before startUp for a cut-off one", async () => {
    store = new Store(":memory:");
    store.upsertClot("graphite");
    store.createSession({ id: "s", clot: "graphite", seed: null });
    runner = new FakeRunner();
    const fresh = build();
    fresh.recover();
    expect(await fresh.start("graphite", fix)).toContain("Queued");
    await fresh.startUp();
    await settle();
    expect(runner.turns).toHaveLength(1);
    expect(runner.turns[0].req.prompt).toBe(fix.brief);
  });

  it("closes a listed worker whose pull request GitHub says was merged", async () => {
    await workers.start("graphite", fix);
    finishTurn(runner.turns[0]);
    await settle();
    prs.set("clot/fix-x-1a2b", [{ number: 9, url: "u", state: "MERGED" }]);
    await workers.message("graphite", "00000001", "One more thing.");
    await settle();
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("closed");
    expect(runner.turns).toHaveLength(1);
  });

  /** Stops this daemon's Workers and starts a fresh one on the same database, as a restart does. */
  async function restart(): Promise<Workers> {
    runner = new FakeRunner();
    timers = [];
    const again = build();
    again.recover();
    await again.startUp();
    await settle();
    return again;
  }

  it("keeps a worker the usage limit cut off waiting for the reset across a restart, then resumes it", async () => {
    await workers.start("graphite", fix);
    const resetsAt = Math.floor(clock / 1000) + 3600;
    finishTurn(runner.turns[0], { ok: false, limit: { resetsAt } });
    await settle();

    await restart();
    expect(runner.turns).toHaveLength(0);
    await advance(3600 * 1000);
    await settle();
    expect(runner.turns).toHaveLength(1);
    expect(runner.turns[0].req.prompt.startsWith("[Your previous turn was cut off")).toBe(true);
  });

  it("retries after a restart a worker that was waiting to retry a turn that failed to start", async () => {
    await workers.start("graphite", fix);
    finishTurn(runner.turns[0], { ok: false, responded: false });
    await settle();
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")).toMatchObject({ status: "idle", retries: 1, interrupted: false });

    await restart();
    expect(runner.turns).toHaveLength(1);
    expect(runner.turns[0].req.prompt).toBe(fix.brief);
  });
});

describe("Workers cancelled while a turn is being prepared", () => {
  /** A promise the test resolves by hand. */
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("does not start a stopped worker's turn when its session check resolves", async () => {
    await workers.start("graphite", fix);
    finishTurn(runner.turns[0]);
    await settle();
    const probe = deferred<boolean>();
    workers = build({ container: { ...deps.container, sessionExists: () => probe.promise } });
    workers.recover();
    await workers.startUp();
    store.setWorker("00000001-0000-0000-0000-000000000000", { started: false });
    await workers.message("graphite", "00000001", "Carry on.");
    await settle();
    expect(await workers.stop("graphite", "00000001")).toContain("Stopped");
    probe.resolve(false);
    await settle();
    expect(runner.turns).toHaveLength(1);
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("stopped");
  });

  it("removes a worktree made after the worker was stopped, and posts no Started line", async () => {
    const made = deferred<void>();
    workers = build({
      container: {
        ...deps.container,
        addWorktree: async (_clot, o) => {
          await made.promise;
          existing.add(`/workspace/worktrees/${o.workerId}`);
          return `/workspace/worktrees/${o.workerId}`;
        },
      },
    });
    workers.recover();
    await workers.startUp();
    const starting = workers.start("graphite", fix);
    await settle();
    await workers.stop("graphite", "00000001");
    made.resolve();
    await starting;
    await settle();
    expect(runner.turns).toHaveLength(0);
    expect(existing.has("/workspace/worktrees/00000001-0000-0000-0000-000000000000")).toBe(false);
  });

  it("does not start a turn for a worker whose pull request closed while it was being prepared", async () => {
    await workers.start("graphite", fix);
    finishTurn(runner.turns[0]);
    await settle();
    const probe = deferred<boolean>();
    workers = build({ container: { ...deps.container, sessionExists: () => probe.promise } });
    workers.recover();
    await workers.startUp();
    store.setWorker("00000001-0000-0000-0000-000000000000", { started: false });
    await workers.message("graphite", "00000001", "Carry on.");
    await settle();
    await workers.onPullRequest({ repo: "o/r", branch: "clot/fix-x-1a2b", headRepo: "o/r", number: 9, url: "u", action: "closed" });
    probe.resolve(false);
    await settle();
    expect(runner.turns).toHaveLength(1);
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("closed");
  });
});

describe("Workers checking GitHub", () => {
  it("ignores a newer closed pull request from a fork while the worker's own is open", async () => {
    await workers.start("graphite", fix);
    finishTurn(runner.turns[0]);
    await settle();
    prs.set("clot/fix-x-1a2b", [
      { number: 9, url: "https://github.com/o/r/pull/9", state: "OPEN", isCrossRepository: false },
      { number: 12, url: "https://github.com/o/r/pull/12", state: "CLOSED", isCrossRepository: true },
    ] as never);
    await advance(60 * 60_000);
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")).toMatchObject({ status: "idle", prNumber: 9 });
    expect(removed).toEqual([]);
  });

  it("finds a home worker's merged pull request from its report's link when the opened webhook was missed", async () => {
    await workers.start("home", { ...fix, title: "Add editorconfig" });
    runner.turns[0].req.onText("Pull request\nhttps://github.com/Someone/Tools/pull/4");
    finishTurn(runner.turns[0]);
    await settle();
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")).toMatchObject({ prRepo: "someone/tools", prNumber: 4 });

    const asked: string[] = [];
    prs.set("clot/add-editorconfig-1a2b", [{ number: 4, url: "https://github.com/Someone/Tools/pull/4", state: "MERGED", isCrossRepository: false }] as never);
    deps.prsForBranch = async (_clot, branch, repo) => (asked.push(repo), prs.get(branch) ?? []);
    await advance(60 * 60_000);
    expect(asked).toEqual(["someone/tools"]);
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.status).toBe("closed");
  });
});

describe("the main session's worker tools", () => {
  const toolDeps = (): ToolDeps => ({
    rulebook: { file: () => ({ prefilters: [], triage: [], standing: [], routing: [], watches: [], webhooks: [] }) as never, standingFor: () => [] },
    writer: { apply: () => ({ ok: true }) as never, wasUndone: () => false },
    asks: { rule: async () => "" },
    store,
    senders: {},
    say: async () => undefined,
    handOver: async () => "",
    workers,
  });

  it("runs a worker on a model or an effort only when the user's message names it", async () => {
    const ask = (userText: string) => makeTools(toolDeps(), { clot: "graphite", kind: "chat", outsider: false, userText, typedText: userText }).startSession({ title: "Fix W", brief: "b", model: "opus", effort: "xhigh" });
    expect(await ask("fix it")).toContain("Left out: opus and xhigh, which the user's message does not plainly ask for.");
    expect(store.workersOf("graphite").at(-1)).toMatchObject({ model: "sonnet", effort: "medium" });
    // Words a widget sent are the Clot's own.
    await makeTools(toolDeps(), { clot: "graphite", kind: "chat", outsider: false, userText: "Chosen: Opus" }).startSession({ title: "Fix V", brief: "b", model: "opus" });
    expect(store.workersOf("graphite").at(-1)).toMatchObject({ model: "sonnet", effort: "medium" });
    expect(await ask("fix it with Opus")).toContain("Left out: xhigh");
    expect(store.workersOf("graphite").at(-1)).toMatchObject({ model: "opus", effort: "medium" });
  });

  it("starts a worker as urgent from an urgent event's turn only", async () => {
    store.insertEvent({ id: "e1", source: "github", account: "github", kind: "issue_opened", place: "o/r", actor: "a", title: "t", body: "", url: "", ref: "1", subject: "issue:1", automated: false, outsider: false, receivedAt: 0 });
    store.recordTriage("e1", "x", true, true);
    const spy = vi.spyOn(workers, "start");
    await makeTools(toolDeps(), { clot: "graphite", kind: "event", event: store.getEvent("e1")!, outsider: false }).startSession({ title: "Fix X", brief: "b", model: "opus", effort: "xhigh" });
    // A model is the user's to ask for: here the worker runs on what its role is set to.
    expect(store.workersOf("graphite").at(-1)).toMatchObject({ model: "sonnet", effort: "medium" });
    await makeTools(toolDeps(), { clot: "graphite", kind: "chat", outsider: false }).startSession({ title: "Fix Y", brief: "b", model: "sonnet", effort: "medium" });
    expect(spy.mock.calls.map((c) => c[1].urgent)).toEqual([true, false]);
  });

  it("marks a worker an outsider's turn started, and its report's turn puts a rule edit to the user", async () => {
    const opened: string[] = [];
    const deps: ToolDeps = { ...toolDeps(), asks: { rule: async (_clot, _scope, edit) => (opened.push(edit.op), "FILED") } };
    await makeTools(deps, { clot: "graphite", kind: "event", outsider: true }).startSession({ title: "Fix X", brief: "b", model: "sonnet", effort: "medium" });
    const id = "00000001-0000-0000-0000-000000000000";
    expect(store.getWorker(id)!.outsider).toBe(true);
    const t = runner.turns.at(-1)!;
    t.req.onText("Changed\n- a.ts");
    finishTurn(t);
    await settle();
    expect(toMain).toHaveLength(1);
    expect(toMain[0].outsider).toBe(true);
    const reply = await makeTools(deps, { clot: "graphite", kind: "worker", outsider: toMain[0].outsider }).prefilter({ action: "add", file: "own", rule: { actor: "x" } });
    expect(reply).toContain("outsider");
    expect(opened).toEqual(["add_prefilter"]);
  });

  it("ties a worker a hand-over's turn started to that hand-over, so its report row carries it", async () => {
    await makeTools(toolDeps(), { clot: "graphite", kind: "worker", outsider: false, handoff: "h1", fromHandover: true }).startSession({ title: "Fix X", brief: "b", model: "sonnet", effort: "medium" });
    const id = "00000001-0000-0000-0000-000000000000";
    expect(store.getWorker(id)!.handoffId).toBe("h1");
    const t = runner.turns.at(-1)!;
    t.req.onText("Changed\n- a.ts");
    finishTurn(t);
    await settle();
    expect(store.nextPending("graphite")).toMatchObject({ kind: "worker", workerId: id, handoffId: "h1" });
  });

  it("marks a worker an outsider's turn messages, for good", async () => {
    await makeTools(toolDeps(), { clot: "graphite", kind: "chat", outsider: false }).startSession({ title: "Fix X", brief: "b", model: "sonnet", effort: "medium" });
    const id = "00000001-0000-0000-0000-000000000000";
    expect(store.getWorker(id)!.outsider).toBe(false);
    await makeTools(toolDeps(), { clot: "graphite", kind: "event", outsider: true }).messageWorker({ id: id.slice(0, 8), text: "also this" });
    expect(store.getWorker(id)!.outsider).toBe(true);
  });

  it("gives a worker the kind and events of the turn that started it, and its tools hold it to that turn", async () => {
    const contexts: TurnContext[] = [];
    await rebuild({ tools: (ctx) => (contexts.push(ctx), makeSharedTools(toolDeps(), ctx)) });
    store.insertEvent({ id: "e1", source: "github", account: "github", kind: "issue_opened", place: "o/r", actor: "a", title: "t", body: "", url: "", ref: "1", subject: "issue:1", automated: false, outsider: false, receivedAt: 0 });
    await makeTools(toolDeps(), { clot: "graphite", kind: "event", event: store.getEvent("e1")!, outsider: false }).startSession({ title: "Fix X", brief: "b", model: "sonnet", effort: "medium" });
    await makeTools(toolDeps(), { clot: "graphite", kind: "chat", outsider: false }).startSession({ title: "Fix Y", brief: "b", model: "sonnet", effort: "medium" });
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.origin).toEqual({ kind: "event", events: ["e1"] });
    expect(store.getWorker("00000002-0000-0000-0000-000000000000")!.origin).toEqual({ kind: "chat", events: [] });
    expect(contexts.map((c) => [c.kind, c.event?.id, c.worker?.id.slice(0, 8)])).toEqual([["event", "e1", "00000001"], ["chat", undefined, "00000002"]]);
    // The worker an event turn started may send under that event's standing rules; one a chat turn started may not.
    const [eventWorker, chatWorker] = runner.turns.map((t) => t.req.workerTools);
    expect(await eventWorker!.send!({ rule: "ack" })).toContain('no standing rule named "ack"');
    expect(await chatWorker!.send!({ rule: "ack" })).toContain("only while working on the event");
  });

  it("brings the shared memory folder up to date before a worker's turn, and looks at it after, as an outsider's for an outsider's worker", async () => {
    const steps: string[] = [];
    await rebuild({ memory: { beforeTurn: async (clot) => void steps.push(`before ${clot}`), afterTurn: async (clot, turn) => void steps.push(`after ${clot} ${turn.outsider}`) } });
    await workers.start("graphite", { ...fix, outsider: true });
    expect(steps).toEqual(["before graphite"]);
    expect(workers.outsiderRunning("graphite")).toBe(true);
    expect(workers.outsiderRunning("shop")).toBe(false);
    finishTurn(runner.turns.at(-1)!);
    await settle();
    expect(steps).toEqual(["before graphite", "after graphite true"]);
    expect(workers.outsiderRunning("graphite")).toBe(false);
  });

  it("lets a worker list its Clot's workers and message another, never itself, a worker of another Clot or past the day's limit", async () => {
    await workers.start("graphite", fix);
    await workers.start("graphite", { ...fix, title: "Fix Y", outsider: true });
    await workers.start("shop", { ...fix, title: "Fix Z" });
    const [x, y] = runner.turns.map((t) => t.req.workerTools);
    const list = await x!.listWorkers!();
    expect(list).toContain('00000001 "Fix X" (you)');
    expect(list).toContain('00000002 "Fix Y": running');
    expect(list).not.toContain("Fix Z");
    expect(await x!.messageWorker!({ id: "00000001", text: "hi" })).toBe("Refused: that is you.");
    expect(await x!.messageWorker!({ id: "00000003", text: "hi" })).toContain("No worker 00000003 here.");
    // Into the running turn, with its sender's line; an outsider's worker marks the one it messages.
    expect(await x!.messageWorker!({ id: "00000002", text: "I take a.ts" })).toContain("into its running turn");
    expect(runner.turns[1]!.pushes.at(-1)).toBe('[From worker 00000001 "Fix X"]\nI take a.ts');
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.outsider).toBe(false);
    expect(await y!.messageWorker!({ id: "00000001", text: "ok" })).toContain("Delivered");
    expect(store.getWorker("00000001-0000-0000-0000-000000000000")!.outsider).toBe(true);
    for (let i = 1; i < PEER_MESSAGES_PER_DAY; i += 1) await x!.messageWorker!({ id: "00000002", text: `n${i}` });
    expect(await x!.messageWorker!({ id: "00000002", text: "one more" })).toContain("which is the limit");
  });

  it("keeps a worker's message for an idle worker's next turn, sender first", async () => {
    await workers.start("graphite", fix);
    await workers.start("graphite", { ...fix, title: "Fix Y" });
    finishTurn(runner.turns[1]!);
    await settle();
    expect(await runner.turns[0]!.req.workerTools.messageWorker!({ id: "00000002", text: "rebase on mine" })).toContain("next turn");
    await settle();
    expect(runner.turns.at(-1)!.req.prompt).toContain('[From worker 00000001 "Fix X"]\nrebase on mine');
    expect(runner.turns.at(-1)!.req.prompt).not.toContain("[From the main session]");
  });

  it("gives a worker's turn a gate for its calls, marked with the worker, its outsider mark and the turn's number", async () => {
    const asked: unknown[] = [];
    await rebuild({ calls: (clot, w) => (asked.push({ clot, ...w }), { take: () => false, askRule: async () => "" }) });
    await workers.start("graphite", fix);
    expect(asked).toEqual([{ clot: "graphite", id: "00000001-0000-0000-0000-000000000000", title: "Fix X", outsider: false, turn: 1, worktree: "/workspace/worktrees/00000001-0000-0000-0000-000000000000" }]);
    expect(runner.turns.at(-1)!.req.calls).toBeDefined();
  });

  it("lets calendar_write run in a worker's turn", async () => {
    const tools = makeTools({ ...toolDeps(), calendar: { accounts: [{ toolkit: "googlecalendar", account: "me", shared: true, audience: "private", triggers: [], selfIsUser: false, leadMinutes: [], pollMinutes: 5 }], timeZone: "UTC", now: () => 0, list: async () => [], call: async () => ({ ok: true, event: { uid: "u1", title: "x", start: "2026-10-16T00:00:00.000Z", end: "2026-10-17T00:00:00.000Z", allDay: true, location: "", description: "", guests: 0, repeats: false } }) as never } }, { clot: "graphite", kind: "worker", outsider: false });
    expect(await tools.calendarWrite!({ action: "create", title: "x", start: "2026-10-16", end: "2026-10-17", allDay: true })).toContain("Added");
  });
});

describe("workers under a gate", () => {
  const SCARCE = { holds: "scarce" as const, until: 1_000_000 + 3_600_000 };
  let gate: { holds: null | "scarce" | "leadIn"; until?: number; percent?: number };
  const FREE = { holds: null } as const;
  let titles = 0;
  const start = (kind: "chat" | "event" | "worker", o: { urgent?: boolean } = {}) => {
    if (o.urgent) {
      store.insertEvent({ id: "u1", source: "github", account: "github", kind: "issue_opened", place: "o/r", actor: "a", title: "t", body: "", url: "", ref: "1", subject: "issue:1", automated: false, outsider: false, receivedAt: 0 });
      store.recordTriage("u1", "x", true, true);
    }
    return makeTools(
      { rulebook: { file: () => ({}) as never, standingFor: () => [] }, writer: { apply: () => ({ ok: true }) as never, wasUndone: () => false }, asks: { rule: async () => "" }, store, senders: {}, say: async () => undefined, handOver: async () => "", workers },
      { clot: "graphite", kind, ...(o.urgent ? { event: store.getEvent("u1")! } : {}), outsider: false },
    ).startSession({ title: `Fix ${String.fromCharCode(65 + titles++)}`, brief: "b", model: "sonnet", effort: "medium" });
  };

  beforeEach(async () => {
    titles = 0;
    gate = SCARCE;
    workers = build({ gate: () => gate, timeZone: "UTC" });
    workers.recover();
    await workers.startUp();
  });

  it("starts a worker asked for in a chat turn, and one from an urgent event's turn", async () => {
    expect(await start("chat")).toContain("Started worker");
    expect(await start("event", { urgent: true })).toContain("Started worker");
    expect(runner.turns).toHaveLength(2);
  });

  it("queues a worker asked for in any other turn, with the tight-usage message, and starts it when the gate lifts", async () => {
    const reply = await start("worker");
    expect(reply).toContain("Queued worker");
    expect(reply).toMatch(/usage is tight \(scarce mode until \d\d:\d\d\)/);
    expect(store.workersOf("graphite").every((w) => w.status === "queued")).toBe(true);
    expect(runner.turns).toHaveLength(0);
    expect(store.queuedWorkers()[0].gateOk).toBe(false);
    gate = FREE;
    workers.wake();
    await settle();
    expect(runner.turns).toHaveLength(1);
  });

  it("does not let a held worker block a later worker that may start", async () => {
    await start("worker");
    await start("chat");
    expect(runner.turns).toHaveLength(1);
    expect(store.queuedWorkers()).toHaveLength(1);
  });

  it("lets a follow-up to a worker that already has a place run", async () => {
    await start("chat");
    const id = "00000001-0000-0000-0000-000000000000";
    finishTurn(runner.turns[0]);
    await settle();
    expect(store.getWorker(id)!.status).toBe("idle");
    gate = SCARCE;
    await workers.message("graphite", id.slice(0, 8), "more please");
    await settle();
    expect(runner.turns).toHaveLength(2);
  });

  it("keeps whether a worker may start across a restart, and a held worker does not hold up one that may start", async () => {
    await start("worker");
    const id = store.queuedWorkers()[0].id;
    expect(store.getWorker(id)!.gateOk).toBe(false);
    const restarted = build({ gate: () => gate, timeZone: "UTC" });
    restarted.recover();
    await restarted.startUp();
    expect(runner.turns).toHaveLength(0);
    expect(store.getWorker(id)!.status).toBe("queued");
    // Pacing has cleared: nothing that may start is queued, so a worker started now begins at once.
    expect(await restarted.start("graphite", { ...fix, title: "Fix later", gateOk: true })).toContain("Started worker");
  });
});

describe("worker spend", () => {
  it("books each worker turn's running total under the worker's session", async () => {
    const booked: unknown[] = [];
    workers = build({ book: async (a) => void booked.push(a) });
    workers.recover();
    await workers.startUp();
    await workers.start("graphite", fix);
    const id = "00000001-0000-0000-0000-000000000000";
    const t = runner.turns.at(-1)!;
    t.req.onText("Changed\n- a.ts");
    finishTurn(t, { totalCostUsd: 0.42 });
    await settle();
    expect(booked).toEqual([{ clot: "graphite", who: `worker:${id}`, sessionId: id, total: 0.42 }]);
  });
});

describe("a worker's report with a widget", () => {
  it("reaches the main session with the widget as source, and a line saying widgets are for the user", async () => {
    await workers.start("graphite", fix);
    const t = runner.turns[0];
    t.req.onText("Changed\n- a.ts\n```claritee\nText { hi }\n```\nUnsure\nnothing");
    finishTurn(t);
    await settle();
    const text = toMain[0].text;
    expect(text).toContain("```claritee-source\nText { hi }\n```");
    expect(text).not.toMatch(/```claritee\n/);
    expect(text).toContain("widgets are for the user");
  });
});

describe("a commit the daemon adds to a worker's branch", () => {
  const ID = "00000001-0000-0000-0000-000000000000";
  const BRANCH = "clot/fix-x-1a2b";
  const SHA = "c".repeat(40);

  it("waits for the turn on that branch, and keeps the next one back until it is made", async () => {
    let yielded: string[] = [];
    await rebuild({ yielded: (slug) => void yielded.push(slug) });
    await workers.start("graphite", fix);
    expect(workers.holdBranch("o/r", BRANCH)).toBeUndefined();
    expect(workers.holdBranch("o/shop", BRANCH)).toBeDefined();
    finishTurn(runner.turns.at(-1)!);
    await settle();
    expect(yielded).toEqual(["o/r"]);
    const release = workers.holdBranch("o/r", BRANCH)!;
    const turns = runner.turns.length;
    await workers.message("graphite", ID, "Go on.");
    await settle();
    expect(runner.turns).toHaveLength(turns);
    yielded = [];
    release();
    release();
    await settle();
    expect(runner.turns).toHaveLength(turns + 1);
  });

  it("is told to the next turn, and no push goes out before the checkout has it", async () => {
    let has = false;
    await rebuild({ advance: (slug, branch) => (slug === "o/r" && branch === BRANCH ? SHA : undefined) });
    deps.container.holdsCommit = async () => has;
    await workers.start("graphite", fix);
    const { req } = runner.turns.at(-1)!;
    expect(req.prompt).toContain(`git rebase origin/${BRANCH}`);
    for (const line of [`git push -u origin ${BRANCH}`, `git push --force-with-lease origin ${BRANCH}`, `npm test && git push origin HEAD:${BRANCH}`]) {
      const verdict = await pushVerdict(line, req.guard);
      expect(verdict.ok ? "" : verdict.reason).toContain("would leave out a commit of your branch");
    }
    expect(await pushVerdict("git status", req.guard)).toEqual({ ok: true });
    has = true;
    expect(await pushVerdict(`git push -u origin ${BRANCH}`, req.guard)).toEqual({ ok: true });
    deps.container.holdsCommit = async () => {
      throw new Error("the container is down");
    };
    expect((await pushVerdict(`git push -u origin ${BRANCH}`, req.guard)).ok).toBe(false);
  });
});

const FIRST = "00000001-0000-0000-0000-000000000000";
const ONCE = "[This worker's context was compacted once since its last report. It went on from a summary, so check details from before that against the branch or the pull request.]";

describe("a worker whose context was compacted", () => {
  it("says so once, with how often, under the heading of its next report", async () => {
    await workers.start("graphite", fix);
    runner.turns[0].req.onText("DONE");
    finishTurn(runner.turns[0], { compactions: 2 });
    await settle();
    const lines = toMain[0].text.split("\n");
    expect(lines[0]).toContain("[Report from worker 00000001");
    expect(lines[1]).toBe(ONCE.replace("once", "2 times"));
    expect(lines.slice(2).join("\n")).toBe("DONE");
    await workers.message("graphite", "00000001", "more");
    await settle();
    runner.turns[1].req.onText("AGAIN");
    finishTurn(runner.turns[1]);
    await settle();
    expect(toMain[1].text).not.toContain("compacted");
  });

  it("says so with a question, a failure, a limit and a closed pull request", async () => {
    for (const title of ["One", "Two", "Three"]) await workers.start("graphite", { ...fix, title });
    await runner.turns[0].req.workerTools.askMain({ question: "Which?" });
    finishTurn(runner.turns[0], { compactions: 1 });
    finishTurn(runner.turns[1], { ok: false, responded: true, compactions: 1 });
    finishTurn(runner.turns[2], { ok: false, responded: true, compactions: 1, limit: { resetsAt: 9_999 } });
    await settle();
    expect(toMain).toHaveLength(3);
    for (const { text } of toMain) expect(text.split("\n")[1]).toBe(ONCE);
  });

  it("keeps the count when the daemon stops before the report", async () => {
    await workers.start("graphite", fix);
    // Compacted in a turn an outage cut off: nothing was reported yet.
    finishTurn(runner.turns[0], { ok: false, responded: true, interrupted: true, compactions: 1 });
    await settle();
    expect(toMain).toHaveLength(0);
    await rebuild({});
    await advance(60_000);
    runner.turns.at(-1)!.req.onText("DONE");
    finishTurn(runner.turns.at(-1)!);
    await settle();
    expect(toMain.at(-1)!.text.split("\n")[1]).toBe(ONCE);
    expect(store.getWorker(FIRST)!.compactions).toBe(0);
  });
});

describe("workers on the engine", () => {
  let ready: boolean;
  const engine = () => ({ has: (clot: string) => clot === "graphite", ready: () => ready });
  const models = (clot: string) => (clot === "graphite" ? { plan: "chatgpt" as const, choices: DEFAULT_MODELS.chatgpt } : { plan: "claude" as const, choices: DEFAULT_MODELS.claude });
  beforeEach(async () => {
    ready = true;
    await rebuild({ models, engine: engine(), gate: () => ({ holds: "scarce", until: 0 }) as never });
  });

  it("are shown with what really runs, and no gate of Claude's holds them", async () => {
    await workers.start("graphite", { ...onChatGpt, role: "hard", gateOk: false });
    expect(runner.turns).toHaveLength(1);
    expect(runner.turns[0].req).toMatchObject({ model: "gpt-6.3-astra", effort: "high" });
    expect(workers.lines("graphite")[0]).toContain("running, Astra high, branch");
  });

  it("go on with their kind of work on another plan, whatever model did it before", async () => {
    let plan: "claude" | "chatgpt" = "claude";
    await rebuild({ models: () => (plan === "claude" ? { plan, choices: { ...DEFAULT_MODELS.claude, light: { model: "sonnet", effort: "low" } } } : { plan, choices: DEFAULT_MODELS.chatgpt }) });
    await workers.start("graphite", { ...onChatGpt, role: "light" });
    finishTurn(runner.turns[0]);
    await settle();
    plan = "chatgpt";
    await workers.message("graphite", "00000001", "go on");
    await settle();
    expect(runner.turns[1].req).toMatchObject({ model: "gpt-6.2-sol", effort: "medium" });
  });

  it("refuse a model of the other plan, and one moved to another plan goes on with the same kind of work", async () => {
    expect(await workers.start("graphite", fix)).toBe("Refused: this Clot runs on a ChatGPT plan, whose models are astra, sol, terra; leave the model out and give a role.");
    store.createWorker({ id: FIRST, clot: "graphite", title: "Old", brief: "b", model: "opus", effort: "medium", branch: "b", base: "main", worktree: "/w", urgent: false, gateOk: true });
    store.queueWorker(FIRST);
    workers.engineBack();
    await settle();
    expect(runner.turns[0].req).toMatchObject({ model: "gpt-6.3-astra", effort: "high" });
    expect(store.getWorker(FIRST)).toMatchObject({ model: "astra", effort: "high" });
  });

  it("read again what was pushed into a turn that never got it", async () => {
    await workers.start("graphite", onChatGpt);
    await workers.message("graphite", "00000001", "Also b.ts.");
    await workers.message("graphite", "00000001", "And c.ts.");
    finishTurn(runner.turns[0], { undelivered: [ids_pushed.at(-1)!] });
    await settle();
    expect(runner.turns[1].req.prompt).toContain("And c.ts.");
    expect(runner.turns[1].req.prompt).not.toContain("b.ts");
  });

  it("go on when Claude's limit holds the others, and keep their plan's limit across a restart", async () => {
    workers.onLimit(clock / 1000 + 3600);
    await workers.start("graphite", onChatGpt);
    await workers.start("shop", { ...fix, gateOk: true });
    expect(runner.turns).toHaveLength(1);
    const until = clock / 1000 + 600;
    finishTurn(runner.turns[0], { ok: false, responded: true, limit: { resetsAt: until } });
    await settle();
    store.upsertClot("graphite");
    store.setPausedUntil("graphite", until);
    await rebuild({ models, engine: engine() });
    await advance(60_000);
    expect(runner.turns).toHaveLength(1);
  });

  it("keep their plan's limit across a restart even when none was cut off by it", async () => {
    ready = false;
    await workers.start("graphite", onChatGpt);
    store.upsertClot("graphite");
    store.setPausedUntil("graphite", clock / 1000 + 600);
    ready = true;
    await rebuild({ models, engine: engine() });
    await advance(60_000);
    expect(runner.turns).toHaveLength(0);
  });

  it("are held by Claude's gates and its limit, as any other's, where the Clot is on a Claude plan", async () => {
    let gate: GateState = { holds: "scarce", until: 0 };
    const both = { has: () => true, ready: () => true };
    await rebuild({ models: (clot) => (clot === "shop" ? { plan: "chatgpt", choices: DEFAULT_MODELS.chatgpt } : { plan: "claude", choices: DEFAULT_MODELS.claude }), engine: both, gate: () => gate });
    expect(await workers.start("graphite", { ...fix, gateOk: false })).toContain("usage is tight");
    gate = { holds: null };
    workers.wake();
    await settle();
    expect(runner.turns[0]!.req).toMatchObject({ model: "claude-sonnet-5-6", effort: "medium" });
    await workers.start("shop", { ...onChatGpt, role: "light", gateOk: true });
    expect(workers.lines("shop")[0]).toContain("Sol medium");
    // Claude's limit: every Claude Clot's workers wait, the ChatGPT Clot's do not.
    finishTurn(runner.turns[0]!, { ok: false, responded: true, limit: { resetsAt: clock / 1000 + 3600 } });
    await settle();
    expect(workers.isPaused()).toBe(true);
    await workers.start("graphite", { ...fix, title: "Another" });
    expect(runner.turns).toHaveLength(2);
    // And the other way: ChatGPT's holds that Clot alone.
    finishTurn(runner.turns[1]!, { ok: false, responded: true, limit: { resetsAt: clock / 1000 + 7200 } });
    await settle();
    await advance(3_600_001);
    await settle();
    expect(runner.turns.slice(2).every((turn) => turn.req.model.startsWith("claude-"))).toBe(true);
    expect(runner.turns.length).toBeGreaterThan(2);
  });

  it("begin again from their brief once the Clot has left the engine", async () => {
    await workers.start("graphite", onChatGpt);
    finishTurn(runner.turns[0]);
    await settle();
    const id = store.workersOf("graphite")[0].id;
    store.engine.begin(id, "graphite");
    await rebuild({});
    await workers.message("graphite", id, "Also b.ts.");
    await advance(60_000);
    await settle();
    const req = runner.turns.at(-1)!.req;
    expect(req.role === "worker" && req.newSessionId).toBe(id);
    expect(req.prompt).toContain(fix.brief);
    // The turn's number goes on, so no yes or report of an earlier turn stands for this one.
    expect(store.getWorker(id)!.turnSeq).toBe(2);
  });

  it("wait while the engine is away, with nothing used up, and start when it is back", async () => {
    ready = false;
    expect(await workers.start("graphite", onChatGpt)).toContain("it starts when the engine is ready");
    await workers.start("shop", { ...fix, gateOk: true });
    expect(runner.turns.map((t) => t.req.cwd)).toHaveLength(1);
    ready = true;
    workers.engineBack();
    await settle();
    expect(runner.turns).toHaveLength(2);
    expect(runner.turns[1].req.prompt).toBe(fix.brief);
  });

  it("run again after an outage, which is no failure and no retry", async () => {
    await workers.start("graphite", onChatGpt);
    ready = false;
    finishTurn(runner.turns[0], { ok: false, responded: false, interrupted: true });
    await settle();
    expect(store.getWorker(FIRST)).toMatchObject({ status: "queued", retries: 0, turnSeq: 0 });
    ready = true;
    workers.engineBack();
    await settle();
    // Nothing of the first had reached the session: it is the same turn, brief and all.
    expect(runner.turns[1].req.prompt).toBe(fix.brief);
    ready = false;
    finishTurn(runner.turns[1], { ok: false, responded: true, interrupted: true });
    await settle();
    ready = true;
    workers.engineBack();
    await settle();
    await advance(60_000);
    await settle();
    expect(runner.turns[2].req).toMatchObject({ resume: FIRST });
    expect(runner.turns[2].req.prompt).toContain("Your previous turn was cut off");
    expect(toMain).toHaveLength(0);
  });

  it("get their brief, last report and branch again when their session is gone", async () => {
    await workers.start("graphite", onChatGpt);
    runner.turns[0].req.onText("HALF-DONE https://github.com/o/r/pull/7");
    finishTurn(runner.turns[0]);
    await settle();
    await workers.message("graphite", "00000001", "go on");
    await settle();
    finishTurn(runner.turns[1], { ok: false, responded: false, missing: true });
    await settle();
    await settle();
    const { req } = runner.turns[2];
    expect(req).toMatchObject({ newSessionId: FIRST });
    for (const part of ["The record of your session was lost", fix.brief, "HALF-DONE", "Your branch is clot/fix-x-1a2b, and your pull request is https://github.com/o/r/pull/7", "go on"]) expect(req.prompt).toContain(part);
    expect(toMain).toHaveLength(1);
  });

  it("are the only ones a limit of their plan holds", async () => {
    await workers.start("graphite", onChatGpt);
    await workers.start("shop", fix);
    const resetsAt = Math.ceil(clock / 1000) + 600;
    finishTurn(runner.turns[0], { ok: false, responded: true, limit: { resetsAt } });
    await settle();
    expect(workers.isPaused()).toBe(false);
    expect(paused).toEqual([{ clot: "graphite", resetsAt }]);
    finishTurn(runner.turns[1]);
    await settle();
    await workers.message("shop", "00000002", "next");
    await settle();
    expect(runner.turns).toHaveLength(3);
    await advance(601_000);
    await advance(10_000);
    expect(runner.turns.at(-1)!.req).toMatchObject({ resume: FIRST });
  });
});
