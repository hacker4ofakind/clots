import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type net from "node:net";
import { chatGptStatusSchema, modelsPageSchema, type ModelsPage } from "@clots/ui-api-schemas";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/config-store.js";
import type { EngineState } from "../../src/engine/pilot.js";
import { registerLiveConfig, type LiveTargets } from "../../src/live-config.js";
import { LiveEnv } from "../../src/live-env.js";
import { DEFAULT_MODELS } from "../../src/models.js";
import { EventBus } from "../../src/ui-api/events.js";
import { registerModelRoutes, type ModelRouteDeps } from "../../src/ui-api/routes/models.js";
import { UiApi } from "../../src/ui-api/server.js";

let dir: string;
let store: ConfigStore;
let api: UiApi;
let engine: { state: EngineState; up: boolean; ready: boolean } | undefined;
let refused: string | undefined;
let did: string[];
let fails: boolean;
let call: (at: string, method?: string, body?: unknown) => Promise<{ status: number; body: any }>;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-models-"));
  const file = path.join(dir, "clots.config.json");
  const envFile = path.join(dir, ".env");
  fs.writeFileSync(envFile, "CLAUDE_CODE_OAUTH_TOKEN=c\nCLOT_GITHUB_TOKEN=gh\nGITHUB_WEBHOOK_SECRET=w\n");
  fs.writeFileSync(file, JSON.stringify({ timeZone: "UTC", image: "i", clots: [{ name: "x" }] }));
  store = new ConfigStore({ file, envFile, env: new LiveEnv(envFile, {}) });
  registerLiveConfig(store, {} as LiveTargets);
  engine = { state: { state: "ready" }, up: true, ready: true };
  refused = undefined;
  did = [];
  fails = false;
  api = new UiApi({ secret: () => "s", bus: new EventBus("b") });
  const chatgpt: ModelRouteDeps["chatgpt"] = () => {
    if (refused !== undefined) return { clot: "x", refused };
    const at = engine;
    if (at === undefined) return undefined;
    return {
      clot: "x",
      state: () => at.state,
      up: () => at.up,
      ready: () => at.ready,
      email: () => "owner@example.com",
      windows: () => [{ minutes: 300, percent: 8, resetsAt: 1 }],
      login: { attempt: () => null, start: () => (did.push("start"), { id: "a", state: "starting" }) },
      signOut: async () => {
        if (fails) throw new Error("secret detail");
        did.push("sign-out");
      },
    };
  };
  registerModelRoutes(api, { config: store, announce: () => undefined, chatgpt, claudeWindows: () => [] });
  const { port } = (await api.listen(0)).address() as net.AddressInfo;
  call = async (at, method = "GET", body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${at}`, { method, headers: { "x-clots-ui-secret": "s", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() };
  };
});
afterEach(async () => {
  store.close();
  await api.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("Settings, Models", () => {
  it("shows what is in force and saves a change at once", async () => {
    const page = modelsPageSchema.parse((await call("/settings/models")).body) satisfies ModelsPage;
    expect(page.models).toEqual(DEFAULT_MODELS);
    const next = { ...DEFAULT_MODELS, claude: { ...DEFAULT_MODELS.claude, main: { model: "sonnet", effort: "high" } } };
    const saved = await call("/settings/models", "PUT", next);
    expect(saved.status).toBe(200);
    expect(saved.body.models).toEqual(next);
    expect(store.current.models.claude.main).toEqual({ model: "sonnet", effort: "high" });
  });

  it("refuses a choice that cannot run, beside its field, and keeps the file", async () => {
    const res = await call("/settings/models", "PUT", { ...DEFAULT_MODELS, claude: { ...DEFAULT_MODELS.claude, main: { model: "haiku", effort: "low" } } });
    expect(res.status).toBe(400);
    expect(res.body.errors["claude.main.model"]).toBe("That model can run workers only.");
    expect(store.current.models).toEqual(DEFAULT_MODELS);
  });
});

it("refuses a page that leaves something out, which would go back to its default", async () => {
  const chosen = { ...DEFAULT_MODELS, claude: { ...DEFAULT_MODELS.claude, hard: { model: "opus", effort: "xhigh" } } };
  await call("/settings/models", "PUT", chosen);
  const { hard: _hard, ...claude } = DEFAULT_MODELS.claude;
  for (const body of [{}, { claude: DEFAULT_MODELS.claude }, { ...DEFAULT_MODELS, claude }]) expect((await call("/settings/models", "PUT", body)).status).toBe(400);
  expect(store.current.models).toEqual(chosen);
});

describe("the ChatGPT plan", () => {
  const state = async () => chatGptStatusSchema.parse((await call("/chatgpt-login")).body);

  it("says how it stands", async () => {
    expect(await state()).toMatchObject({ state: "signed-in", clot: "x", email: "owner@example.com", windows: [{ percent: 8 }] });
    engine = { state: { state: "signed-out" }, up: true, ready: false };
    expect((await state()).state).toBe("signed-out");
    engine = { state: { state: "ready" }, up: false, ready: false };
    expect((await state()).state).toBe("starting");
    engine = { state: { state: "failed", reason: "no image" }, up: false, ready: false };
    expect(await state()).toMatchObject({ state: "failed", reason: "no image" });
    engine = undefined;
    expect(await state()).toEqual({ state: "unused", windows: [], attempt: null });
    refused = "Choose a new Clot for the engine test.";
    expect(await state()).toMatchObject({ state: "failed", reason: refused });
  });

  it("starts and signs out, and none of it without a running engine", async () => {
    await call("/chatgpt-login", "POST", {});
    await call("/chatgpt-login/sign-out", "POST", {});
    expect(did).toEqual(["start", "sign-out"]);
    fails = true;
    expect(await call("/chatgpt-login/sign-out", "POST", {})).toMatchObject({ status: 502, body: { error: "Couldn't sign out. Try again." } });
    engine!.up = false;
    expect((await call("/chatgpt-login", "POST", {})).status).toBe(503);
  });
});
