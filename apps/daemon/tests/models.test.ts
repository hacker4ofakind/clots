import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { chooseWorker, DEFAULT_MODELS, modelLabel, MODELS, MODEL_NAMES, ROLES_NOTE } from "../src/models.js";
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

it("names what the engine's earlier workers ran on, and leaves other Clots' alone", () => {
  const store = new Store(":memory:");
  const add = (id: string, clot: string, model: "opus" | "sonnet" | "haiku") => store.createWorker({ id, clot, title: "t", brief: "b", model, effort: "low", branch: "b", base: null, worktree: "/w", urgent: false });
  add("a", "x", "opus");
  add("b", "x", "sonnet");
  add("c", "x", "haiku");
  add("d", "y", "opus");
  store.nameEngineWorkers("x");
  store.nameEngineWorkers("x");
  expect(["a", "b", "c", "d"].map((id) => store.getWorker(id)!).map((w) => modelLabel(w.model, w.effort))).toEqual(["Astra high", "Sol high", "Sol medium", "Opus 5.6 low"]);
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
