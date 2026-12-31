import Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { promptIdOf } from "../../src/agent/rewind.js";
import type { AgentRunner, TurnRequest, TurnResult } from "../../src/agent/runner.js";
import { Clot } from "../../src/clot.js";
import { loadConfig } from "../../src/config.js";
import { ClotTools } from "../../src/engine/clot-tools.js";
import { EnginePilot, refusal, TAKEN_CLOT, type EngineState } from "../../src/engine/pilot.js";
import { EngineSessions } from "../../src/engine/sessions.js";
import { DEFAULT_MODELS } from "../../src/models.js";
import { Store } from "../../src/store.js";
import { FakeConversation } from "../helpers/conversation.js";
import { docker, ENGINE_TESTS, engineOptions, quietly, removeEngine, scriptedProviders, shell, startWork, testName, until } from "../helpers/engine.js";
import { startScriptedModel, type ScriptedModel } from "../helpers/scripted-model.js";

const NO_FOLDERS = { pluginDirs: () => [], userRules: () => "", mayRead: async () => ({ ok: true as const }) };

describe("the Clot that tries the engine", () => {
  it("is named in the configuration, and is none by default", () => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN: "t", GITHUB_WEBHOOK_SECRET: "s", CLOT_GITHUB_TOKEN: "g" };
    const file = { timeZone: "UTC", image: "i", clots: [{ name: "x" }] };
    expect(loadConfig(file, env).engineTest).toBeNull();
    expect(loadConfig({ ...file, engineTest: { clot: "x" } }, env).engineTest).toEqual({ clot: "x" });
  });

  it("must be a new one, or one whose session is the engine's already", () => {
    const sessions = new EngineSessions(new Database(":memory:"));
    expect(refusal(undefined, sessions)).toBeUndefined();
    expect(refusal({ id: "s", started: false }, sessions)).toBeUndefined();
    expect(refusal({ id: "s", started: true }, sessions)).toBe(TAKEN_CLOT);
    sessions.begin("s", "x");
    expect(refusal({ id: "s", started: true }, sessions)).toBeUndefined();
  });

  it("does not hold its caller up, and says why it cannot start", async () => {
    const states: EngineState[] = [];
    const pilot = new EnginePilot({ clot: "x", models: () => DEFAULT_MODELS.chatgpt, sessions: new EngineSessions(new Database(":memory:")), container: { state: { get: () => undefined, set: () => undefined }, name: testName("none"), image: "clots-no-such-image:x" }, folders: NO_FOLDERS, onState: (state) => states.push(state), onReady: () => undefined, log: () => undefined, showAfterMs: 50 });
    const from = Date.now();
    pilot.start();
    expect(Date.now() - from).toBeLessThan(50);
    expect(pilot.ready()).toBe(false);
    await until(() => states.at(-1)?.state === "failed", 15_000);
    expect(states[0]).toEqual({ state: "restarting" });
    expect(states.at(-1)!.reason).toContain("the image clots-no-such-image:x is missing");
    await pilot.shutdown();
  }, 20_000);

  it("holds its turns after a refused sign-in, and tries again later", async () => {
    const states: EngineState[] = [];
    let readied = 0;
    const pilot = new EnginePilot({ clot: "x", models: () => DEFAULT_MODELS.chatgpt, sessions: new EngineSessions(new Database(":memory:")), container: { state: { get: () => undefined, set: () => undefined }, name: testName("none") }, folders: NO_FOLDERS, onState: (state) => states.push(state), onReady: () => void (readied += 1), log: () => undefined, signInRetryMs: 20 });
    const inner = pilot as unknown as { signedIn: boolean; signedOut(): void; engine: object; hub: { api(method: string, at: string): Promise<unknown>; heard(): Promise<void> } };
    const up = {};
    Object.defineProperty(inner.engine, "current", { get: () => up });
    inner.hub.api = async (_method: string, at: string) => (at === "/api/model" ? { data: [{ id: "gpt-6.3-astra", providerID: "openai" }] } : { data: { connections: [{ type: "credential", id: "one", method: "oauth" }] } });
    inner.hub.heard = async () => undefined;
    inner.signedIn = true;
    inner.signedOut();
    expect(pilot.ready()).toBe(false);
    expect(states.at(-1)).toEqual({ state: "signed-out" });
    await until(() => readied === 1);
    expect(pilot.ready()).toBe(true);
  });

  it("waits after a sign-out for a new sign-in, whatever is still listed, and goes on at once with one", async () => {
    const states: EngineState[] = [];
    let readied = 0;
    const pilot = new EnginePilot({ clot: "x", models: () => DEFAULT_MODELS.chatgpt, sessions: new EngineSessions(new Database(":memory:")), container: { state: { get: () => undefined, set: () => undefined }, name: testName("none") }, folders: NO_FOLDERS, onState: (state) => states.push(state), onReady: () => void (readied += 1), log: () => undefined });
    const inner = pilot as unknown as { signedIn: boolean; engine: object; hub: { api(method: string, at: string): Promise<unknown>; heard(): Promise<void> } };
    const up = {};
    let logins = ["one"];
    Object.defineProperty(inner.engine, "current", { get: () => up });
    inner.hub.heard = async () => undefined;
    inner.hub.api = async (method, at) => {
      if (at === "/api/model") return { data: [{ id: "gpt-6.3-astra", providerID: "openai" }] };
      if (method === "DELETE") logins = logins.filter((id) => !at.endsWith(id));
      return { data: { connections: logins.map((id) => ({ type: "credential", id, method: "oauth" })) } };
    };
    inner.signedIn = true;
    await pilot.signOut();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect([pilot.ready(), readied, logins]).toEqual([false, 0, []]);
    expect(states).toEqual([{ state: "signed-out" }]);
    logins = ["two"];
    await until(() => readied === 1);
    expect(states.at(-1)).toEqual({ state: "ready" });
    await pilot.shutdown();
  });

  it("is not made ready by a look that began before a sign-out", async () => {
    let readied = 0;
    const states: EngineState[] = [];
    const pilot = new EnginePilot({ clot: "x", models: () => DEFAULT_MODELS.chatgpt, sessions: new EngineSessions(new Database(":memory:")), container: { state: { get: () => undefined, set: () => undefined }, name: testName("none") }, folders: NO_FOLDERS, onState: (state) => states.push(state), onReady: () => void (readied += 1), log: () => undefined });
    const inner = pilot as unknown as { lookForSignIn(): Promise<void>; engine: object; hub: { api(method: string, at: string): Promise<unknown>; heard(): Promise<void> } };
    const up = {};
    let heard!: () => void;
    let logins = ["one"];
    Object.defineProperty(inner.engine, "current", { get: () => up });
    inner.hub.heard = () => new Promise((resolve) => (heard = resolve));
    inner.hub.api = async (method, at) => {
      if (at === "/api/model") return { data: [{ id: "gpt-6.3-astra", providerID: "openai" }] };
      if (method === "DELETE") logins = [];
      return { data: { connections: logins.map((id) => ({ type: "credential", id, method: "oauth" })) } };
    };
    const look = inner.lookForSignIn();
    await until(() => heard !== undefined);
    await pilot.signOut();
    heard();
    await look;
    expect([pilot.ready(), readied]).toEqual([false, 0]);
    expect(states).toEqual([{ state: "signed-out" }]);
    await pilot.shutdown();
  });

  it("is not made ready by an engine that comes up again during a sign-out", async () => {
    let readied = 0;
    const pilot = new EnginePilot({ clot: "x", models: () => DEFAULT_MODELS.chatgpt, sessions: new EngineSessions(new Database(":memory:")), container: { state: { get: () => undefined, set: () => undefined }, name: testName("none") }, folders: NO_FOLDERS, onState: () => undefined, onReady: () => void (readied += 1), log: () => undefined });
    const inner = pilot as unknown as { lookForSignIn(): Promise<void>; engine: object; hub: { api(method: string, at: string): Promise<unknown>; heard(): Promise<void> } };
    const up = {};
    let removed!: () => void;
    let logins = ["one"];
    Object.defineProperty(inner.engine, "current", { get: () => up });
    inner.hub.heard = async () => undefined;
    inner.hub.api = async (method, at) => {
      if (at === "/api/model") return { data: [{ id: "gpt-6.3-astra", providerID: "openai" }] };
      if (method === "DELETE") {
        await new Promise<void>((resolve) => (removed = resolve));
        logins = [];
      }
      return { data: { connections: logins.map((id) => ({ type: "credential", id, method: "oauth" })) } };
    };
    const out = pilot.signOut();
    await until(() => removed !== undefined);
    await inner.lookForSignIn();
    expect(readied).toBe(0);
    removed();
    await out;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect([pilot.ready(), readied]).toEqual([false, 0]);
    await pilot.shutdown();
  });

  it("keeps whose account it is and how much is used across a restart, and forgets both with a sign-out", async () => {
    let kept: string | undefined;
    const make = () => new EnginePilot({ clot: "x", models: () => DEFAULT_MODELS.chatgpt, sessions: new EngineSessions(new Database(":memory:")), container: { state: { get: () => undefined, set: () => undefined }, name: testName("none") }, account: { get: () => kept, set: (value) => void (kept = value) }, folders: NO_FOLDERS, onState: () => undefined, onReady: () => undefined, log: () => undefined });
    const pilot = make();
    const inner = pilot as unknown as { lookForSignIn(): Promise<void>; engine: { chatGptEmail(): Promise<string | undefined> }; hub: { api(method: string, at: string): Promise<unknown>; heard(): Promise<void>; readPlan(frame: string): void } };
    const up = {};
    Object.defineProperty(inner.engine, "current", { get: () => up });
    let logins = ["one"];
    inner.engine.chatGptEmail = async () => "owner@example.com";
    inner.hub.heard = async () => undefined;
    inner.hub.api = async (_method, at) => (at === "/api/model" ? { data: [{ id: "gpt-6.3-astra", providerID: "openai" }] } : { data: { connections: logins.map((id) => ({ type: "credential", id, method: "oauth" })) } });
    await inner.lookForSignIn();
    await until(() => pilot.email());
    const window = { usedPercent: 22, resetsAt: 4_000_000_000, minutes: 10_080 };
    inner.hub.readPlan(JSON.stringify({ rate_limits: { primary: { used_percent: 22, reset_at: window.resetsAt, window_minutes: 10_080 } } }));
    const after = make();
    expect([after.email(), after.hub.plan]).toEqual(["owner@example.com", [window]]);
    logins = [];
    await pilot.signOut();
    expect([pilot.email(), pilot.hub.plan, make().email()]).toEqual([undefined, [], undefined]);
    await pilot.shutdown();
  });

  it("is not signed in by an API key, and drops an email that comes after another sign-in", async () => {
    let connections: object[] = [{ type: "credential", id: "key", method: "key" }];
    let readied = 0;
    const emails: ((email: string) => void)[] = [];
    const pilot = new EnginePilot({ clot: "x", models: () => DEFAULT_MODELS.chatgpt, sessions: new EngineSessions(new Database(":memory:")), container: { state: { get: () => undefined, set: () => undefined }, name: testName("none") }, folders: NO_FOLDERS, onState: () => undefined, onReady: () => void (readied += 1), log: () => undefined });
    const inner = pilot as unknown as { lookForSignIn(): Promise<void>; engine: { chatGptEmail(): Promise<string> }; hub: { api(method: string, at: string): Promise<unknown>; heard(): Promise<void> } };
    const up = {};
    Object.defineProperty(inner.engine, "current", { get: () => up });
    inner.engine.chatGptEmail = () => new Promise((resolve) => void emails.push(resolve));
    inner.hub.heard = async () => undefined;
    inner.hub.api = async (_method, at) => (at === "/api/model" ? { data: [{ id: "gpt-6.3-astra", providerID: "openai" }] } : { data: { connections } });
    await inner.lookForSignIn();
    expect([pilot.ready(), readied]).toEqual([false, 0]);
    connections = [{ type: "credential", id: "one", method: "oauth" }];
    await inner.lookForSignIn();
    await inner.lookForSignIn();
    expect(pilot.ready()).toBe(true);
    emails[1]!("new@example.com");
    await until(() => pilot.email());
    emails[0]!("old@example.com");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pilot.email()).toBe("new@example.com");
    await pilot.shutdown();
  });

  it("does not call an image missing when Docker did not answer", async () => {
    const lines: string[] = [];
    const { PATH } = process.env;
    process.env.PATH = "";
    try {
      const pilot = new EnginePilot({ clot: "x", models: () => DEFAULT_MODELS.chatgpt, sessions: new EngineSessions(new Database(":memory:")), container: { state: { get: () => undefined, set: () => undefined }, name: testName("none"), log: (line) => lines.push(line) }, folders: NO_FOLDERS, onState: () => undefined, onReady: () => undefined });
      pilot.start();
      await until(() => lines.length > 0);
      await pilot.shutdown();
    } finally {
      process.env.PATH = PATH;
    }
    expect(lines[0]).toContain("it did not start");
    expect(lines[0]).not.toContain("is missing");
  });
});

