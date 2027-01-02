import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { promptIdOf, RewindRefusedError } from "../../src/agent/rewind.js";
import type { MainTurnRequest, TurnRequest, WorkerTurnRequest } from "../../src/agent/runner.js";
import { DEAD_TOKEN_MESSAGE } from "../../src/engine/account.js";
import { planBudget, TurnGuard } from "../../src/audit/budget.js";
import { until } from "../helpers/engine.js";
import { CLAUDE, fakeHub } from "../helpers/fake-hub.js";

/** What `EngineRunner` does with a turn, over an engine that only keeps what it is told. The real one is in runner.test.ts. */
const main = (over: Partial<MainTurnRequest> = {}): MainTurnRequest => ({ role: "main", prompt: "hi", effort: "low", model: "m", newSessionId: "sess-1", onText: () => undefined, ...over });
const worker = (over: Partial<WorkerTurnRequest> = {}): WorkerTurnRequest => ({ role: "worker", prompt: "hi", effort: "low", model: "m", newSessionId: "w-1", cwd: "/workspace/worktrees/w1", systemPrompt: "W", guard: { branch: "clot/x", base: "master", repo: null } as never, workerTools: {} as never, onText: () => undefined, onStep: () => undefined, ...over });
const sideOf = (id: string) => ({ id, abort: new AbortController() });

/**
 * A file behind an `@path` in a message is read only for what the user typed. Every other prompt can hold a stranger's text, and is
 * sent on as it is.
 */
describe("a turn's prompt and pushes", () => {
  const canary = "see @/srv/clots/.env";

  it.each([
    ["a main session's", (): TurnRequest => main({ prompt: canary })],
    ["a worker's", (): TurnRequest => worker({ prompt: canary })],
  ])("go verbatim in %s turn", async (_name, request) => {
    const f = fakeHub();
    const req = request();
    const turn = f.runner.startTurn(req);
    const at = await f.turnOf(req.newSessionId!);
    expect(turn.push(canary)).toBe(true);
    await until(() => f.posted().length === 2);
    at.succeed();
    await turn.done;
    expect(f.posted().map((sent) => sent.body.text)).toEqual([canary, canary]);
    expect(f.typed).toEqual([]);
  });

  it("are written out when the user typed them, images included", async () => {
    const f = fakeHub();
    const images = [{ mediaType: "image/png", data: "aGk=" }];
    const turn = f.runner.startTurn(main({ typed: true, images }));
    const at = await f.turnOf("sess-1");
    turn.push("and @README.md", images, "id-2", true);
    await until(() => f.posted().length === 2);
    at.succeed();
    await turn.done;
    expect(f.typed).toEqual(["hi", "and @README.md"]);
    expect(f.posted().map((sent) => sent.body.text)).toEqual(["WRITTEN-OUT(hi)", "WRITTEN-OUT(and @README.md)"]);
    for (const sent of f.posted()) expect(sent.body.files).toEqual([{ uri: "data:image/png;base64,aGk=", name: "image-1" }]);
  });

  it("keep the daemon's context ahead of the typed words, which alone are read for mentions", async () => {
    const f = fakeHub();
    const turn = f.runner.startTurn(main({ typed: true, prompt: "look at @README.md", context: canary }));
    const at = await f.turnOf("sess-1");
    at.succeed();
    await turn.done;
    expect(f.typed).toEqual(["look at @README.md"]);
    expect(f.posted()[0]!.body.text).toBe(`${canary}\n\nWRITTEN-OUT(look at @README.md)`);
  });

  it("decide it message by message: a daemon push into a typed turn is verbatim", async () => {
    const f = fakeHub();
    const turn = f.runner.startTurn(main({ typed: true }));
    const at = await f.turnOf("sess-1");
    turn.push(canary);
    await until(() => f.posted().length === 2);
    at.succeed();
    await turn.done;
    expect(f.typed).toEqual(["hi"]);
    expect(f.posted()[1]!.body.text).toBe(canary);
    // A turn that is over takes nothing more.
    expect(turn.push("late")).toBe(false);
  });
});

