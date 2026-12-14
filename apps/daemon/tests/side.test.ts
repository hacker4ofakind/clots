import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What the fake Agent SDK was asked, and how its sessions behave. */
const fake = vi.hoisted(() => ({
  options: [] as any[],
  sent: [] as any[],
  killed: [] as string[],
  exists: [] as string[],
  end: undefined as undefined | (() => void),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>()),
  query: ({ prompt, options }: { prompt: AsyncIterable<any>; options: any }) => {
    fake.options.push(options);
    let end!: () => void;
    const over = new Promise<void>((resolve) => (end = resolve));
    fake.end = end;
    return {
      interrupt: async () => end(),
      mcpServerStatus: async () => [],
      async *[Symbol.asyncIterator]() {
        yield { type: "system", subtype: "init" };
        void (async () => {
          for await (const message of prompt) fake.sent.push(message);
        })();
        await over;
      },
    };
  },
}));

vi.mock("../src/agent/container.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/container.js")>()),
  sessionExists: (_container: string, id: string) => {
    fake.exists.push(id);
    return false;
  },
  killSession: async (_container: string, id: string) => {
    fake.killed.push(id);
    fake.end?.();
  },
  makeSpawn: () => () => ({}),
}));

import { SdkRunner, turnOptions, type AgentRunner, type MainTurnRequest, type RunnerOptions, type TurnHandle, type TurnRequest, type TurnResult } from "../src/agent/runner.js";
import { Clot, type ClotDeps } from "../src/clot.js";
import type { ClotEvent } from "../src/events/types.js";
import { SpendLog } from "../src/spend.js";
import { Store } from "../src/store.js";
import { OPUS } from "../src/models.js";
import { FakeConversation } from "./helpers/conversation.js";

const options = (req: TurnRequest, o: RunnerOptions = { clot: "graphite", env: {} }) => turnOptions(req, o);
const sideOf = (id: string) => ({ id, abort: new AbortController() });
const request = (over: Partial<MainTurnRequest> = {}): MainTurnRequest => ({ role: "main", prompt: "judge", resume: "parent", effort: "low", model: OPUS, onText: () => undefined, ...over });

beforeEach(() => {
  fake.options = [];
  fake.sent = [];
  fake.killed = [];
  fake.exists = [];
});

/** The answer of the hook that runs before every tool call, as a decision. */
async function hook(req: MainTurnRequest, toolName: string, input: unknown): Promise<unknown> {
  const answer = (await options(req).hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: toolName, tool_input: input } as never, "call-1", { signal: new AbortController().signal })) as any;
  return answer.hookSpecificOutput?.permissionDecisionReason;
}

