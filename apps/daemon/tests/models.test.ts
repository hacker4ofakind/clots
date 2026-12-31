import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { chooseWorker, DEFAULT_MODELS, modelLabel, MODELS, MODEL_NAMES, namedByUser, ROLES_NOTE } from "../src/models.js";
import { costOf } from "../src/engine/prices.js";
import { Store } from "../src/store.js";

const env = { CLAUDE_CODE_OAUTH_TOKEN: "t", GITHUB_WEBHOOK_SECRET: "s", CLOT_GITHUB_TOKEN: "g" };
const file = { timeZone: "UTC", image: "i", clots: [{ name: "x" }] };

describe("the models key", () => {
  it("has a default for every kind of work, and keeps the others when one is set", () => {
    expect(loadConfig(file, env).models).toEqual(DEFAULT_MODELS);
    const { models } = loadConfig({ ...file, models: { claude: { hard: { model: "opus", effort: "xhigh" } } } }, env);
    expect(models.claude.hard).toEqual({ model: "opus", effort: "xhigh" });
    expect(models.claude.main).toEqual(DEFAULT_MODELS.claude.main);
    expect(models.chatgpt).toEqual(DEFAULT_MODELS.chatgpt);
  });

  it.each([
    ["a model of the other plan", { claude: { everyday: { model: "sol", effort: "low" } } }],
    ["a model that cannot hold a main chat", { claude: { main: { model: "haiku", effort: "low" } } }],
    ["an effort there is not", { chatgpt: { light: { model: "sol", effort: "max" } } }],
  ])("refuses %s", (_what, models) => {
    expect(() => loadConfig({ ...file, models }, env)).toThrow();
  });
});

describe("a new worker's model", () => {
  const { claude, chatgpt } = DEFAULT_MODELS;
  it("is its role's, or what the user asked for", () => {
    expect(chooseWorker("claude", claude, {})).toEqual({ model: "sonnet", effort: "medium" });
    expect(chooseWorker("chatgpt", chatgpt, { role: "hard" })).toEqual({ model: "astra", effort: "high" });
    expect(chooseWorker("claude", claude, { role: "light", model: "haiku" })).toEqual({ model: "haiku", effort: "low" });
  });
  it("is never one its Clot's plan does not have", () => {
    expect(chooseWorker("claude", claude, { model: "astra" })).toContain("whose models are opus, sonnet, haiku");
  });
});

it("spells an effort out where a person reads it", () => expect(modelLabel("sol", "xhigh")).toBe("Sol extra high"));

it("every ChatGPT model has a price, and every model a label", () => {
  for (const name of MODEL_NAMES) {
    expect(modelLabel(name, "low")).toBe(`${MODELS[name].short} low`);
    if (MODELS[name].plan === "chatgpt") expect(costOf(MODELS[name].id, { input: 1_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })).toBeGreaterThan(0);
  }
});

it("names once what the engine's earlier workers ran on, and leaves those that ran on Claude alone", () => {
  const store = new Store(":memory:");
  const add = (id: string, model: "opus" | "sonnet" | "haiku", engine: boolean) => {
    store.createWorker({ id, clot: "x", title: "t", brief: "b", model, effort: "low", branch: "b", base: null, worktree: "/w", urgent: false });
    if (engine) store.engine.begin(id, "x");
  };
  const labels = () => store.workersOf("x").map((w) => [w.id, modelLabel(w.model, w.effort)]);
  add("a", "opus", true);
  add("b", "sonnet", true);
  add("c", "haiku", true);
  add("d", "opus", false);
  store.createWorker({ id: "f", clot: "y", title: "t", brief: "b", model: "opus", effort: "low", branch: "b", base: null, worktree: "/w", urgent: false });
  store.engine.begin("f", "y");
  store.nameEngineWorkers("x");
  add("e", "haiku", true);
  store.nameEngineWorkers("x");
  // Of a Clot that has left the engine: its rows are Claude's.
  expect(store.getWorker("f")).toMatchObject({ model: "opus", effort: "low" });
  expect(["a", "b", "c", "d"].map((id) => store.getWorker(id)!.role)).toEqual(["hard", "everyday", "light", null]);
  expect(Object.fromEntries(labels())).toEqual({ a: "Astra high", b: "Sol high", c: "Sol medium", d: "Opus 5.6 low", e: "Haiku 5.5 low" });
});

describe("what the user's words ask for", () => {
  const all = { model: "opus", effort: "high" } as const;
  it.each([
    ["Fix the login test", {}],
    ["Use Opus for this", { model: "opus" }],
    ["an Opus worker please", { model: "opus" }],
    ["Opus", { model: "opus" }],
    ["do it at high effort", { effort: "high" }],
    ["claude-opus-5-6, high", all],
    ["start a light worker on Opus at high effort", all],
    ["effort: high", { effort: "high" }],
    ["Don't use Opus for this", {}],
    ["don’t run it on opus", {}],
    ["use Sonnet instead of Opus here, thanks", {}],
    ["not at high effort", {}],
    ["fix the high priority bug", {}],
    ["Audio with the opus codec stutters on Android", {}],
    ["the opuscule is highly rated by everyone", {}],
    ["extra high effort please", {}],
  ])("%s", (text, asked) => expect(namedByUser(text, all)).toEqual(asked));
  it("knows extra high by either name", () => {
    for (const text of ["extra high effort", "opus xhigh"]) expect(namedByUser(text, { effort: "xhigh" })).toEqual({ effort: "xhigh" });
  });
});

it("tells the sessions that began under the earlier instructions of the roles, once, and no new one", () => {
  const store = new Store(":memory:");
  for (const clot of ["old", "new"]) {
    store.upsertClot(clot);
    store.createSession({ id: `s-${clot}`, clot, seed: null });
  }
  store.markSessionStarted("s-old");
  store.tellSessions("told:worker-roles", ROLES_NOTE);
  store.tellSessions("told:worker-roles", ROLES_NOTE);
  expect(store.notes("old").map((note) => note.text)).toEqual([ROLES_NOTE]);
  expect(store.notes("new")).toEqual([]);
});