/** A Clot over a runner whose turns the test decides. */
describe("a Clot whose runner has an outage", () => {
  let store: Store;
  let conv: FakeConversation;
  let results: Partial<TurnResult>[];
  let made: TurnRequest[];
  let held: boolean;
  let clot: Clot;
  let during: (() => void) | undefined;
  let ids = 0;
  const runner: AgentRunner = {
    stableKeys: true,
    startTurn(req) {
      made.push(req);
      const next = results.shift() ?? {};
      const done = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (next.ok !== false) req.onText("reply", "msg_1:0");
        during?.();
        return { sessionId: "", contextPercent: 5, ok: true, ...next };
      })();
      return { push: () => true, stop: () => undefined, done };
    },
  };
  const say = (id: string, text: string) => clot.onMessage({ id, text, at: new Date() });
  beforeEach(async () => {
    store = new Store(":memory:");
    conv = new FakeConversation();
    results = [];
    made = [];
    held = false;
    during = undefined;
    clot = new Clot({ name: "x", store, conv, runner, held: () => held, timeZone: "UTC", rolloverPercent: 65, now: () => new Date(), newId: () => `sess-${(ids += 1)}`, schedule: () => undefined });
    await clot.init();
  });

  it("keeps what was waiting, posts nothing, and goes on when it may", async () => {
    results = [{ ok: false, interrupted: true }];
    during = () => void ((held = true), (during = undefined));
    await say("m1", "one");
    await say("m2", "two");
    expect(made).toHaveLength(1);
    expect(conv.posts).toEqual([]);
    expect(store.pendingRows("x").map((row) => row.id)).toEqual(["m1", "m2"]);
    held = false;
    clot.kick();
    await until(() => store.pendingRows("x").length === 0);
    expect(made.map((req) => [req.role === "main" && req.rowId, req.prompt])).toEqual([["m1", "one"], ["m1", "one"], ["m2", "two"]]);
    // Said under one ID by both turns: the chat, which knows a message by it, has it once.
    expect(new Set(conv.posts.map((post) => post.id)).size).toBe(1);
  });

  it("starts again from its last messages when its session is gone, and says so once", async () => {
    store.conversation.add({ id: "old", clot: "x", sessionId: null, kind: "user", text: "PELICAN", createdAt: 1 });
    results = [{ ok: false, missing: true }];
    const before = store.activeSession("x")!.id;
    await say("m1", "one");
    await until(() => made.length === 2);
    expect(store.activeSession("x")!.id).not.toBe(before);
    expect(made[1]!.newSessionId).toBe(store.activeSession("x")!.id);
    expect(JSON.stringify(made[1])).toContain("User: PELICAN");
    expect(conv.posts.filter((post) => post.kind === "note").map((post) => post.text)).toEqual(["The record of my session was lost, so I'm starting a new one from our last messages. My files and memory are as they were."]);
  });

  it("runs a pushed message that never arrived as a turn of its own", async () => {
    results = [{ undelivered: [promptIdOf("m2")] }];
    let pushed: Promise<unknown> | undefined;
    during = () => void ((during = undefined), (pushed = say("m2", "pushed")));
    await say("m1", "one");
    await pushed;
    await until(() => made.length === 2);
    expect(made[1]!.prompt).toContain("pushed");
  });

  it("books what a side question cost by itself", async () => {
    const booked: object[] = [];
    clot = new Clot({ name: "x", store, conv, runner, timeZone: "UTC", rolloverPercent: 65, now: () => new Date(), newId: () => `sess-${(ids += 1)}`, schedule: () => undefined, spend: { book: async (a: object) => void booked.push(a), report: async () => "" } as never });
    results = [{ ownCostUsd: 0.25 }];
    await clot.side("a question");
    expect(booked).toEqual([{ clot: "x", who: "triage", total: 0.25 }]);
  });
});