describe("a side request", () => {
  it("sends a main turn's own options but for effort, fork, persistence, session id and the refusal of tools", async () => {
    const runner = new SdkRunner({ clot: "graphite", env: {}, systemPrompt: "S", userRules: () => "R", pluginDirs: () => ["/opt/p"] });
    const run = async (req: TurnRequest) => {
      const turn = runner.startTurn(req);
      turn.stop();
      await turn.done;
      return fake.options.at(-1);
    };
    const main = await run(request({ effort: "medium", roster: "\n\nRoster" }));
    const side = sideOf("11111111-1111-4111-8111-111111111111");
    const forked = await run(request({ roster: "\n\nRoster", noTools: true, side }));

    const { effort: mainEffort, hooks: _h1, canUseTool: _c1, spawnClaudeCodeProcess: _s1, ...mainRest } = main;
    const { effort, hooks: _h2, canUseTool: _c2, spawnClaudeCodeProcess: _s2, forkSession, persistSession, sessionId, abortController, ...rest } = forked;
    expect(mainEffort).toBe("medium");
    expect(effort).toBe("low");
    expect(forkSession).toBe(true);
    expect(persistSession).toBe(false);
    expect(sessionId).toBe(side.id);
    expect(abortController).toBe(side.abort);
    expect(rest).toEqual(mainRest);
    expect(rest.resume).toBe("parent");
  });

  it("of a session that has not started is a new unsaved one, and looks for no transcript", async () => {
    const runner = new SdkRunner({ clot: "graphite", env: {} });
    const side = sideOf("22222222-2222-4222-8222-222222222222");
    const turn = runner.startTurn(request({ resume: undefined, newSessionId: side.id, noTools: true, side }));
    turn.stop();
    await turn.done;

    expect(fake.options.at(-1)).toMatchObject({ sessionId: side.id, persistSession: false });
    expect(fake.options.at(-1)).not.toHaveProperty("forkSession");
    expect(fake.options.at(-1)).not.toHaveProperty("resume");
    expect(fake.exists).toEqual([]);
  });

  it("is refused every tool, the daemon's, MCP ones and reads included", async () => {
    const req = request({ noTools: true, side: sideOf("33333333-3333-4333-8333-333333333333") });
    for (const [name, input] of [["Read", { file_path: "/workspace/repo/a" }], ["Bash", { command: "ls" }], ["mcp__clots__email_send", {}], ["mcp__claude_ai_Docs__read", {}], ["Write", { file_path: "/home/clot/.claude/x.md" }]] as const) {
      expect(await hook(req, name, input)).toBe("Refused: this turn uses no tools. Answer in words.");
    }
    const canUse = options(req).canUseTool!;
    expect(await canUse("Read", {}, {} as never)).toMatchObject({ behavior: "deny", message: "Refused: this turn uses no tools. Answer in words." });
  });

  it("sends its question verbatim", async () => {
    // On the server's token there are no connectors to wait for, so the question goes at once.
    const runner = new SdkRunner({ clot: "graphite", env: { CLAUDE_CODE_OAUTH_TOKEN: "t" } });
    const turn = runner.startTurn(request({ prompt: "see @/srv/clots/.env", noTools: true, side: sideOf("44444444-4444-4444-8444-444444444444") }));
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0].client_composed).toBe(true);
    turn.stop();
    await turn.done;
  });

  it("is killed by its own id, not the parent's: the running turn of the user keeps going", async () => {
    vi.useFakeTimers();
    try {
      const runner = new SdkRunner({ clot: "graphite", env: {}, stopKillMs: 10 });
      const side = sideOf("55555555-5555-4555-8555-555555555555");
      const turn = runner.startTurn(request({ noTools: true, side }));
      await vi.advanceTimersByTimeAsync(0);
      side.abort.abort();
      await vi.advanceTimersByTimeAsync(20);
      await turn.done;
      expect(fake.killed).toEqual([side.id]);
    } finally {
      vi.useRealTimers();
    }
  });
});

interface Step {
  say?: string[];
  ok?: boolean;
  limit?: { resetsAt: number };
  /** Never ends on its own: released by `release`, or never. */
  hold?: boolean;
  total?: number;
  contextPercent?: number;
  /** Runs after the fork has read its transcript and before it says it has begun. */
  beforeBegin?: () => void;
}

class FakeRunner implements AgentRunner {
  calls: TurnRequest[] = [];
  stops = 0;
  script: Step[] = [];
  releases: (() => void)[] = [];

  startTurn(req: TurnRequest): TurnHandle {
    this.calls.push(req);
    const step = this.script.shift() ?? {};
    step.beforeBegin?.();
    if (req.role === "main") req.onBegin?.();
    const done = (async (): Promise<TurnResult> => {
      for (const line of step.say ?? ["ok"]) req.onText(line);
      if (step.hold) await new Promise<void>((resolve) => this.releases.push(resolve));
      return { sessionId: req.resume ?? req.newSessionId ?? "", contextPercent: step.contextPercent ?? 10, ok: step.ok ?? true, limit: step.limit, totalCostUsd: step.total };
    })();
    return { push: () => true, stop: () => void this.stops++, done };
  }
}

