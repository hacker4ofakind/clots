import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SdkRunner, type AgentRunner, type RunnerOptions, type WorkerTurnRequest } from "../../src/agent/runner.js";
import { ClotTools } from "../../src/engine/clot-tools.js";
import { EngineContainer, PROBE_FOLDER } from "../../src/engine/container.js";
import { EngineHub } from "../../src/engine/events.js";
import { EngineFolders } from "../../src/engine/folder.js";
import { EngineRunner, mayRead } from "../../src/engine/runner.js";
import { EngineSessions } from "../../src/engine/sessions.js";
import { HAIKU } from "../../src/models.js";
import { docker, ENGINE_TESTS, engineOptions, quietly, removeEngine, scriptedProviders, startWork, testName, until } from "../helpers/engine.js";
import { startScriptedModel, type Call, type ScriptedModel } from "../helpers/scripted-model.js";

/** What `clot.ts` and `workers.ts` rely on, whichever runner they were given. Each runs its real program against the scripted model. */
interface Driver {
  runner: AgentRunner;
  /** A shell call, as the model of this runner makes it. */
  shell(command: string): Call;
  end(): Promise<void>;
}

const CLOT = `test-contract-${process.pid}`;

async function engineDriver(model: ScriptedModel, provider: "openai" | "claude"): Promise<Driver> {
  const name = testName(`contract-${provider}`);
  const claude = provider === "claude";
  const engine = new EngineContainer(
    engineOptions(name, model, { memory: "2g", providers: claude ? { "claude-agent": { settings: { baseURL: model.url } } } : scriptedProviders(model), env: { OPENCODE_DISABLE_MODELS_FETCH: "1", ...(claude ? { CLAUDE_CODE_OAUTH_TOKEN: "scripted" } : {}) } }),
  );
  const one = claude ? { providerID: "claude-agent", id: "haiku", variant: "", label: "x" } : { providerID: "openai", id: "gpt-scripted", variant: "", label: "x" };
  const models = { main: one, opus: one, sonnet: one, haiku: one };
  const tools = new ClotTools(() => ["docker", "exec", "-i", "-u", "clot", `clot-${CLOT}`, "node", "/usr/local/lib/clot-tools.mjs"]);
  const options: RunnerOptions = { clot: CLOT, env: {} };
  const folders = new EngineFolders({ source: tools, write: (folder, files) => engine.writeFolder(folder, files), pluginDirs: () => [], userRules: () => "", mayRead: (_clot, file) => mayRead(options, file), models });
  const hub = new EngineHub({ engine, sessions: new EngineSessions(new Database(":memory:")), folders, tools, log: () => undefined });
  await engine.start();
  if (claude) await until(() => hub.api("POST", "/api/integration/claude-agent/connect/external", { body: { methodID: "claude-login" }, folder: PROBE_FOLDER }).then(() => true), 30_000, "Claude's connection");
  return {
    runner: new EngineRunner(options, { hub, models }),
    shell: (command) => ({ name: "shell", args: { command } }),
    async end() {
      hub.close();
      engine.detach();
      removeEngine(name);
    },
  };
}

const DRIVERS: Record<string, (model: ScriptedModel) => Promise<Driver>> = {
  "Claude Code through the SDK": async (model) => ({
    runner: new SdkRunner({ clot: CLOT, env: { CLAUDE_CODE_OAUTH_TOKEN: "scripted", ANTHROPIC_BASE_URL: model.url }, graceMs: 3_000 }),
    shell: (command) => ({ name: "Bash", args: { command, description: "d" } }),
    end: async () => undefined,
  }),
  "the engine with an OpenAI model": (model) => engineDriver(model, "openai"),
  "the engine with Claude": (model) => engineDriver(model, "claude"),
};

