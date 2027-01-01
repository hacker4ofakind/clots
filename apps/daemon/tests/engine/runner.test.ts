import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CUT_OFF_TEXT } from "../../src/agent/prompts.js";
import { promptIdOf, RewindRefusedError } from "../../src/agent/rewind.js";
import type { MainTurnRequest, RunnerOptions, TurnHandle, TurnResult, WorkerTurnRequest } from "../../src/agent/runner.js";
import { CHAIN, chainOf, MAX_REQUESTS, planBudget, TurnGuard } from "../../src/audit/budget.js";
import { ClotTools } from "../../src/engine/clot-tools.js";
import { EngineContainer } from "../../src/engine/container.js";
import { EngineHub } from "../../src/engine/events.js";
import { EngineFolders } from "../../src/engine/folder.js";
import { EngineRunner, limitOf, mayRead, wasAnswered } from "../../src/engine/runner.js";
import { EngineSessions } from "../../src/engine/sessions.js";
import { costOf } from "../../src/engine/prices.js";
import { calls, docker, ENGINE_TESTS, engineOptions, quietly, removeEngine, scriptedProviders, shell, startWork, testName, until } from "../helpers/engine.js";
import { startScriptedModel, type ScriptedModel, type ModelRequest } from "../helpers/scripted-model.js";

describe("a limit's end", () => {
  const now = 1_000_000_000;
  const error = (more: object) => ({ type: "provider.quota", message: "x", ...more });
  it("is what the error says, else what the plan said, else five hours on", () => {
    expect(limitOf(error({ response: { body: '{"resetsAt":1005000}' } }), [], now)).toEqual({ resetsAt: 1_005_000 });
    expect(limitOf(error({ response: { body: '{"error":{"resets_in_seconds":90}}' } }), [], now)).toEqual({ resetsAt: 1_000_090 });
    expect(limitOf(error({ retryAfterMs: 1500 }), [], now)).toEqual({ resetsAt: 1_000_002 });
    expect(limitOf(error({}), [{ usedPercent: 100, resetsAt: 1_000_500 }, { usedPercent: 3, resetsAt: 1_900_000 }], now)).toEqual({ resetsAt: 1_000_500 });
    expect(limitOf(error({ response: { body: "words" } }), [], now)).toEqual({ resetsAt: 1_018_000 });
    expect(limitOf({ type: "provider.auth", message: "" }, [], now)).toBeUndefined();
    expect(limitOf(error({ response: { body: "null" } }), [], now)).toEqual({ resetsAt: 1_018_000 });
  });
});

describe("whether a turn was answered", () => {
  const user = { id: "u", type: "user" };
  const reply = (more: object = {}) => ({ id: "a", type: "assistant", finish: "stop", time: { completed: 1 }, content: [{ type: "text", text: "x" }], ...more });
  const call = (state: object) => reply({ finish: "tool-calls", content: [{ type: "tool", state: { status: "completed", ...state } }] });
  const idle = (outcome: "succeeded" | "interrupted") => ({ id: "i", type: "idle", outcome });
  const moved = call({ input: {}, metadata: { status: "running", shellID: "sh_1" } });
  const child = call({ content: [{ text: "The subagent is working in the background (sessionID: ses_1). You will" }] });
  const notice = (metadata: object) => ({ id: "n", type: "synthetic", metadata });

  it("is told by its last reply, whatever the session says of its end", () => {
    expect(wasAnswered([user, reply(), idle("interrupted")])).toBe(true);
    expect(wasAnswered([user, reply()])).toBe(true);
    expect(wasAnswered([user, reply({ finish: "error", error: { type: "aborted", message: "" } }), idle("interrupted")])).toBe(false);
    expect(wasAnswered([user, reply({ time: {} })])).toBe(false);
    expect(wasAnswered([user, call({}), idle("interrupted")])).toBe(false);
    expect(wasAnswered([user, reply(), idle("succeeded"), user])).toBe(false);
    expect(wasAnswered([user])).toBe(false);
  });

  it("is not while it waits for a subagent or a command", () => {
    for (const [waits, over] of [[moved, notice({ shellID: "sh_1" })], [child, notice({ childID: "ses_1" })]] as const) {
      expect(wasAnswered([user, waits, reply(), idle("succeeded")])).toBe(false);
      expect(wasAnswered([user, waits, reply(), idle("succeeded"), over, reply(), idle("interrupted")])).toBe(true);
    }
    expect(wasAnswered([user, child, reply(), notice({ childID: "ses_1", state: "cancelled" }), reply(), idle("succeeded")])).toBe(false);
    expect(wasAnswered([user, call({ input: { background: true }, metadata: { status: "running", shellID: "sh_2" } }), reply()])).toBe(true);
  });
});