describe("a review turn with a budget", () => {
  it("tells the plugin the limit of its replies, takes no push, and is stopped before a request past its budget", async () => {
    const f = fakeHub();
    const budget = planBudget({ tokens: 1_000, window: 200_000, summary: true })!;
    const guard = new TurnGuard(budget);
    const turn = f.runner.startTurn(main({ confined: { guard } }));
    const at = await f.turnOf("sess-1");
    expect(f.told).toEqual([expect.objectContaining({ maxTokens: budget.maxOutput, guarded: true })]);
    expect(turn.push("more")).toBe(false);
    expect(at.step()).toEqual({});
    guard.observe({ type: "message_start", message: { usage: { input_tokens: 999_999 } } });
    expect(at.step()).toEqual({ stop: true });
    at.emit("session.execution.interrupted");
    const result = await turn.done;
    expect(result.ok).toBe(false);
    expect(result.interrupted).toBeUndefined();
  });
});

describe("a review turn whose call is cut off in the middle", () => {
  it("is interrupted there, as one that is over its budget", async () => {
    const f = fakeHub();
    const guard = new TurnGuard(planBudget({ tokens: 1_000, window: 200_000, summary: true })!);
    const turn = f.runner.startTurn(main({ confined: { guard } }));
    const at = await f.turnOf("sess-1");
    at.step();
    const engineId = f.sessions.get("sess-1")!.engineId;
    const interrupts = () => f.requests.filter((request) => request.at === `/api/session/${engineId}/interrupt`);
    at.emit("session.tool.input.started", { id: "c1", name: "mcp__clots_audit__memory_inspect" });
    expect(interrupts()).toEqual([]);
    for (const id of ["c1", "c2"]) at.emit("session.tool.called", { id, input: { __unparsedToolInput: { raw: '{"comm', len: 6 } } });
    expect(interrupts()).toHaveLength(1);
    expect(guard.exhausted).toBe(true);
    at.emit("session.execution.interrupted");
    const result = await turn.done;
    expect(result.ok).toBe(false);
    expect(result.interrupted).toBeUndefined();
  });
});

describe("a side call", () => {
  /** A session of one turn. */
  async function grounded(f: ReturnType<typeof fakeHub>, over: Partial<MainTurnRequest> = {}) {
    const turn = f.runner.startTurn(main(over));
    (await f.turnOf("sess-1")).succeed();
    await turn.done;
    f.requests.length = 0;
  }

  it("asks once of the session it forks, with the words verbatim, and changes nothing in it", async () => {
    const f = fakeHub();
    await grounded(f);
    const engineId = f.sessions.get("sess-1")!.engineId;
    const texts: string[] = [];
    const result = await f.runner.startTurn(main({ newSessionId: undefined, resume: "sess-1", prompt: "see @/srv/clots/.env", typed: true, noTools: true, side: sideOf("side-1"), onText: (text) => void texts.push(text) })).done;
    expect(result).toMatchObject({ ok: true, sessionId: "sess-1" });
    expect(result.ownCostUsd).toBeDefined();
    expect(result.totalCostUsd).toBeUndefined();
    expect(texts).toEqual(["answer"]);
    // Nothing is prompted, no model is changed, nothing is made or deleted.
    expect(f.requests.filter((request) => request.method !== "GET").map((request) => [request.method, request.at, request.body])).toEqual([["POST", `/api/session/${engineId}/generate`, { prompt: "see @/srv/clots/.env" }]]);
    expect(f.typed).toEqual([]);
  });

  it("is a ping without a side session, and its cost is the session's", async () => {
    const f = fakeHub();
    await grounded(f);
    const result = await f.runner.startTurn(main({ newSessionId: undefined, resume: "sess-1", noTools: true })).done;
    expect(result.ownCostUsd).toBeUndefined();
    expect(result.totalCostUsd).toBeGreaterThan(0);
  });

  it("lays out the folder with the instructions and tools of a main turn when it is not there", async () => {
    const over = { roster: "\n\nRoster", systemPrompt: "S", tools: {} as never };
    const f = fakeHub();
    await grounded(f, over);
    const again = fakeHub();
    again.engineSessions.set(again.sessions.begin("sess-1", "graphite").engineId, { messages: [] });
    await again.runner.startTurn(main({ ...over, newSessionId: undefined, resume: "sess-1", noTools: true, side: sideOf("side-2") })).done;
    expect(again.synced).toEqual(f.synced);
    expect(f.synced[0]!.prompt).toContain("S\n\nRoster");
    expect(again.offered).toEqual(f.offered);
  });

  it("of a session that has not started is one of its own that goes again", async () => {
    const f = fakeHub();
    const result = await f.runner.startTurn(main({ newSessionId: "side-3", noTools: true, side: sideOf("side-3") })).done;
    expect(result.ok).toBe(true);
    await until(() => f.engineSessions.size === 0);
    expect(f.sessions.get("side-3")).toBeUndefined();
  });

  it("of a session the engine does not have says that it is missing", async () => {
    const f = fakeHub();
    expect(await f.runner.startTurn(main({ newSessionId: undefined, resume: "gone", noTools: true, side: sideOf("s") })).done).toMatchObject({ ok: false, missing: true });
  });

  it("is ended by its own abort: the running turn of the user keeps going", async () => {
    const f = fakeHub();
    const running = f.runner.startTurn(main());
    const at = await f.turnOf("sess-1");
    let release = (): void => undefined;
    f.held.generate = new Promise((resolve) => (release = resolve));
    const side = sideOf("side-4");
    const asked = f.runner.startTurn(main({ newSessionId: undefined, resume: "sess-1", noTools: true, side }));
    await until(() => f.requests.some((request) => request.at.endsWith("/generate")));
    side.abort.abort();
    release();
    expect(await asked.done).toMatchObject({ ok: false });
    expect(f.requests.filter((request) => request.at.endsWith("/interrupt") || request.method === "DELETE")).toEqual([]);
    at.succeed();
    expect(await running.done).toMatchObject({ ok: true });
  });
});