describe.skipIf(!ENGINE_TESTS)("both runners keep one contract", () => {
  beforeAll(() => {
    startWork(`clot-${CLOT}`, ["--add-host", "host.docker.internal:host-gateway"]);
    docker("exec", `clot-${CLOT}`, "git", "init", "-q", "/workspace/repo");
  }, 60_000);
  afterAll(() => void quietly("rm", "-f", `clot-${CLOT}`));

  describe.each(Object.keys(DRIVERS))("%s", { timeout: 60_000 }, (name) => {
    let model: ScriptedModel;
    let driver: Driver;
    beforeAll(async () => {
      model = await startScriptedModel();
      driver = await DRIVERS[name]!(model);
    }, 120_000);
    afterAll(async () => {
      await driver?.end();
      await model?.close();
    });
    const alive = (line: string) => docker("exec", `clot-${CLOT}`, "sh", "-c", "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done").split("\n").filter((one) => one.trim() === line).length;
    const request = (prompt: string, o: { resume?: string; texts?: string[]; steps?: string[]; used?: { name: string; input: unknown }[] } = {}): WorkerTurnRequest => ({
      role: "worker", prompt, effort: "low", model: HAIKU, cwd: "/workspace/repo", systemPrompt: "W", guard: { branch: "b", base: "main", repo: "o/r" }, workerTools: { askMain: async () => "ASKED" } as never,
      ...(o.resume ? { resume: o.resume } : { newSessionId: randomUUID() }),
      onText: (text) => void o.texts?.push(text), onStep: (step) => void o.steps?.push(step), onToolUse: (block) => void o.used?.push(block),
    });
    const script = (when: string, ...calls: Call[]) => (model.answer = (r) => (r.prompt.includes(when) && r.results.length === 0 ? { calls } : undefined));

    it("runs a turn with a tool and a push, and goes on in the same session", async () => {
      const seen = { texts: [] as string[], steps: [] as string[], used: [] as { name: string; input: any }[] };
      script("ALPHA", driver.shell("sleep 2; echo RESULT-$((40+2))"));
      const first = request("ALPHA", seen);
      const turn = driver.runner.startTurn(first);
      await until(() => seen.used.length === 1, 30_000);
      expect(turn.push("BETA")).toBe(true);
      const result = await turn.done;
      expect(result).toMatchObject({ sessionId: first.newSessionId, ok: true, responded: true, activity: { files: [], commands: ["sleep 2; echo RESULT-$((40+2))"] } });
      expect(result.contextPercent).toBeGreaterThan(0);
      expect(result.context!.window).toBeGreaterThan(100_000);
      expect(typeof result.totalCostUsd).toBe("number");
      expect(result.limit ?? result.interrupted ?? result.missing).toBeUndefined();
      expect(seen.used[0]).toMatchObject({ name: "Bash", input: { command: "sleep 2; echo RESULT-$((40+2))" } });
      expect(seen.steps).toEqual(["sleep"]);
      expect(seen.texts.length).toBeGreaterThan(0);
      // Where a runner puts a pushed message is its own: the model has read it, and the command's output, before the turn ends.
      const read = model.requests.map((r) => JSON.stringify(r.body));
      expect(read.some((body) => body.includes("BETA"))).toBe(true);
      expect(read.some((body) => body.includes("RESULT-42"))).toBe(true);
      expect(turn.push("too late")).toBe(false);

      const next = await driver.runner.startTurn(request("GAMMA", { resume: first.newSessionId })).done;
      expect(next).toMatchObject({ sessionId: first.newSessionId, ok: true });
      expect(JSON.stringify(model.requests.at(-1)!.body)).toContain("ALPHA");
    });

    it("refuses what the guard refuses, with its words", async () => {
      script("PUSHING", driver.shell("git push origin main"));
      const result = await driver.runner.startTurn(request("PUSHING")).done;
      expect(result.ok).toBe(true);
      expect(result.activity!.commands).toEqual([]);
      expect(model.requests.find((r) => r.prompt.includes("PUSHING") && r.results.length > 0)!.results.join()).toContain("Refused: a worker never pushes the default branch.");
    });

    it("stops with what it started, and the session goes on", async () => {
      // Claude Code refuses a line that only sleeps.
      script("STOPPED", driver.shell("echo started; sleep 701"));
      const first = request("STOPPED");
      const turn = driver.runner.startTurn(first);
      await until(() => alive("sleep 701") === 1, 30_000);
      const from = Date.now();
      turn.stop();
      expect((await turn.done).ok).toBe(false);
      expect(Date.now() - from).toBeLessThan(15_000);
      await until(() => alive("sleep 701") === 0, 10_000);
      expect((await driver.runner.startTurn(request("DELTA", { resume: first.newSessionId })).done).ok).toBe(true);
    });
  });
});