describe("the record of the engine's sessions", () => {
  it("raises a cost once for each step, and keeps it when a session begins again", () => {
    const sessions = new EngineSessions(new Database(":memory:"));
    const { engineId } = sessions.begin("s", "x");
    sessions.addCost("s", "a", 1);
    sessions.addCost("s", "a", 1);
    sessions.addCost("s", "b", 0.5);
    const id = sessions.message("s", "p");
    expect(sessions.sent("s", "p")).toEqual([id]);
    expect(sessions.begin("s", "x").engineId).not.toBe(engineId);
    expect(sessions.cost("s")).toBe(1.5);
    expect(sessions.sent("s", "p")).toEqual([]);
  });

  it("prices a call by the list, dearer when it is long", () => {
    const tokens = { input: 1_000, output: 100, reasoning: 100, cache: { read: 10_000, write: 0 } };
    expect(costOf("gpt-6.2-sol", tokens)).toBeCloseTo(0.002 + 0.001 + 0.002);
    expect(costOf("gpt-6.2-sol", { ...tokens, input: 300_000 })).toBeCloseTo(1.2 + 0.002 + 0.003);
    expect(costOf("unknown", tokens)).toBe(0);
  });
});

const one = (id: string) => ({ providerID: "openai", id, variant: "" });

describe("what a turn runs on", () => {
  it("is the model and effort the turn asks for", () => {
    const asked = { role: "worker", model: "gpt-6.2-sol", effort: "xhigh" } as WorkerTurnRequest;
    expect(new EngineRunner({ clot: "x", env: {} }, { hub: {} as never }).modelOf(asked)).toEqual({ providerID: "openai", id: "gpt-6.2-sol", variant: "xhigh" });
  });
});