describe("TurnHandle.stop", () => {
  const interrupts = (f: ReturnType<typeof fakeHub>) => f.requests.filter((request) => request.at.endsWith("/interrupt"));
  const claude = { assistantMessageID: "a", ordinal: 0, text: "x", native: { sessionID: "claude-1" } };

  it("interrupts the session and ends the turn without killing Claude's process when the interrupt is heeded", async () => {
    const f = fakeHub({ options: { stopKillMs: 30 } });
    const turn = f.runner.startTurn(main());
    const at = await f.turnOf("sess-1");
    at.emit("session.text.ended", claude);
    turn.stop();
    turn.stop();
    at.emit("session.execution.interrupted");
    expect((await turn.done).ok).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(interrupts(f)).toHaveLength(1);
    expect(f.killed).toEqual([]);
  });

  it("kills Claude's process when a running tool holds the interrupt back, and ends the turn whatever the engine does", async () => {
    const f = fakeHub({ options: { stopKillMs: 20 }, stopMs: 300 });
    const turn = f.runner.startTurn(main());
    const at = await f.turnOf("sess-1");
    at.emit("session.text.ended", claude);
    let over = false;
    void turn.done.then(() => (over = true));
    turn.stop();
    await until(() => f.killed.length === 1);
    expect(f.killed).toEqual(["claude-1"]);
    expect(over).toBe(false);
    expect(await turn.done).toMatchObject({ ok: false });
  });

  it("of a turn whose prompt is not yet sent sends nothing", async () => {
    const f = fakeHub();
    const turn = f.runner.startTurn(main());
    turn.stop();
    expect((await turn.done).ok).toBe(false);
    expect(f.posted()).toEqual([]);
    expect(turn.push("more")).toBe(false);
  });

  it("interrupts the session it resumed", async () => {
    const f = fakeHub();
    const first = f.runner.startTurn(main());
    (await f.turnOf("sess-1")).succeed();
    await first.done;
    const turn = f.runner.startTurn(main({ newSessionId: undefined, resume: "sess-1" }));
    await until(() => f.posted().length === 2);
    const at = await f.turnOf("sess-1");
    turn.stop();
    at.emit("session.execution.interrupted");
    await turn.done;
    expect(interrupts(f).map((request) => request.at)).toEqual([`/api/session/${at.engineId}/interrupt`]);
  });
});

