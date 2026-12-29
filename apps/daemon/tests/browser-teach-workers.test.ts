import { beforeEach, describe, expect, it } from "vitest";
import type { AgentRunner, TurnHandle, TurnRequest, TurnResult, WorkerTurnRequest } from "../src/agent/runner.js";
import { Store, type InboxInsert } from "../src/store.js";
import { Workers, type WorkersDeps } from "../src/workers.js";

interface Live {
  req: WorkerTurnRequest;
  end(result?: Partial<TurnResult>): void;
}

class FakeRunner implements AgentRunner {
  turns: Live[] = [];
  startTurn(req: TurnRequest): TurnHandle {
    let resolve!: (r: TurnResult) => void;
    const done = new Promise<TurnResult>((r) => (resolve = r));
    this.turns.push({ req: req as WorkerTurnRequest, end: (result = {}) => resolve({ sessionId: "", contextPercent: 5, ok: true, responded: true, ...result }) });
    return { push: () => true, stop: () => resolve({ sessionId: "", contextPercent: 5, ok: false, responded: false }), done };
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const TEACH_WORKER = "11111111-0000-0000-0000-000000000000";

let store: Store;
let runner: FakeRunner;
let enqueued: InboxInsert[];
let removed: string[];
let toolTurns: { worker: unknown; turn: { dryRun?: boolean } }[];
let reports: { id: string; ok: boolean; text: string }[];
let stopped: string[];
let teachRows: Set<string>;
let workers: Workers;
let ids: number;

beforeEach(async () => {
  store = new Store(":memory:");
  enqueued = [];
  const enqueue = store.enqueue.bind(store);
  store.enqueue = (row) => (enqueued.push(row), enqueue(row));
  store.upsertClot("graphite");
  store.createSession({ id: "s1", clot: "graphite", seed: null });
  runner = new FakeRunner();
  removed = [];
  toolTurns = [];
  reports = [];
  stopped = [];
  teachRows = new Set([TEACH_WORKER]);
  ids = 1;
  const deps: WorkersDeps = {
    store,
    runnerFor: () => runner,
    teach: {
      owns: (id) => teachRows.has(id),
      report: async (id, o) => void (reports.push({ id, ...o }), teachRows.delete(id)),
      workerStopped: (id) => void stopped.push(id),
    },
    // A worker's browser is made from its turn's context: a Teach writer's first turn is a dry run.
    tools: (ctx) => (toolTurns.push({ worker: ctx.worker, turn: { dryRun: ctx.worker?.dryRun === true } }), {}),
    browser: {
      closeOwner: async () => undefined,
      removeChecks: async () => undefined,
    },
    container: {
      defaultBranch: async () => "main",
      addWorktree: async (_c, o) => `/workspace/worktrees/${o.workerId}`,
      removeWorktree: async (_c, p) => void removed.push(p),
      worktreeExists: async () => true,
      sessionExists: async () => false,
    },
    knows: () => true,
    repoOf: () => "o/r",
    limit: 3,
    now: () => 1_000_000,
    newId: () => `${String(++ids).padStart(8, "0")}-0000-0000-0000-000000000000`,
    random: () => "1a2b",
    every: () => () => undefined,
    after: () => () => undefined,
    kick: () => undefined,
    pause: async () => undefined,
    announce: async () => undefined,
  };
  workers = new Workers(deps);
  workers.recover();
  await workers.startUp();
});

describe("the Teach writer", () => {
  it("starts with the id its card holds, on Sonnet 5.6 at medium, with the brief", async () => {
    const r = await workers.startTeach("graphite", { id: TEACH_WORKER, title: "Teach: write a skill from a recording", brief: "Write the skill." });
    expect(r.started).toBe(true);
    expect(store.getWorker(TEACH_WORKER)).toMatchObject({ model: "sonnet", effort: "medium", clot: "graphite" });
    expect(runner.turns[0]!.req).toMatchObject({ model: "claude-sonnet-5-6", effort: "medium", prompt: "Write the skill." });
  });

  it("reports a refusal as not started", async () => {
    const r = await workers.startTeach("graphite", { id: TEACH_WORKER, title: "no", brief: "x" });
    expect(r.started).toBe(false);
  });

  it("its browser tools run in dry run, and another worker's do not", async () => {
    await workers.startTeach("graphite", { id: TEACH_WORKER, title: "Teach: write a skill from a recording", brief: "x" });
    await workers.start("graphite", { title: "Fix X", brief: "Fix it", model: "sonnet", effort: "medium", urgent: false, gateOk: true });
    expect(toolTurns.map((t) => t.turn.dryRun)).toEqual([true, false]);
  });

  it("its report goes to the card, nothing reaches the main session, and its worktree goes", async () => {
    await workers.startTeach("graphite", { id: TEACH_WORKER, title: "Teach: write a skill from a recording", brief: "x" });
    const turn = runner.turns[0]!;
    turn.req.onText("Wrote the skill book-a-table.");
    turn.end();
    await settle();
    await settle();
    expect(reports).toEqual([{ id: TEACH_WORKER, ok: true, text: "Wrote the skill book-a-table." }]);
    expect(enqueued).toHaveLength(0);
    expect(store.getWorker(TEACH_WORKER)!.status).toBe("closed");
    expect(removed).toEqual([`/workspace/worktrees/${TEACH_WORKER}`]);
  });

  it("a writer whose session ended in error fails the card, not the main session", async () => {
    await workers.startTeach("graphite", { id: TEACH_WORKER, title: "Teach: write a skill from a recording", brief: "x" });
    runner.turns[0]!.end({ ok: false });
    await settle();
    await settle();
    expect(reports).toEqual([{ id: TEACH_WORKER, ok: false, text: "its session ended with an error" }]);
    expect(enqueued).toHaveLength(0);
  });

  it("stopping the writer tells the card", async () => {
    await workers.startTeach("graphite", { id: TEACH_WORKER, title: "Teach: write a skill from a recording", brief: "x" });
    await workers.stop("graphite", TEACH_WORKER);
    expect(stopped).toEqual([TEACH_WORKER]);
  });

  it("an ordinary worker's report still reaches the main session", async () => {
    await workers.start("graphite", { title: "Fix X", brief: "Fix it", model: "sonnet", effort: "medium", urgent: false, gateOk: true });
    runner.turns[0]!.req.onText("All done.");
    runner.turns[0]!.end();
    await settle();
    await settle();
    expect(enqueued.map((r) => r.text)).toEqual([expect.stringContaining("Report from worker")]);
    expect(reports).toEqual([]);
  });
});
