import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MainTurnRequest, TurnResult, WorkerTurnRequest } from "../../src/agent/runner.js";
import { chooseWorker, DEFAULT_MODELS, MODELS, type Plan } from "../../src/models.js";
import { ClotTools } from "../../src/engine/clot-tools.js";
import { EnginePilot, type EngineState } from "../../src/engine/pilot.js";
import { EngineSessions } from "../../src/engine/sessions.js";
import { docker, ENGINE_TESTS, engineOptions, quietly, removeEngine, scriptedProviders, startWork, testName, until } from "../helpers/engine.js";
import { startScriptedModel, type ScriptedModel } from "../helpers/scripted-model.js";

describe.skipIf(!ENGINE_TESTS)("two plans on one engine", { timeout: 90_000 }, () => {
  const name = testName("plans");
  const work = testName("plans-work");
  const states: [Plan, EngineState][] = [];
  const auth: string[] = [];
  let model: ScriptedModel;
  let pilot: EnginePilot;
  const planOf = (clot: string): Plan => (clot === "on-chatgpt" ? "chatgpt" : "claude");
  const clots = ["on-chatgpt", "on-claude"] as const;
  let runners: Record<(typeof clots)[number], ReturnType<EnginePilot["runner"]>>;

  beforeAll(async () => {
    model = await startScriptedModel();
    startWork(work);
    docker("exec", work, "git", "init", "-q", "/workspace/repo");
    pilot = new EnginePilot({
      planOf,
      plans: () => ["chatgpt", "claude"],
      models: (plan) => DEFAULT_MODELS[plan],
      sessions: new EngineSessions(new Database(":memory:")),
      container: engineOptions(name, model, { memory: "2g", providers: { ...scriptedProviders(model, { "gpt-6.2-sol": 628_000, "gpt-6.3-astra": 400_000 }), "claude-agent": { settings: { baseURL: model.url } } }, env: { OPENCODE_DISABLE_MODELS_FETCH: "1", CLAUDE_CODE_OAUTH_TOKEN: "scripted" } }),
      folders: { pluginDirs: () => [], userRules: () => "", mayRead: async () => ({ ok: true }), workerWindow: 60_000 },
      containerOf: () => work,
      tools: new ClotTools(() => ["docker", "exec", "-i", "-u", "clot", work, "node", "/usr/local/lib/clot-tools.mjs"]),
      onState: (state, plan) => states.push([plan, state]),
      onReady: () => undefined,
      log: () => undefined,
    });
    runners = { "on-chatgpt": pilot.runner({ clot: "on-chatgpt", env: {} }), "on-claude": pilot.runner({ clot: "on-claude", env: {}, onAuthError: () => void auth.push("claude") }) };
    pilot.start();
    await until(() => pilot.ready("claude"), 90_000, "Claude's models");
  }, 120_000);
  afterAll(async () => {
    await pilot?.shutdown();
    await model?.close();
    removeEngine(name);
    quietly("rm", "-f", work);
  }, 60_000);

  const main = (clot: (typeof clots)[number], prompt: string, more: Partial<MainTurnRequest> = {}): MainTurnRequest => {
    const { model: chosen, effort } = DEFAULT_MODELS[planOf(clot)].main;
    return { role: "main", prompt, model: MODELS[chosen].id, effort, newSessionId: randomUUID(), onText: () => undefined, ...more };
  };
  const last = (prompt: string) => model.requests.filter((request) => JSON.stringify(request.body).includes(prompt)).at(-1)!;
  const effortOf = (body: Record<string, any>) => body.reasoning?.effort ?? body.output_config?.effort;

  it("has Claude's Clots at work while nobody is signed in to ChatGPT", async () => {
    expect(pilot.ready("chatgpt")).toBe(false);
    const result: TurnResult = await runners["on-claude"].startTurn(main("on-claude", "MAIN-CLAUDE")).done;
    expect(result).toMatchObject({ ok: true });
    expect(result.totalCostUsd).toBeGreaterThan(0);
    expect([last("MAIN-CLAUDE").model, effortOf(last("MAIN-CLAUDE").body)]).toEqual(["claude-opus-5-6", "low"]);
    // And nothing beside it, such as a name for the session.
    expect(model.requests.filter((request) => request.api === "anthropic")).toHaveLength(1);
    expect(pilot.state("claude")).toEqual({ state: "ready" });
  });

  it.each(clots)("runs a light worker of %s on its own plan's choice", async (clot) => {
    const plan = planOf(clot);
    const chosen = chooseWorker(plan, DEFAULT_MODELS[plan], { role: "light" });
    if (typeof chosen === "string") throw new Error(chosen);
    const request: WorkerTurnRequest = { role: "worker", prompt: `LIGHT-${plan}`, model: MODELS[chosen.model].id, effort: chosen.effort, newSessionId: randomUUID(), cwd: "/workspace/repo", systemPrompt: "W", guard: { branch: "b", base: "main", repo: "o/r" }, workerTools: { askMain: async () => "" } as never, onText: () => undefined, onStep: () => undefined };
    const result = await runners[clot].startTurn(request).done;
    expect(result.ok).toBe(true);
    // The window workers are told in tests reaches Claude's models too.
    expect(result.context!.window).toBe(60_000);
    expect([last(`LIGHT-${plan}`).model, effortOf(last(`LIGHT-${plan}`).body)]).toEqual([MODELS[chosen.model].id, chosen.effort]);
  });

  it("asks a side question on what the session's last turn ran on, and names it by the daemon's ID after an outage", async () => {
    const runner = runners["on-claude"];
    const first = main("on-claude", "ON-SONNET", { model: MODELS.sonnet.id, effort: "high", rowId: "row-1" });
    expect((await runner.startTurn(first).done).ok).toBe(true);
    const side = await runner.startTurn(main("on-claude", "SIDE-QUESTION", { newSessionId: undefined, resume: first.newSessionId, model: MODELS.sonnet.id, effort: "high", side: { id: randomUUID(), abort: new AbortController() } })).done;
    expect(side.ownCostUsd).toBeGreaterThan(0);
    expect([last("SIDE-QUESTION").model, effortOf(last("SIDE-QUESTION").body)]).toEqual(["claude-sonnet-5-6", "high"]);
    const again = await runner.startTurn({ ...first, newSessionId: undefined, resume: first.newSessionId }).done;
    expect(again.answeredBy).toEqual({ id: "claude-sonnet-5-6", effort: "high" });
  });
});