describe("EngineRunner.rewindSession", () => {
  /** A session with two turns, as the engine holds it. */
  async function twice() {
    const f = fakeHub();
    for (const [n, over] of [[1, {}], [2, { newSessionId: undefined, resume: "sess-1" }]] as const) {
      const turn = f.runner.startTurn(main({ ...over, promptId: promptIdOf(`m${n}`) }));
      await until(() => f.posted().length === n);
      (await f.turnOf("sess-1")).succeed();
      await turn.done;
    }
    const engineId = f.sessions.get("sess-1")!.engineId;
    const messages = () => f.engineSessions.get(engineId)!.messages;
    f.requests.length = 0;
    return { f, engineId, messages };
  }
  const changes = (f: ReturnType<typeof fakeHub>) => f.requests.filter((request) => request.method !== "GET");

  it("cuts the session at the message and answers with the same session", async () => {
    const { f, messages } = await twice();
    expect(await f.runner.rewindSession("sess-1", promptIdOf("m2"))).toEqual({ sessionId: "sess-1", cut: true });
    expect(messages()).toHaveLength(1);
    expect(f.sessions.sent("sess-1", promptIdOf("m2"))).toEqual([]);
    expect(f.sessions.sent("sess-1", promptIdOf("m1"))).toHaveLength(1);
  });

  it("marks a session whose first prompt was rewound as empty, which begins again under its ID", async () => {
    const { f, engineId } = await twice();
    expect(await f.runner.rewindSession("sess-1", promptIdOf("m1"))).toEqual({ sessionId: "sess-1", cut: true, empty: true });
    expect(f.engineSessions.has(engineId)).toBe(false);
    expect(f.sessions.get("sess-1")!.engineId).not.toBe(engineId);
  });

  it("does not touch the session for an absent prompt, or when there is no session", async () => {
    const { f } = await twice();
    expect(await f.runner.rewindSession("sess-1", promptIdOf("never-read"))).toEqual({ sessionId: "sess-1", cut: false });
    expect(await f.runner.rewindSession("another", promptIdOf("m1"))).toEqual({ sessionId: "another", cut: false });
    expect(changes(f)).toEqual([]);
  });

  it("refuses, with nothing changed, when what would go holds a message the daemon did not send", async () => {
    const { f, messages } = await twice();
    messages().push({ id: "msg_someone_elses", type: "user" });
    await expect(f.runner.rewindSession("sess-1", promptIdOf("m2"))).rejects.toBeInstanceOf(RewindRefusedError);
    expect(changes(f)).toEqual([]);
    expect(messages()).toHaveLength(3);
  });

  it("does not look at what stays", async () => {
    const { f, messages } = await twice();
    messages().unshift({ id: "msg_someone_elses", type: "user" });
    expect(await f.runner.rewindSession("sess-1", promptIdOf("m2"))).toEqual({ sessionId: "sess-1", cut: true });
  });
});

describe("the text of a turn", () => {
  type Turn = { emit(type: string, data: Record<string, unknown>): void };
  const delta = (at: Turn, ordinal: number, text: string) => at.emit("session.text.delta", { assistantMessageID: "a", ordinal, delta: text });

  it("is streamed under the key its whole text repeats, one for each block of a reply", async () => {
    const f = fakeHub();
    const deltas: [string, string][] = [];
    const texts: [string, string | undefined][] = [];
    const turn = f.runner.startTurn(main({ onTextDelta: (key, text) => void deltas.push([key, text]), onText: (text, key) => void texts.push([text, key]) }));
    const at = await f.turnOf("sess-1");
    delta(at, 0, "Hel");
    delta(at, 0, "lo");
    at.emit("session.text.ended", { assistantMessageID: "a", ordinal: 0, text: "Hello" });
    delta(at, 1, "Bye");
    at.emit("session.text.ended", { assistantMessageID: "a", ordinal: 1, text: "Bye" });
    at.emit("session.step.ended", { assistantMessageID: "a" });
    at.succeed();
    await turn.done;
    expect(deltas).toEqual([["a:0", "Hel"], ["a:0", "lo"], ["a:1", "Bye"]]);
    expect(texts).toEqual([["Hello", "a:0"], ["Bye", "a:1"]]);
    expect(f.runner.stableKeys).toBe(true);
  });

  it("is never streamed for a worker", async () => {
    const f = fakeHub();
    const onTextDelta = vi.fn();
    const turn = f.runner.startTurn(worker({ onTextDelta }));
    const at = await f.turnOf("w-1");
    delta(at, 0, "x");
    at.succeed();
    await turn.done;
    expect(onTextDelta).not.toHaveBeenCalled();
  });
});