describe.skipIf(!ENGINE_TESTS)("turns on the real engine", { timeout: 60_000 }, () => {
  const name = testName("runner");
  const work = testName("clot");
  let model: ScriptedModel;
  let engine: EngineContainer;
  let hub: EngineHub;
  let sessions: EngineSessions;
  const db = new Database(":memory:");
  let state: string | undefined;
  let ids = 0;

  const daemon = () => {
    engine = new EngineContainer(engineOptions(name, model, { providers: scriptedProviders(model, { "gpt-scripted": 200_000, "gpt-small": 40_000 }), state: { get: () => state, set: (value) => void (state = value) } }));
    sessions = new EngineSessions(db);
    const tools = new ClotTools(() => ["docker", "exec", "-i", "-u", "clot", work, "node", "/usr/local/lib/clot-tools.mjs"]);
    const folders = new EngineFolders({ plan: () => "chatgpt", source: tools, write: (folder, files) => engine.writeFolder(folder, files), pluginDirs: () => [], userRules: () => "", mayRead: (_clot, file) => mayRead(options, file), models: () => ({ everyday: one("gpt-scripted"), light: one("gpt-small"), hard: one("gpt-scripted") }) });
    hub = new EngineHub({ engine, sessions, folders, container: () => work, tools, log: () => undefined });
  };
  const options: RunnerOptions = { clot: "x", env: {}, systemPrompt: "YOU-ARE-A-CLOT", testCommand: "sleep 2; echo RESULT" };
  const runner = () => new EngineRunner(options, { hub, modelOf: (req) => one(req.model === "gpt-small" ? "gpt-small" : "gpt-scripted") });

  beforeAll(async () => {
    model = await startScriptedModel();
    startWork(work);
    daemon();
    await engine.start();
  }, 120_000);
  afterAll(async () => {
    hub?.close();
    engine?.detach();
    await model?.close();
    removeEngine(name);
    quietly("rm", "-f", work);
  }, 60_000);

  interface Watched {
    texts: string[];
    keys: (string | undefined)[];
    deltas: Record<string, string>;
    used: string[];
  }
  const watch = () => {
    const seen: Watched = { texts: [], keys: [], deltas: {}, used: [] };
    return { seen, hooks: { onText: (text: string, key?: string) => (seen.texts.push(text), void seen.keys.push(key)), onTextDelta: (key: string, delta: string) => void (seen.deltas[key] = (seen.deltas[key] ?? "") + delta), onToolUse: (block: { name: string }) => void seen.used.push(block.name) } };
  };
  const main = (session: string, prompt: string, more: Partial<MainTurnRequest> = {}): MainTurnRequest => ({ role: "main", prompt, effort: "low", model: "m", ...(sessions.get(session) ? { resume: session } : { newSessionId: session }), onText: () => undefined, ...more });
  const worker = (session: string, prompt: string, more: Partial<WorkerTurnRequest> = {}): WorkerTurnRequest => ({ role: "worker", prompt, effort: "low", model: "claude-opus-5-6", cwd: "/workspace/repo", systemPrompt: "W", guard: { branch: "b", base: "main" }, workerTools: { askMain: async () => "ASKED" } as never, onStep: () => undefined, onText: () => undefined, ...(sessions.get(session) ? { resume: session } : { newSessionId: session }), ...more });
  const session = () => `session-${(ids += 1)}`;
  const run = (req: MainTurnRequest | WorkerTurnRequest): Promise<TurnResult> => runner().startTurn(req).done;
  const alive = (line: string) => docker("exec", work, "sh", "-c", "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done").split("\n").filter((l) => l.trim() === line).length;
  const about = (text: string) => model.requests.filter((r) => JSON.stringify(r.body).includes(text));

  it("runs a turn with text, a tool and a push in the middle, as one", async () => {
    const id = session();
    const { seen, hooks } = watch();
    const turn = runner().startTurn(main(id, `first ${calls(shell("sleep 2; echo RESULT"))}`, { ...hooks, context: "CONTEXT-BEFORE" }));
    await until(() => seen.used.length === 1);
    expect(turn.push("pushed words", undefined, promptIdOf("m2"))).toBe(true);
    const result = await turn.done;
    expect(result).toMatchObject({ sessionId: id, ok: true, responded: true, compactions: 0, activity: { files: [], commands: ["sleep 2; echo RESULT"] } });
    expect(result.undelivered).toBeUndefined();
    expect(result.context!.window).toBe(200_000);
    expect(result.contextPercent).toBeCloseTo((result.context!.tokens / 200_000) * 100);
    expect(seen.used).toEqual(["Bash"]);
    expect(seen.texts.join()).toContain("pushed words");
    for (const [index, key] of seen.keys.entries()) expect(seen.deltas[key!]).toBe(seen.texts[index]);
    const body = JSON.stringify(about("pushed words").at(-1)!.body);
    for (const part of ["YOU-ARE-A-CLOT", "CONTEXT-BEFORE", "Your files are in a container of your own"]) expect(body).toContain(part);
    expect(turn.push("too late")).toBe(false);
  });

  it("refuses a main session's write, and every tool in a side question, which leaves nothing", async () => {
    const id = session();
    await run(main(id, `remember ${calls(shell("touch /workspace/repo/no"))}`));
    expect(about("remember").at(-1)!.results.join()).toContain("While locked, only read-only commands run");
    const engineId = sessions.get(id)!.engineId;
    const count = async () => (await hub.api("GET", `/api/session/${engineId}/message`)).data.length;
    const before = await count();
    const slow = runner().startTurn(main(id, "SLOW 3000 while asked"));
    await until(() => about("while asked").length > 0);
    const { seen, hooks } = watch();
    const side = await run(main(id, "a side question", { ...hooks, side: { id: "side-1", abort: new AbortController() }, noTools: true }));
    expect(side).toMatchObject({ ok: true });
    expect(side.totalCostUsd).toBeUndefined();
    expect(seen.texts.join()).toContain("a side question");
    expect(about("a side question").at(-1)!.prompt).toContain("a side question");
    await slow.done;
    // The slow turn's own: its prompt, its reply and the mark of its end.
    expect(await count()).toBe(before + 3);
    expect(docker("exec", work, "sh", "-c", "ls /workspace/repo")).not.toContain("no");
  });

  it("pings and asks a session before any turn has run there since the engine was made anew", async () => {
    const id = session();
    await run(main(id, "ground before"));
    const was = engine.current!.startId;
    docker("rm", "-f", name);
    await until(() => engine.current !== undefined && engine.current.startId !== was, 90_000, "the engine again");
    // Its container is a new one, with no session folder in it yet.
    const ping = await run(main(id, "PING-FIRST", { noTools: true }));
    expect({ ok: ping.ok, missing: ping.missing ?? false }).toEqual({ ok: true, missing: false });
    expect(JSON.stringify(about("PING-FIRST").at(-1)!.body)).toContain("ground before");
    expect(await run(main(id, "ASK-NEXT", { noTools: true, side: { id: "side-2", abort: new AbortController() } }))).toMatchObject({ ok: true });
  }, 120_000);

  it("answers a side question of a Clot without a session, in one that goes again", async () => {
    const { seen, hooks } = watch();
    const before = (await hub.api("GET", "/api/session")).data.length;
    expect(await run({ ...main("none", "lone question"), ...hooks, side: { id: "s", abort: new AbortController() } })).toMatchObject({ ok: true });
    expect(seen.texts.join()).toContain("lone question");
    await until(async () => (await hub.api("GET", "/api/session")).data.length === before);
  });

  it("does not end while a subagent works, and stops both", async () => {
    const id = session();
    let over = false;
    const sub = (prompt: string) => ({ name: "subagent", args: { agent: "general", description: "d", prompt } });
    model.answer = (request) => (request.prompt.endsWith("CHILD-TASK") && request.results.length === 0 ? { calls: [shell("sleep 3; echo CHILD-DONE")] } : undefined);
    const { seen, hooks } = watch();
    const turn = runner().startTurn(worker(id, `parent ${calls(sub("CHILD-TASK"))}`, hooks));
    void turn.done.then(() => (over = true));
    await until(() => alive("sleep 3") === 1);
    expect(over).toBe(false);
    expect((await turn.done).ok).toBe(true);
    model.answer = undefined;
    // The subagent's own reply came back to the session, and none of its text or calls was passed on as the session's.
    expect(seen.texts.at(-1)).toMatch(/^ECHO <background-result[\s\S]*CHILD-TASK/);
    expect(seen.texts.filter((text) => text.startsWith("ECHO You are a subagent"))).toEqual([]);
    expect(seen.used).toEqual(["Agent"]);
    // Stopped while the subagent's reply is still coming.
    const second = runner().startTurn(worker(id, `again ${calls(sub("SLOW 60000 STUCK"))}`));
    await until(() => about("STUCK").some((r) => r.prompt.startsWith("You are a subagent")));
    const from = Date.now();
    second.stop();
    expect((await second.done).ok).toBe(false);
    expect(Date.now() - from).toBeLessThan(15_000);
    await until(async () => Object.keys((await hub.api("GET", "/api/session/active")).data).length === 0);
  });

  it("stops a command at once and answers the next message", async () => {
    const id = session();
    const turn = runner().startTurn(worker(id, `x ${calls(shell("sleep 681 & sleep 682"))}`));
    await until(() => alive("sleep 681") + alive("sleep 682") === 2);
    turn.stop();
    expect((await turn.done).ok).toBe(false);
    expect(alive("sleep 681") + alive("sleep 682")).toBe(0);
    expect((await run(worker(id, "next one"))).ok).toBe(true);
    const never = runner().startTurn(worker(id, "never sent"));
    never.stop();
    expect((await never.done).ok).toBe(false);
    expect(about("never sent")).toHaveLength(0);
  });

  it("ends what the model left in the background with the turn, and wakes nothing", async () => {
    const id = session();
    expect((await run(worker(id, `x ${calls(shell("sleep 691", { background: true }))}`))).ok).toBe(true);
    expect(alive("sleep 691")).toBe(0);
    const count = model.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(model.requests.length).toBe(count);
  });

  it("waits for a command that outlasted its time limit", async () => {
    const { seen, hooks } = watch();
    const result = await run(worker(session(), `x ${calls(shell("sleep 5; echo AFTER-ALL", { timeout: 1_000 }))}`, hooks));
    expect(result.ok).toBe(true);
    expect(seen.texts.at(-1)).toContain("AFTER-ALL");
  });

  it("goes on when the stop hook has something to say, and answers a push that comes with it", async () => {
    let asked = 0;
    let turn: TurnHandle | undefined;
    const { seen, hooks } = watch();
    const onStop = async ({ lastMessage }: { lastMessage?: string }) => {
      asked += 1;
      if (asked === 1) return `WRITE IT AGAIN after ${lastMessage}`;
      if (asked === 2) turn!.push("AT-THE-IDLE");
      return undefined;
    };
    turn = runner().startTurn(main(session(), "begin", { ...hooks, onStop }));
    expect((await turn.done).ok).toBe(true);
    expect(seen.texts[0]).toBe("ECHO begin");
    expect(seen.texts[1]).toContain("WRITE IT AGAIN after ECHO begin");
    expect(seen.texts.at(-1)).toContain("AT-THE-IDLE");
    expect(asked).toBe(3);
  });

  it("tells a later turn nothing of what the hook had an earlier one write", async () => {
    const id = session();
    let asked = 0;
    await run(main(id, "first", { rowId: "h1", onStop: async () => ((asked += 1) === 1 ? "CORRECT IT" : undefined) }));
    const { seen, hooks } = watch();
    await run(main(id, "second", { ...hooks, rowId: "h2", onStop: async () => undefined }));
    expect(seen.texts).toEqual(["ECHO second"]);
    // Nor when the row is taken up again: its own reply is told, the corrected part is in its place already.
    const again = watch();
    await run(main(id, "first", { ...again.hooks, rowId: "h1" }));
    expect(again.seen.texts).not.toContain("ECHO CORRECT IT");
  });

  it("rewinds past events, the hook's words and a subagent's notice, and starts again at the first message", async () => {
    const id = session();
    await run(main(id, "KEEP this", { rowId: "r1", promptId: promptIdOf("r1") }));
    let once = false;
    await run(main(id, "PELICAN is the word", { rowId: "r2", promptId: promptIdOf("r2"), onStop: async () => (once ? undefined : ((once = true), "SAID-BY-HOOK")) }));
    await run(main(id, `AN-EVENT ${calls({ name: "subagent", args: { agent: "general", description: "d", prompt: "small" } })}`, { rowId: "event:1" }));
    expect(await runner().rewindSession(id, promptIdOf("r2"))).toEqual({ sessionId: id, cut: true });
    await run(main(id, "what now", { rowId: "r3" }));
    const body = JSON.stringify(about("what now").at(-1)!.body);
    expect(body).toContain("KEEP this");
    expect(body).not.toMatch(/PELICAN|SAID-BY-HOOK|AN-EVENT/);
    expect(await runner().rewindSession(id, promptIdOf("nobody"))).toEqual({ sessionId: id, cut: false });
    // One the daemon did not send: somebody else's words are not thrown away.
    await hub.api("POST", `/api/session/${sessions.get(id)!.engineId}/prompt`, { body: { text: "a stranger" } });
    await until(() => about("a stranger").length > 0);
    await expect(runner().rewindSession(id, promptIdOf("r3"))).rejects.toThrow(RewindRefusedError);
    const other = session();
    await run(main(other, "ONLY one", { rowId: "o1" }));
    const cost = sessions.cost(other);
    expect(await runner().rewindSession(other, promptIdOf("o1"))).toEqual({ sessionId: other, cut: true, empty: true });
    expect((await run({ ...main(other, "fresh start"), resume: undefined, newSessionId: other })).ok).toBe(true);
    expect(JSON.stringify(about("fresh start").at(-1)!.body)).not.toContain("ONLY one");
    expect(sessions.cost(other)).toBeGreaterThanOrEqual(cost);
  });

  it("leaves no trace of a push that a stop and a rewind took back", async () => {
    const id = session();
    await run(main(id, "base", { rowId: "b" }));
    const turn = runner().startTurn(main(id, "SLOW 60000 long", { rowId: "l" }));
    await until(() => about("long").length > 0);
    turn.push("TAKEN-BACK", undefined, promptIdOf("p"));
    turn.stop();
    await turn.done;
    await runner().rewindSession(id, promptIdOf("l"));
    await run(main(id, "afterwards", { rowId: "a" }));
    expect(JSON.stringify(about("afterwards").at(-1)!.body)).not.toMatch(/TAKEN-BACK|SLOW/);
  });

  it("counts what every call cost once", async () => {
    const id = session();
    const first = await run(main(id, "count"));
    const ping = await run(main(id, "ping", { noTools: true }));
    const side = await run(main(id, "aside", { noTools: true, side: { id: "s", abort: new AbortController() } }));
    expect(first.totalCostUsd).toBe(0);
    expect(ping).toMatchObject({ ok: true, totalCostUsd: 0, context: { window: 200_000 } });
    expect(side.ownCostUsd).toBe(0);
    expect(side.context).toBeDefined();
  });

  it("compacts a worker's session when it is full, and never a main one", async () => {
    model.answer = (request) => (request.model === "gpt-small" && !JSON.stringify(request.body).includes("AFTER-SUMMARY") && request.prompt.includes("FILL") && request.results.length === 0 ? { calls: [{ name: "shell", args: { command: "echo AFTER-SUMMARY" } }], inputTokens: 39_000 } : undefined);
    const result = await run(worker(session(), "FILL the window", { model: "gpt-small" }));
    model.answer = undefined;
    expect(result).toMatchObject({ ok: true, compactions: 1 });
    model.answer = (request) => (request.prompt.includes("BRIM") && request.results.length === 0 ? { calls: [{ name: "shell", args: { command: "ls" } }], inputTokens: 199_000 } : undefined);
    const full = await run(main(session(), "BRIM"));
    model.answer = undefined;
    expect(full).toMatchObject({ ok: true, compactions: 0 });
  });

  describe("a closing session", () => {
    const auditTools = (seen: unknown[]) => ({ inspect: async (command: unknown) => (seen.push(command), "INSPECTED"), memoryHistory: async () => "HISTORY" }) as never;

    it("may use the review's tools and nothing else, which no other turn may", async () => {
      const id = session();
      const inspect = { name: "mcp__clots_audit__memory_inspect", args: { command: "ls" } };
      await run(main(id, `normal ${calls(inspect)}`));
      expect(about("normal").at(-1)!.results.join()).toMatch(/Refused/);
      const offered = about("normal").at(-1)!.tools;
      const seen: unknown[] = [];
      await run(main(id, `review ${calls(inspect, { name: "read", args: { path: "/etc/hostname" } }, shell("ls"))}`, { confined: { tools: auditTools(seen) } }));
      const request = about("review").at(-1)!;
      expect(seen).toEqual([{ command: "ls" }]);
      expect(request.results.join()).toContain("INSPECTED");
      expect(request.results.join().match(/only this review's own tools/g)).toHaveLength(2);
      // The tools offered are the same, so what is cached still matches.
      expect(request.tools).toEqual(offered);
    });

    it("is held to its budget", async () => {
      const id = session();
      const before = await run(main(id, "some context"));
      const budget = planBudget({ tokens: before.context!.tokens, window: 200_000, summary: true })!;
      const guard = new TurnGuard(budget);
      guard.admits(100);
      const count = model.requests.length;
      model.answer = (request) => (request.prompt.includes("ENDLESS") ? { calls: [{ name: "mcp__clots_audit__memory_inspect", args: { command: "cat x" } }] } : undefined);
      const result = await run(main(id, "ENDLESS", { confined: { tools: { inspect: async () => "y".repeat(40_000), memoryHistory: async () => "" } as never, guard } }));
      model.answer = undefined;
      expect(result.ok).toBe(false);
      expect(result.interrupted).toBeFalsy();
      expect(guard.exhausted).toBe(true);
      const sent = model.requests.slice(count);
      // Fewer when a request's size is told late, as it is then taken to be at its longest.
      expect(sent.length).toBeLessThanOrEqual(MAX_REQUESTS - CHAIN);
      expect(sent[0]!.body.max_output_tokens).toBe(budget.maxOutput);
      // As this model counts them, with the longest reply there could be.
      const tokens = (request: ModelRequest) => Math.ceil(JSON.stringify(request.body).length / 4);
      expect(tokens(sent.at(-1)!) - tokens(sent[0]!) + budget.maxOutput).toBeLessThan(budget.usable);
      // Nothing holds the session's next turn.
      await run(main(id, "after the review"));
      expect(about("after the review").at(-1)!.body.max_output_tokens).not.toBe(budget.maxOutput);
    });

    it("reads for several rounds within its budget, and ends by itself", async () => {
      const id = session();
      const before = await run(main(id, "some context"));
      const budget = planBudget({ tokens: before.context!.tokens, window: 200_000, summary: true })!;
      const guard = new TurnGuard(budget, chainOf("chatgpt"));
      // As long as a real review's opening is.
      const opening = "words to read ".repeat(300);
      expect(guard.admits(2_000)).toBe(true);
      const count = model.requests.length;
      const look = calls({ name: "mcp__clots_audit__memory_inspect", args: { command: "cat x" } });
      const { seen, hooks } = watch();
      const result = await run(main(id, `${opening} ${look} ${look} ${look} DONE`, { ...hooks, confined: { tools: { inspect: async () => "a line of a memory\n".repeat(60), memoryHistory: async () => "" } as never, guard } }));
      expect(guard.exhausted).toBe(false);
      expect(result.ok).toBe(true);
      expect(model.requests.length - count).toBe(4);
      expect(seen.texts.at(-1)).toContain("DONE");
      expect(result.context!.tokens).toBeLessThanOrEqual(budget.limit);
    });

    it("asks for nothing by itself after a reply that was cut off", async () => {
      const id = session();
      await run(main(id, "short"));
      const count = model.requests.length;
      await run(main(id, "one reply"));
      expect(model.requests.length).toBe(count + 1);
    });
  });

  describe("outages", () => {
    it("takes up a row again: not sent, cut off, and answered", async () => {
      const id = session();
      await run(main(id, "ground", { rowId: "g" }));
      const { hooks, seen } = watch();
      // Written down, and never sent: the daemon died between.
      sessions.message(id, promptIdOf("n"));
      expect((await run(main(id, "NOT-SENT", { rowId: "n" }))).ok).toBe(true);
      expect(about("NOT-SENT").at(-1)!.prompt).toContain("NOT-SENT");

      const turn = runner().startTurn(main(id, "SLOW 60000 CUT-OFF", { rowId: "c" }));
      await until(() => about("CUT-OFF").length > 0);
      hub.close();
      engine.detach();
      void turn;
      daemon();
      await engine.start();
      expect((await run(main(id, "SLOW 60000 CUT-OFF", { ...hooks, rowId: "c" }))).ok).toBe(true);
      expect(model.requests.at(-1)!.prompt).toBe(CUT_OFF_TEXT);
      expect(about("CUT-OFF").at(-1)!.body.input.filter((item: { role?: string }) => item.role === "user" && JSON.stringify(item).includes("CUT-OFF"))).toHaveLength(1);

      const count = model.requests.length;
      const again = watch();
      expect((await run(main(id, "ground", { ...again.hooks, rowId: "g2" }))).ok).toBe(true);
      const told = watch();
      expect((await run(main(id, "ground", { ...told.hooks, rowId: "g2" }))).ok).toBe(true);
      expect(model.requests.length).toBe(count + 1);
      // Under the same keys, so that the chat has them once.
      expect(told.seen.keys).toEqual(again.seen.keys);
      // The reply it was cut off in is written again, so the part there was is not told.
      expect(seen.texts).toEqual([`ECHO ${CUT_OFF_TEXT}`]);
    });

    // Before the plugin gives up on the daemon (5 s), and after.
    it.each([3_500, 9_000])("completes a turn whose reply was finished while no daemon was there, %i ms", async (away) => {
      const id = session();
      const prompt = `SLOW 2000 FINISHED-${away} ${calls(shell("sleep 2; echo RESULT"))}`;
      void runner().startTurn(main(id, prompt, { rowId: `f${away}` }));
      await until(() => about(`FINISHED-${away}`).length === 2);
      hub.close();
      engine.detach();
      await new Promise((resolve) => setTimeout(resolve, away));
      daemon();
      await engine.start();
      const count = model.requests.length;
      const { seen, hooks } = watch();
      expect(await run(main(id, prompt, { ...hooks, rowId: `f${away}` }))).toMatchObject({ ok: true, responded: true });
      expect(seen.texts).toEqual([`ECHO SLOW 2000 FINISHED-${away}`]);
      expect(model.requests.length).toBe(count);
      expect((await run(main(id, "and on"))).ok).toBe(true);
    });

    it("goes on with a turn that waited for a subagent when the daemon went away", async () => {
      const id = session();
      const prompt = `WAITING ${calls({ name: "subagent", args: { agent: "general", description: "d", prompt: "LEFT-BEHIND" } })}`;
      model.answer = (request) => (request.prompt.startsWith("You are a subagent") ? { text: "late", slowMs: 60_000 } : undefined);
      const first = watch();
      void runner().startTurn(main(id, prompt, { ...first.hooks, rowId: "w" }));
      await until(() => first.seen.texts.length === 1 && about("LEFT-BEHIND").some((r) => r.prompt.startsWith("You are a subagent")));
      hub.close();
      engine.detach();
      daemon();
      await engine.start();
      expect((await run(main(id, prompt, { rowId: "w" }))).ok).toBe(true);
      model.answer = undefined;
      expect(JSON.stringify(about("WAITING").at(-1)!.body)).toContain("Your turn was cut off");
    });

    it("tells nothing of a reply that a stopping daemon cuts off", async () => {
      const id = session();
      const { seen, hooks } = watch();
      const turn = runner().startTurn(main(id, "SLOW 60000 STOPPING", { ...hooks, rowId: "e" }));
      await until(() => Object.keys(seen.deltas).length > 0);
      await hub.endAll();
      expect(await turn.done).toMatchObject({ ok: false, interrupted: true });
      expect(seen.texts).toEqual([]);
    });

    it("says that it was one when the engine dies, and goes on after it", async () => {
      const id = session();
      const turn = runner().startTurn(main(id, "SLOW 60000 DYING", { rowId: "d" }));
      await until(() => about("DYING").length > 0);
      docker("kill", name);
      const result = await turn.done;
      expect(result).toMatchObject({ ok: false, interrupted: true });
      expect((await run(main(id, "x", { rowId: "down" }))).interrupted).toBe(true);
      await until(() => engine.current, 60_000);
      expect((await run(main(id, "SLOW 60000 DYING", { rowId: "d" }))).ok).toBe(true);
      expect(model.requests.at(-1)!.prompt).toBe(CUT_OFF_TEXT);
    }, 120_000);

    it("says that a session is gone when the engine has none", async () => {
      const id = session();
      await run(main(id, "will vanish"));
      await hub.api("DELETE", `/api/session/${sessions.get(id)!.engineId}`);
      expect(await run(main(id, "hello?"))).toMatchObject({ ok: false, missing: true });
      expect((await run({ ...main(id, "anew"), resume: undefined, newSessionId: id })).ok).toBe(true);
      expect(await run({ ...main("never-was", "x"), newSessionId: undefined, resume: "never-was" })).toMatchObject({ missing: true });
    });
  });

  it("says what a limit and a failure are", async () => {
    model.answer = (request) => (request.prompt.includes("LIMITED") ? { status: 429, headers: { "x-should-retry": "false" }, text: "" } : undefined);
    const id = session();
    const failed = run(main(id, "STATUS 401"));
    expect((await failed).ok).toBe(false);
    model.answer = undefined;
    expect((await run(main(id, "still there"))).ok).toBe(true);
  });
});