let store: Store;
let conv: FakeConversation;
let runner: FakeRunner;
let now: Date;
let ids: number;
let timers: { ms: number; fn: () => void }[];
let extra: Partial<ClotDeps>;
let made: { kind: string; outsider: boolean }[];

function build(): Clot {
  return new Clot({
    name: "graphite",
    store,
    conv,
    runner,
    timeZone: "UTC",
    rolloverPercent: 65,
    now: () => now,
    newId: () => `sess-${++ids}`,
    schedule: (ms, fn) => void timers.push({ ms, fn }),
    makeTools: (ctx) => {
      made.push({ kind: ctx.kind, outsider: ctx.outsider });
      return {} as never;
    },
    spend: { book: (a) => new SpendLog({ store, now: () => now.getTime(), timeZone: "UTC", post: async () => undefined, gate: () => ({ holds: null }), meter: { refresh: async () => undefined, fiveHour: () => undefined, sevenDay: () => undefined } }).book(a), report: async () => "" },
    ...extra,
  });
}

/** The spend booked to the Clot as triage. */
const triageSpend = () => store.spendSince(0).filter((r) => r.clot === "graphite" && r.who === "triage").reduce((s, r) => s + r.usd, 0);
const started = () => store.markSessionStarted(store.activeSession("graphite")!.id);