describe("what a turn did", () => {
  type Turn = { emit(type: string, data: Record<string, unknown>): void };
  const ran = (at: Turn, id: string, name: string, input: object) => {
    at.emit("session.tool.input.started", { id, name });
    at.emit("session.tool.called", { id, input });
  };

  async function turned(events: (at: Turn) => void) {
    const f = fakeHub();
    const turn = f.runner.startTurn(worker());
    const at = await f.turnOf("w-1");
    events(at);
    at.succeed();
    return (await turn.done).activity;
  }

  it("is empty when nothing happened", async () => {
    expect(await turned(() => undefined)).toEqual({ files: [], commands: [] });
  });

  it("leaves out a command the lock refused, and keeps one that merely failed", async () => {
    const activity = await turned((at) => {
      ran(at, "1", "shell", { command: "touch a.txt" });
      at.emit("session.tool.failed", { id: "1", error: { message: "Refused: `touch` is not on the approved list." } });
      ran(at, "2", "shell", { command: "cat missing.txt" });
      at.emit("session.tool.failed", { id: "2", error: { message: "cat: missing.txt: No such file or directory" } });
      ran(at, "3", "read", { path: "/x" });
    });
    expect(activity).toEqual({ files: [], commands: ["cat missing.txt"] });
  });

  it("counts the lines of each file's edits, a new file's all, and leaves out an edit that failed", async () => {
    const activity = await turned((at) => {
      ran(at, "1", "edit", { path: "/workspace/worktrees/w1/src/a.ts", oldString: "old", newString: "new\nmore" });
      ran(at, "2", "edit", { path: "/workspace/worktrees/w1/src/a.ts", oldString: "new", newString: "two" });
      ran(at, "3", "write", { path: "/tmp/x.txt", content: "one\ntwo\nthree\n" });
      ran(at, "4", "write", { path: "/workspace/worktrees/w1/b", content: "x" });
      at.emit("session.tool.failed", { id: "4", error: { message: "disk full" } });
    });
    expect(activity!.files).toEqual([
      { path: "src/a.ts", added: 3, removed: 2 },
      { path: "/tmp/x.txt", added: 3, removed: 0 },
    ]);
  });
});

describe("a refused sign-in", () => {
  /** The words Claude Code fails with, as recorded from it. */
  const words = (file: string): string => JSON.parse(readFileSync(new URL(`../fixtures/claude-login/${file}`, import.meta.url), "utf8").trim().split("\n").at(-1)!).result;
  const FILES = ["auth-error-not-logged-in.jsonl", "auth-error-expired.jsonl"];

  async function failed(error: { type: string; message: string; status?: number }, o: { onAuthError?: () => "again" | undefined; role?: "main" | "worker" } = {}) {
    const f = fakeHub({ model: CLAUDE, options: { onAuthError: o.onAuthError } });
    const texts: string[] = [];
    const onText = (text: string) => void texts.push(text);
    const req = o.role === "worker" ? worker({ onText }) : main({ onText });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const turn = f.runner.startTurn(req);
    (await f.turnOf(req.newSessionId!)).fail(error);
    const result = await turn.done;
    log.mockRestore();
    return { result, texts };
  }

  it.each(FILES)("is told to the daemon, in a main turn and a worker's (%s)", async (file) => {
    for (const role of ["main", "worker"] as const) {
      const onAuthError = vi.fn(() => undefined);
      await failed({ type: "unknown", message: words(file) }, { onAuthError, role });
      expect(onAuthError).toHaveBeenCalledTimes(1);
    }
  });

  it("is not a failure of the turn's when it is being put right, and nothing is said", async () => {
    const { result, texts } = await failed({ type: "provider.auth", message: "no" }, { onAuthError: () => "again" });
    expect(result).toMatchObject({ ok: false, interrupted: true });
    expect(texts).toEqual([]);
  });

  it.each(FILES)("is replaced by what the user can do where nothing can be, once (%s)", async (file) => {
    for (const role of ["main", "worker"] as const) {
      const { result, texts } = await failed({ type: "unknown", message: words(file) }, { role });
      expect(result).toMatchObject({ ok: false });
      expect(result.interrupted).toBeUndefined();
      expect(texts).toEqual([DEAD_TOKEN_MESSAGE]);
    }
  });

  it("is not taken from another failure, and a good turn says nothing of it", async () => {
    const onAuthError = vi.fn(() => undefined);
    const { texts } = await failed({ type: "unknown", message: "Overloaded" }, { onAuthError });
    expect(texts).toEqual([]);
    const f = fakeHub({ model: CLAUDE, options: { onAuthError } });
    const turn = f.runner.startTurn(main());
    (await f.turnOf("sess-1")).succeed();
    expect(await turn.done).toMatchObject({ ok: true });
    expect(onAuthError).not.toHaveBeenCalled();
  });
});