describe.skipIf(!ENGINE_TESTS)("the test Clot on the real engine", { timeout: 120_000 }, () => {
  const name = testName("pilot");
  const work = testName("pilot-work");
  let model: ScriptedModel;
  let pilot: EnginePilot;
  let store: Store;
  let conv: FakeConversation;
  let clot: Clot;
  let runner: ReturnType<EnginePilot["runner"]>;
  const states: EngineState[] = [];
  let ids = 0;

  beforeAll(async () => {
    model = await startScriptedModel();
    startWork(work);
    store = new Store(":memory:");
    conv = new FakeConversation();
    pilot = new EnginePilot({
      clot: "x",
      sessions: store.engine,
      container: engineOptions(name, model, { providers: scriptedProviders(model, { "gpt-6.2-sol": 200_000 }), probeMs: 2_000 }),
      folders: NO_FOLDERS,
      models: () => DEFAULT_MODELS.chatgpt,
      modelOf: () => ({ providerID: "openai", id: "gpt-6.2-sol", variant: "" }),
      containerOf: () => work,
      tools: new ClotTools(() => ["docker", "exec", "-i", "-u", "clot", work, "node", "/usr/local/lib/clot-tools.mjs"]),
      onState: (state) => states.push(state),
      onReady: () => clot.kick(),
      showAfterMs: 10,
    });
    runner = pilot.runner({ clot: "x", env: {} });
    clot = new Clot({
      name: "x", store, conv, runner, held: () => !pilot.ready(), timeZone: "UTC", rolloverPercent: 65, now: () => new Date(), newId: () => `sess-${(ids += 1)}`, schedule: () => undefined,
      spend: { book: async (a: { clot: string; who: string; sessionId?: string; forkBase?: number; total?: number }) => void store.bookSpend({ at: Date.now(), ...a, total: a.total ?? 0 }), report: async () => "" } as never,
    });
    await clot.init();
    pilot.start();
  }, 120_000);
  afterAll(async () => {
    await pilot?.shutdown();
    await model?.close();
    removeEngine(name);
    quietly("rm", "-f", work);
  }, 60_000);
  const say = (id: string, text: string) => void clot.onMessage({ id, text, at: new Date() });
  const replies = () => conv.posts.filter((post) => post.kind === "clot").map((post) => post.text);
  const failures = () => conv.posts.filter((post) => /wrong|failed/i.test(post.text));

  it("answers what was sent while it was starting", async () => {
    say("early", "EARLY-BIRD");
    await until(() => replies().some((text) => text.includes("EARLY-BIRD")), 60_000);
    expect(states.at(-1)).toEqual({ state: "ready" });
  });

  it("adds up what the calls cost, with a ping, a side question and a rewind between them", async () => {
    const spent = () => store.spendSince(0).reduce((sum, row) => sum + row.usd, 0);
    // The turn before is booked a moment after its reply is seen.
    await until(() => store.runningInputs("x").length === 0 && spent() > 0);
    const before = spent();
    const count = model.requests.length;
    say("c1", "COST-ONE");
    await until(() => replies().some((text) => text.includes("COST-ONE")));
    await until(() => store.pendingRows("x").length === 0);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await clot.keepWarm();
    await clot.side("COST-SIDE");
    expect(await runner.rewindSession(store.activeSession("x")!.id, promptIdOf("c1"))).toMatchObject({ cut: true });
    say("c2", "COST-TWO");
    await until(() => replies().some((text) => text.includes("COST-TWO")));
    await until(() => store.runningInputs("x").length === 0);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const calls = model.requests.slice(count);
    expect(calls).toHaveLength(4);
    // As the scripted model counts: a token for four characters of the request, and twenty of the reply.
    const sum = calls.reduce((total, r) => total + (Math.ceil(JSON.stringify(r.body).length / 4) * 2 + 20 * 10) / 1_000_000, 0);
    expect(spent() - before).toBeGreaterThan(sum * 0.97);
    expect(spent() - before).toBeLessThan(sum * 1.03);
  });

  it("loses nothing when the engine dies with two messages waiting, and posts no failure", async () => {
    const from = conv.posts.length;
    model.answer = (request) => (request.prompt.includes("LONG-ONE") ? { calls: [shell("ls")], text: "thinking", slowMs: 60_000 } : undefined);
    say("l1", "LONG-ONE");
    await until(() => model.requests.some((r) => r.prompt.includes("LONG-ONE")));
    docker("kill", name);
    model.answer = undefined;
    say("l2", "WAITING-ONE");
    say("l3", "WAITING-TWO");
    await until(() => ["WAITING-ONE", "WAITING-TWO"].every((text) => replies().some((reply) => reply.includes(text))), 90_000);
    expect(states.map((state) => state.state)).toContain("restarting");
    expect(failures()).toEqual([]);
    expect(conv.posts.slice(from).filter((post) => post.kind === "note")).toEqual([]);
    expect(replies().filter((text) => text.includes("WAITING-ONE") && !text.includes("WAITING-TWO"))).toHaveLength(1);
  });

  it("starts again from its last messages when the engine's volume is gone, and says so once", async () => {
    await until(() => store.runningInputs("x").length === 0);
    docker("rm", "-f", name);
    docker("volume", "rm", `${name}-data`);
    await until(() => !pilot.ready());
    say("v1", "AFTER-THE-LOSS");
    await until(() => replies().some((text) => text.includes("AFTER-THE-LOSS")), 90_000);
    expect(conv.posts.filter((post) => post.text.startsWith("The record of my session was lost"))).toHaveLength(1);
    expect(failures()).toEqual([]);
  });
});