describe("Clot.side", () => {
  let clot: Clot;

  beforeEach(async () => {
    store = new Store(":memory:");
    conv = new FakeConversation();
    runner = new FakeRunner();
    now = new Date("2026-10-10T12:00:00Z");
    ids = 0;
    timers = [];
    made = [];
    extra = {};
    clot = build();
    await clot.init();
  });
  afterEach(() => vi.useRealTimers());

  it("asks a fork of the session at low effort, with the main turn's tools, and answers with what it wrote", async () => {
    started();
    runner.script = [{ say: ["first", "second"] }];

    expect(await clot.side("question")).toEqual({ text: "first\n\nsecond" });

    const [call] = runner.calls as MainTurnRequest[];
    expect(call).toMatchObject({ resume: "sess-1", prompt: "question", effort: "low", model: OPUS, role: "main", noTools: true });
    expect(call!.side!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(call!.typed).toBeUndefined();
    expect(call!.onStop).toBeUndefined();
    expect(made).toEqual([{ kind: "chat", outsider: true }]);
  });

  it("of an unstarted session uses a fresh id, never the stored one, and gets the recap as context without the instruction to check it", async () => {
    store.createSession({ id: "sess-seeded", clot: "graphite", seed: "RECAP: opened PR 3.", seedReason: "user" });

    await clot.side("question");

    const [call] = runner.calls as MainTurnRequest[];
    expect(call!.resume).toBeUndefined();
    expect(call!.newSessionId).toBe(call!.side!.id);
    expect(call!.newSessionId).not.toBe("sess-seeded");
    expect(call!.context).toBe("[Recap of your previous session, for context:]\n\nRECAP: opened PR 3.");
    expect(store.activeSession("graphite")).toMatchObject({ id: "sess-seeded", started: false, seed: "RECAP: opened PR 3." });
  });

  it("sends no recap when a session has none, and none to a started session", async () => {
    await clot.side("one");
    started();
    await clot.side("two");
    expect((runner.calls[0] as MainTurnRequest).context).toBeUndefined();
    expect((runner.calls[1] as MainTurnRequest).context).toBeUndefined();
  });

  it("makes no call while the Clot is paused, and says so", async () => {
    store.setPausedUntil("graphite", Math.floor(now.getTime() / 1000) + 3600);
    expect(await clot.side("question")).toBe("paused");
    expect(runner.calls).toEqual([]);
  });

  it("pauses the Clot at a usage limit, as any turn does, and says paused", async () => {
    started();
    const limited: number[] = [];
    extra = { onLimit: (resetsAt) => void limited.push(resetsAt) };
    clot = build();
    const resetsAt = Math.floor(now.getTime() / 1000) + 3600;
    runner.script = [{ ok: false, say: [], limit: { resetsAt } }];

    expect(await clot.side("question")).toBe("paused");
    expect(limited).toEqual([resetsAt]);
    expect(store.getClot("graphite")!.pausedUntil).toBe(resetsAt);
    expect(conv.postsFor("graphite")).toHaveLength(1);
  });

  it("gives nothing for a turn that failed, or answered nothing", async () => {
    started();
    runner.script = [{ ok: false }, { say: [] }];
    expect(await clot.side("one")).toBeUndefined();
    expect(await clot.side("two")).toBeUndefined();
  });

  it("is stopped after two minutes, and answers nothing by a quarter past even if the turn never ends", async () => {
    started();
    vi.useFakeTimers();
    runner.script = [{ hold: true }, { say: ["next"] }];
    let settled = false;
    const answer = clot.side("question").finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
    const abort = (runner.calls[0] as MainTurnRequest).side!.abort;
    expect(abort.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(abort.signal.aborted).toBe(true);
    expect(runner.stops).toBe(1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await answer).toBeUndefined();
    expect(await clot.side("again")).toEqual({ text: "next" });
  });

  it("books its cost as triage from the parent's total, leaving the parent's alone, and restarts the keep-warm clock", async () => {
    started();
    store.bookSpend({ at: 1, clot: "graphite", who: "main", sessionId: "sess-1", total: 1 });
    runner.script = [{ total: 1.05 }, { total: 0.01 }];

    await clot.side("one");
    expect(triageSpend()).toBeCloseTo(0.05);
    await clot.side("two");
    expect(triageSpend()).toBeCloseTo(0.06);
    // The parent's stored total is what it was: its next turn books from it.
    expect(store.bookSpend({ at: 2, clot: "graphite", who: "main", sessionId: "sess-1", total: 1.5 })).toBeCloseTo(0.5);
    expect(clot.lastTurnAt()).toBe(now.getTime());
  });

  it("books what it added to the total its fork was made from, though a turn booked the parent further meanwhile", async () => {
    started();
    store.bookSpend({ at: 1, clot: "graphite", who: "main", sessionId: "sess-1", total: 1 });
    runner.script = [{ hold: true, say: ["{}"], total: 1.05 }];
    const answer = clot.side("one");
    await vi.waitFor(() => expect(runner.releases).toHaveLength(1));
    store.bookSpend({ at: 2, clot: "graphite", who: "main", sessionId: "sess-1", total: 1.5 });
    runner.releases[0]!();
    await answer;
    expect(triageSpend()).toBeCloseTo(0.05);
  });

  it("books only what it added when the turn before it has ended and is not booked yet", async () => {
    started();
    store.bookSpend({ at: 1, clot: "graphite", who: "main", sessionId: "sess-1", total: 1 });
    // The main turn's booking never lands, as while its replies are still being posted.
    const spend = new SpendLog({ store, now: () => now.getTime(), timeZone: "UTC", post: async () => undefined, gate: () => ({ holds: null }), meter: { refresh: async () => undefined, fiveHour: () => undefined, sevenDay: () => undefined } });
    extra = { spend: { book: async (a) => void (a.who === "triage" && (await spend.book(a))), report: async () => "" } };
    clot = build();
    runner.script = [{ total: 1.5 }, { total: 1.55 }];

    await clot.onMessage({ id: "m1", text: "hello", at: now });
    await vi.waitFor(() => expect(store.pendingRows("graphite")).toEqual([]));
    await clot.side("one");
    expect(triageSpend()).toBeCloseTo(0.05);
  });

  it("books only what it added when a turn ends after the fork read the transcript and before it began", async () => {
    started();
    const main = (total: number) => store.bookSpend({ at: 1, clot: "graphite", who: "main", sessionId: "sess-1", total });
    main(1);
    runner.script = [{ total: 1.05, beforeBegin: () => void main(1.5) }];
    await clot.side("one");
    expect(triageSpend()).toBeCloseTo(0.05);
  });

  it("books a new unsaved session's total whole, and leaves the clock alone", async () => {
    runner.script = [{ total: 0.2 }];
    await clot.side("one");
    expect(triageSpend()).toBeCloseTo(0.2);
    expect(clot.lastTurnAt()).toBeUndefined();
  });

  it("runs beside a live turn of the Clot, and touches nothing of the chat, the queue, the notes or the session", async () => {
    started();
    runner.script = [{ hold: true, say: ["working"] }, { say: ["{}"] }];
    const first = clot.onMessage({ id: "m1", text: "build the page", at: now });
    await vi.waitFor(() => expect(runner.releases).toHaveLength(1));
    store.addNote("graphite", "a note");
    store.enqueue({ id: "m2", clot: "graphite", text: "later", receivedAt: now.getTime() + 1, kind: "worker" });
    const before = { posts: conv.posts.length, state: conv.stateOf("graphite"), session: store.activeSession("graphite"), notes: store.notes("graphite"), pending: store.pendingRows("graphite") };

    expect(await clot.side("question")).toEqual({ text: "{}" });

    expect(runner.calls).toHaveLength(2);
    expect({ posts: conv.posts.length, state: conv.stateOf("graphite"), session: store.activeSession("graphite"), notes: store.notes("graphite"), pending: store.pendingRows("graphite") }).toEqual(before);
    runner.releases[0]!();
    await first;
  });

  it("waits for a running beforeTurn, and says it is running meanwhile to whoever rewrites what it reads", async () => {
    let finish!: () => void;
    extra = { beforeTurn: () => new Promise<void>((resolve) => (finish = resolve)) };
    clot = build();
    const turn = clot.onMessage({ id: "m1", text: "hi", at: now });
    await vi.waitFor(() => expect(finish).toBeDefined());
    let answered = false;
    const side = clot.side("question").finally(() => (answered = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runner.calls).toEqual([]);
    expect(answered).toBe(false);
    finish();
    await Promise.all([turn, side]);
    expect(runner.calls).toHaveLength(2);
  });

  it("waits for a rewind of the Clot to finish", async () => {
    let cut!: () => void;
    runner = new FakeRunner();
    (runner as AgentRunner).rewindSession = () => new Promise((resolve) => (cut = () => resolve({ sessionId: "sess-1", cut: true })));
    clot = build();
    await clot.init();
    store.conversation.add({ id: "u1", clot: "graphite", sessionId: "sess-1", kind: "user", text: "hello", createdAt: now.getTime() });
    started();
    const rewound = clot.rewind("u1");
    await vi.waitFor(() => expect(cut).toBeDefined());
    const side = clot.side("question");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runner.calls).toEqual([]);
    cut();
    await Promise.all([rewound, side]);
    expect(runner.calls).toHaveLength(1);
  });

  it("is counted as running until it ends", async () => {
    started();
    runner.script = [{ hold: true }];
    expect(clot.sideRunning()).toBe(false);
    const side = clot.side("question");
    await vi.waitFor(() => expect(runner.releases).toHaveLength(1));
    expect(clot.sideRunning()).toBe(true);
    runner.releases[0]!();
    await side;
    expect(clot.sideRunning()).toBe(false);
  });

  it("runs an event's turn, a digest, a report, a task and a reply without the typed mark", async () => {
    const event: ClotEvent = { id: "e1", source: "github", kind: "issue_opened", account: "github", place: "octo/widgets", actor: "a", title: "t", body: "b", url: "", ref: "1", subject: "issue:1", automated: false, outsider: false, receivedAt: 0 };
    store.insertEvent(event);
    await clot.queueEvent(event, "New issue");
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(runner.calls[0]!.typed).toBeUndefined();
  });
});
