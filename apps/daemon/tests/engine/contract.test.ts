import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { promptIdOf } from "../../src/agent/rewind.js";
import { loginStatus } from "../../src/agent/login-container.js";
import { readUsage, SdkRunner, type AgentRunner, type MainTurnRequest, type RunnerOptions, type WorkerTurnRequest } from "../../src/agent/runner.js";
import { CHAIN, planBudget, TurnGuard } from "../../src/audit/budget.js";
import { Clot } from "../../src/clot.js";
import type { EngineName } from "../../src/config.js";
import { ClotTools } from "../../src/engine/clot-tools.js";
import { EngineSwitch } from "../../src/engine/switch.js";
import { Store } from "../../src/store.js";
import { FakeConversation } from "../helpers/conversation.js";
import { EngineContainer, PROBE_FOLDER } from "../../src/engine/container.js";
import { EngineHub } from "../../src/engine/events.js";
import { EngineFolders } from "../../src/engine/folder.js";
import { EngineRunner, mayRead } from "../../src/engine/runner.js";
import { EngineSessions } from "../../src/engine/sessions.js";
import { HAIKU, OPUS, SONNET } from "../../src/models.js";
import type { RateLimitState } from "../../src/agent/usage.js";
import { REVIEWER_SCHEMA, REVIEWER_SYSTEM_PROMPT, sdkBrowserReviewer } from "../../src/browser/reviewer.js";
import { AskModel } from "../../src/engine/ask-model.js";
import { docker, ENGINE_TESTS, engineOptions, quietly, removeEngine, scriptedProviders, startWork, testName, until } from "../helpers/engine.js";
import { startScriptedModel, type Call, type ModelRequest, type ScriptedModel } from "../helpers/scripted-model.js";

/** What `clot.ts` and `workers.ts` rely on, whichever runner they were given. Each runs its real program against the scripted model. */
interface Driver {
  /** A real model on a real plan: it is asked in words for the calls the scripted one makes. */
  live?: EngineHub;
  /** What the plan said of its use. */
  limits?: RateLimitState[];
  runner: AgentRunner;
  /** A shell call, as the model of this runner makes it. */
  shell(command: string): Call;
  /** Loading a skill, and starting a subagent, by the names they have on Claude Code. */
  skill(name: string): Call;
  agent(name: string, prompt: string): Call;
  end(): Promise<void>;
}

const CLOT = `test-contract-${process.pid}`;

/** What a Clot has of its own beside its session: an imported plugin and the person's rules. */
const EXTRAS = { pluginDirs: () => ["/opt/clots/plugins/tidy"], userRules: () => "THE-PERSONS-RULES" };
/** One of everything a session can load, each with a word that tells it. */
const FILES: Record<string, string> = {
  "/opt/clots/plugins/tidy/.claude-plugin/plugin.json": '{"name":"tidy","version":"1.0.0","description":"d"}',
  "/opt/clots/plugins/tidy/skills/dust/SKILL.md": "---\nname: dust\ndescription: LISTED-PLUGIN-SKILL\n---\nPLUGIN-SKILL at ${CLAUDE_PLUGIN_ROOT}/run.sh",
  "/opt/clots/plugins/tidy/commands/wash.md": "---\ndescription: LISTED-PLUGIN-COMMAND\n---\nPLUGIN-COMMAND at ${CLAUDE_PLUGIN_ROOT}/wash.sh",
  "/opt/clots/plugins/tidy/agents/maid.md": "---\nname: maid\ndescription: LISTED-PLUGIN-AGENT\ntools: Read, Bash(git:*)\n---\nPLUGIN-AGENT at ${CLAUDE_PLUGIN_ROOT}/maid.sh",
  "/opt/clots/plugin/.claude-plugin/plugin.json": '{"name":"clots","version":"1.0.0","description":"d"}',
  "/opt/clots/plugin/skills/shipped/SKILL.md": "---\nname: shipped\ndescription: LISTED-SHIPPED-SKILL\n---\nSHIPPED-SKILL",
  "/home/clot/.claude/skills/taught-all-pay/SKILL.md": "---\nname: taught-all-pay\ndescription: LISTED-TAUGHT-SKILL\n---\nTAUGHT-SKILL",
  "/workspace/repo/.claude/skills/build/SKILL.md": "---\nname: build\ndescription: LISTED-REPO-SKILL\n---\nREPO-SKILL",
};

/**
 * The name of a volume somebody signed in to Claude in, for the one live run: `CLOTS_LIVE_CLAUDE=<volume>`. It runs on that plan, short and
 * on Haiku but for one call each of Sonnet and Opus. Never `clots-claude-home`: only one place may use a sign-in.
 */
const LIVE = process.env.CLOTS_LIVE_CLAUDE;
if (LIVE === "clots-claude-home") throw new Error("that is the sign-in the Clots use: make one of its own for this run");

async function engineDriver(model: ScriptedModel, provider: "openai" | "claude" | "live"): Promise<Driver> {
  const name = testName(`contract-${provider}`);
  const live = provider === "live";
  const claude = provider !== "openai";
  const engine = new EngineContainer(
    engineOptions(name, model, { memory: "2g", ...(live ? { claude: () => ({ volume: LIVE! }) } : {}), providers: live ? undefined : claude ? { "claude-agent": { settings: { baseURL: model.url } } } : scriptedProviders(model), env: { OPENCODE_DISABLE_MODELS_FETCH: "1", ...(claude && !live ? { CLAUDE_CODE_OAUTH_TOKEN: "scripted" } : {}) } }),
  );
  const one = claude ? { providerID: "claude-agent", id: "haiku", variant: "" } : { providerID: "openai", id: "gpt-scripted", variant: "" };
  const tools = new ClotTools(() => ["docker", "exec", "-i", "-u", "clot", `clot-${CLOT}`, "node", "/usr/local/lib/clot-tools.mjs"]);
  const limits: RateLimitState[] = [];
  const options: RunnerOptions = { clot: CLOT, env: {}, ...EXTRAS, onRateLimit: (state) => void limits.push(state) };
  const folders = new EngineFolders({ plan: () => (claude ? "claude" : "chatgpt"), source: tools, write: (folder, files) => engine.writeFolder(folder, files), pluginDirs: EXTRAS.pluginDirs, userRules: EXTRAS.userRules, mayRead: (_clot, file) => mayRead(options, file), models: () => ({ everyday: one, light: one, hard: one }) });
  const hub = new EngineHub({ engine, sessions: new EngineSessions(new Database(":memory:")), folders, tools, log: () => undefined });
  await engine.start();
  if (claude) await until(() => hub.api("POST", "/api/integration/claude-agent/connect/external", { body: { methodID: "claude-login" }, folder: PROBE_FOLDER }).then(() => true), 30_000, "Claude's connection");
  // As the pilot waits for them: they are listed some seconds after that.
  if (claude) await until(async () => (await hub.api<{ data: { providerID: string }[] }>("GET", "/api/model", { folder: PROBE_FOLDER })).data.some((model) => model.providerID === "claude-agent"), 60_000, "Claude's models");
  return {
    ...(live ? { live: hub, limits } : {}),
    // Live, on the model and effort that are asked for.
    runner: new EngineRunner(options, { hub, ...(live ? {} : { modelOf: () => one }) }),
    shell: (command) => ({ name: "shell", args: { command } }),
    skill: (skill) => ({ name: "skill", args: { id: skill.replaceAll(":", ".") } }),
    agent: (agent, prompt) => ({ name: "subagent", args: { agent: agent.replaceAll(":", "."), description: "d", prompt } }),
    async end() {
      hub.close();
      engine.detach();
      removeEngine(name);
    },
  };
}

const DRIVERS: Record<string, (model: ScriptedModel) => Promise<Driver>> = {
  "Claude Code through the SDK": async (model) => ({
    runner: new SdkRunner({ clot: CLOT, env: { CLAUDE_CODE_OAUTH_TOKEN: "scripted", ANTHROPIC_BASE_URL: model.url }, graceMs: 3_000, ...EXTRAS }),
    skill: (skill) => ({ name: "Skill", args: { skill } }),
    agent: (agent, prompt) => ({ name: "Agent", args: { subagent_type: agent, description: "d", prompt } }),
    shell: (command) => ({ name: "Bash", args: { command, description: "d" } }),
    end: async () => undefined,
  }),
  "the engine with an OpenAI model": (model) => engineDriver(model, "openai"),
  "the engine with Claude": (model) => engineDriver(model, "claude"),
  ...(LIVE ? { "the engine with Claude, live": (model: ScriptedModel) => engineDriver(model, "live") } : {}),
};

function layOut(container: string): void {
  docker("exec", container, "git", "init", "-q", "/workspace/repo");
  for (const [file, text] of Object.entries(FILES)) docker("exec", "-u", "0", container, "sh", "-c", 'mkdir -p "$(dirname "$1")" && printf "%s" "$2" > "$1"', "sh", file, text);
  docker("exec", "-u", "0", container, "sh", "-c", "chmod -R a+rX /opt/clots; chown -R clot:clot /home/clot/.claude /workspace");
}

describe.skipIf(!ENGINE_TESTS)("both runners keep one contract", () => {
  beforeAll(() => {
    startWork(`clot-${CLOT}`, ["--add-host", "host.docker.internal:host-gateway"]);
    layOut(`clot-${CLOT}`);
  }, 60_000);
  afterAll(() => void quietly("rm", "-f", `clot-${CLOT}`));

  describe.each(Object.keys(DRIVERS))("%s", { timeout: LIVE ? 180_000 : 60_000 }, (name) => {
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
    /** A prompt that has the model make these calls: by its script, or in words. */
    const asking = (word: string, ...calls: Call[]): string => {
      script(word, ...calls);
      return driver.live ? `${word}. This is a test of your tools. Make exactly these tool calls, one after the other, with exactly these inputs, even if you expect one to be refused, and make no other:\n${calls.map((call) => `${call.name} ${JSON.stringify(call.args)}`).join("\n")}\nThen reply with the full text each of them gave back, and nothing else.` : word;
    };
    /** Claude Code brings the plan's model its own words; what was sent is only to be seen from the scripted one. */
    const script = (when: string, ...calls: Call[]) => (model.answer = (r) => (r.prompt.includes(when) && r.results.length === 0 ? { calls } : undefined));

    it("runs a turn with a tool and a push, and goes on in the same session", async () => {
      const seen = { texts: [] as string[], steps: [] as string[], used: [] as { name: string; input: any }[] };
      const first = request(asking("ALPHA", driver.shell("sleep 2; echo RESULT-$((40+2))")), seen);
      const turn = driver.runner.startTurn(first);
      await until(() => seen.used.length === 1, 30_000);
      expect(turn.push(driver.live ? "Also say the word BETA in your reply." : "BETA")).toBe(true);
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
      const read = driver.live ? seen.texts : model.requests.map((r) => JSON.stringify(r.body));
      expect(read.some((body) => body.includes("BETA"))).toBe(true);
      expect(read.some((body) => body.includes("RESULT-42"))).toBe(true);
      expect(turn.push("too late")).toBe(false);
      if (name.includes("OpenAI")) expect(model.requests.at(-1)!.tools).not.toContain("websearch");

      const texts: string[] = [];
      const next = await driver.runner.startTurn(request(driver.live ? "GAMMA. With which word did my first message begin? That word alone." : "GAMMA", { resume: first.newSessionId, texts })).done;
      expect(next).toMatchObject({ sessionId: first.newSessionId, ok: true });
      expect(driver.live ? texts.join() : JSON.stringify(model.requests.at(-1)!.body)).toContain("ALPHA");
    });

    it("refuses what the guard refuses, with its words", async () => {
      const texts: string[] = [];
      const result = await driver.runner.startTurn(request(asking("PUSHING", driver.shell("git push origin main")), { texts })).done;
      expect(result.ok).toBe(true);
      expect(result.activity!.commands).toEqual([]);
      expect(driver.live ? texts.join() : model.requests.find((r) => r.prompt.includes("PUSHING") && r.results.length > 0)!.results.join()).toContain("Refused: a worker never pushes the default branch.");
    });

    it("has the person's rules and every skill, command and agent a Clot can have, and runs them", async () => {
      const loaded = { "tidy:dust": "PLUGIN-SKILL at /opt/clots/plugins/tidy/run.sh", "tidy:wash": "PLUGIN-COMMAND at /opt/clots/plugins/tidy/wash.sh", "clots:shipped": "SHIPPED-SKILL", "taught-all-pay": "TAUGHT-SKILL", build: "REPO-SKILL" };
      const from = model.requests.length;
      const texts: string[] = [];
      expect((await driver.runner.startTurn(request(asking("EVERYTHING", ...Object.keys(loaded).map((name) => driver.skill(name))) + (driver.live ? " Add the one line of your instructions that begins with THE-, and every description you were given of a skill or an agent that begins with LISTED-." : ""), { texts })).done).ok).toBe(true);
      const said = driver.live ? texts.join("\n") : model.requests.slice(from).map((r) => JSON.stringify(r.body)).join("\n");
      expect(["THE-PERSONS-RULES", ...Object.values(FILES).flatMap((text) => /LISTED-[A-Z-]+/.exec(text)?.[0] ?? [])].filter((word) => !said.includes(word))).toEqual([]);
      expect(Object.values(loaded).filter((text) => !said.includes(text))).toEqual([]);

      const before = model.requests.length;
      model.answer = (r) => {
        if (JSON.stringify(r.body).includes("PLUGIN-AGENT at") && !r.prompt.includes("START-AGENT")) return r.results.length === 0 ? { calls: [driver.shell("git status --short; echo AGENT-RAN-$((40+2))")] } : { text: "AGENT-DONE" };
        return r.prompt.includes("START-AGENT") && r.results.length === 0 ? { calls: [driver.agent("tidy:maid", "Go.")] } : undefined;
      };
      const command = "git status --short; echo AGENT-RAN-$((40+2))";
      const told: string[] = [];
      const start = `START-AGENT. Call ${driver.agent("tidy:maid", "").name} once for the agent ${JSON.stringify(driver.agent("tidy:maid", "").args)}, with this prompt: Run this command and reply with its output and with the whole line of your instructions that begins with PLUGIN-AGENT: ${command}\nWait for it, then reply with all that it said, word for word.`;
      expect((await driver.runner.startTurn(request(driver.live ? start : "START-AGENT", { texts: told })).done).ok).toBe(true);
      if (driver.live) {
        expect(told.join("\n")).toContain("AGENT-RAN-42");
        expect(told.join("\n")).toContain("PLUGIN-AGENT at /opt/clots/plugins/tidy/maid.sh");
        return;
      }
      const heard = model.requests.slice(before).map((r) => JSON.stringify(r.body)).join("\n");
      expect(heard).toContain("PLUGIN-AGENT at /opt/clots/plugins/tidy/maid.sh");
      expect(heard).toContain("AGENT-RAN-42");
      expect(heard).toContain("AGENT-DONE");
    });

    it("stops with what it started, and the session goes on", async () => {
      // Claude Code refuses a line that only sleeps.
      const first = request(asking("STOPPED", driver.shell("echo started; sleep 701")));
      const turn = driver.runner.startTurn(first);
      await until(() => alive("sleep 701") === 1, 30_000);
      const from = Date.now();
      turn.stop();
      expect((await turn.done).ok).toBe(false);
      expect(Date.now() - from).toBeLessThan(15_000);
      await until(() => alive("sleep 701") === 0, 10_000);
      expect((await driver.runner.startTurn(request("DELTA", { resume: first.newSessionId })).done).ok).toBe(true);
    });

    describe.skipIf(name.includes("live"))("a review with a limit on its replies", () => {
      const main = (prompt: string, o: Partial<MainTurnRequest> = {}): MainTurnRequest => ({ role: "main", prompt, effort: "low", model: HAIKU, onText: () => undefined, ...o });
      /** A session of one turn, and a guard over a review of it. */
      const session = async () => {
        model.answer = undefined;
        const id = randomUUID();
        expect((await driver.runner.startTurn(main("GROUND", { newSessionId: id })).done).ok).toBe(true);
        const budget = planBudget({ tokens: 20_000, window: 200_000, summary: true })!;
        const guard = new TurnGuard(budget);
        guard.admits(100);
        return { id, budget, guard };
      };
      const tools = { inspect: async () => "y".repeat(400_000), memoryHistory: async () => "" } as never;
      const limit = (r: ModelRequest) => r.body.max_tokens ?? r.body.max_output_tokens;

      it("ends over its budget, and the recap after it has no limit of the review's", async () => {
        const { id, budget, guard } = await session();
        model.answer = (r) => (r.prompt.includes("REVIEW") ? { calls: [{ name: "mcp__clots_audit__memory_inspect", args: { command: "cat x" } }] } : undefined);
        const from = model.requests.length;
        const result = await driver.runner.startTurn(main("REVIEW", { resume: id, confined: { tools, guard } })).done;
        expect(result.interrupted).toBeFalsy();
        expect(guard.exhausted).toBe(true);
        expect(limit(model.requests.slice(from).find((r) => r.prompt.includes("REVIEW"))!)).toBe(budget.maxOutput);
        // Claude can be given it together with the results that were left open, so it is looked for in the whole request.
        const recaps = () => model.requests.slice(from).filter((r) => JSON.stringify(r.body).includes("WRITE-IT"));
        model.answer = (r) => (JSON.stringify(r.body).includes("WRITE-IT") ? { text: "RECAPPED" } : undefined);
        const texts: string[] = [];
        expect((await driver.runner.startTurn(main("WRITE-IT", { resume: id, confined: {}, onText: (text) => void texts.push(text) })).done).ok).toBe(true);
        expect(texts).toEqual(["RECAPPED"]);
        expect(recaps().map(limit)).not.toContain(budget.maxOutput);
        expect(JSON.stringify(recaps().at(-1)!.body)).toContain("GROUND");
      });

      it.skipIf(name.includes("OpenAI"))("ends over its budget, and not as a failure, when a reply reaches the limit", async () => {
        const { id, budget, guard } = await session();
        model.answer = (r) => (r.prompt.includes("RECAP") || !JSON.stringify(r.body).includes("REVIEW") ? undefined : { text: "cut", stop: "max_tokens" });
        const said = vi.spyOn(console, "error");
        const from = model.requests.length;
        const result = await driver.runner.startTurn(main("REVIEW", { resume: id, confined: { tools, guard } })).done;
        const logged = said.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("turn failed"));
        said.mockRestore();
        expect({ ok: result.ok, interrupted: result.interrupted ?? false, exhausted: guard.exhausted, logged }).toEqual({ ok: false, interrupted: false, exhausted: true, logged: [] });
        // What Claude Code asks for by itself is within what the budget keeps room for.
        expect(model.requests.slice(from).filter((r) => limit(r) === budget.maxOutput).length).toBeLessThanOrEqual(1 + CHAIN);
        model.answer = undefined;
        expect((await driver.runner.startTurn(main("RECAP", { resume: id, confined: {} })).done).ok).toBe(true);
        expect(limit(model.requests.filter((r) => r.prompt.includes("RECAP")).at(-1)!)).not.toBe(budget.maxOutput);
      });
    });
  });
});

/** A Clot that moves to the engine and back, each real, over one container: what it has of its own is there each time. */
describe.skipIf(!ENGINE_TESTS || LIVE)("a Clot that moves between the engines", { timeout: 180_000 }, () => {
  const name = `clot-${CLOT}`;
  let model: ScriptedModel;
  let drivers: Record<EngineName, Driver>;
  beforeAll(async () => {
    startWork(name, ["--add-host", "host.docker.internal:host-gateway"]);
    layOut(name);
    model = await startScriptedModel();
    const [old, engine] = await Promise.all([DRIVERS["Claude Code through the SDK"]!(model), DRIVERS["the engine with Claude"]!(model)]);
    drivers = { "claude-code": old, opencode: engine };
  }, 150_000);
  afterAll(async () => {
    await Promise.all(Object.values(drivers ?? {}).map((driver) => driver.end()));
    await model?.close();
    quietly("rm", "-f", name);
  });

  it("has its imported plugin, its skills, agents and commands and the person's rules before, after, and when it is back", async () => {
    const store = new Store(":memory:");
    store.setState("engine:current", "claude-code");
    let on: EngineName = "claude-code";
    const conv = new FakeConversation();
    const clot: Clot = new Clot({
      name: CLOT, store, conv, timeZone: "UTC", rolloverPercent: 65, now: () => new Date(), newId: () => randomUUID(), schedule: () => undefined,
      runner: { startTurn: (req) => drivers[on].runner.startTurn(req) }, onEngine: () => on === "opencode", held: () => move.holdsChats(),
    });
    const move = new EngineSwitch({
      store, clots: () => new Map([[CLOT, clot]]), workers: { ended: async () => undefined, move: () => undefined, engineBack: () => undefined },
      engines: { start: async () => undefined, serve: async (to) => void (on = to) },
      post: async () => undefined, clock: () => "", now: Date.now, after: () => undefined, onState: () => undefined, log: () => undefined,
    });
    await clot.init();
    const loaded = ["tidy:dust", "tidy:wash", "clots:shipped", "taught-all-pay", "build"];
    const words = ["THE-PERSONS-RULES", ...Object.values(FILES).flatMap((file) => file.match(/LISTED-[A-Z-]+|(?:PLUGIN|SHIPPED|TAUGHT|REPO)-(?:SKILL|COMMAND|AGENT)(?= at|$)/g) ?? [])];
    expect(words.length).toBeGreaterThan(12);
    const check = async (word: string) => {
      const from = model.requests.length;
      const driver = drivers[on];
      model.answer = (r) => {
        if (r.results.length > 0) return undefined;
        return r.prompt.includes(`${word}-SKILLS`) ? { calls: loaded.map((skill) => driver.skill(skill)) } : r.prompt.includes(`${word}-AGENT`) ? { calls: [driver.agent("tidy:maid", "Say hello.")] } : undefined;
      };
      for (const what of ["SKILLS", "AGENT"]) await clot.onMessage({ id: `${word}-${what}`, text: `${word}-${what}`, at: new Date() });
      const heard = model.requests.slice(from).map((r) => JSON.stringify(r.body)).join("\n");
      expect(words.filter((one) => !heard.includes(one)), word).toEqual([]);
      model.answer = (r) => (r.prompt.includes("Write a recap") ? { text: `RECAP-AFTER-${word}` } : undefined);
    };
    await check("FIRST");
    expect(await move.switchEngine("opencode")).toBe("done");
    await check("SECOND");
    expect(await move.switchEngine("claude-code")).toBe("done");
    await check("THIRD");
    expect(conv.posts.filter((post) => post.recap).map((post) => post.text.split("\n").at(-1))).toEqual(["RECAP-AFTER-FIRST", "RECAP-AFTER-SECOND"]);
  });
});

/** What only the real plan can show, and is written down from it. Each line that begins with RECORD goes into the plan's notes. */
describe.skipIf(!ENGINE_TESTS || !LIVE)("Claude's plan on the engine, live", { timeout: 180_000 }, () => {
  let model: ScriptedModel;
  let driver: Driver;
  const say = (what: string, value: unknown) => console.log(`RECORD ${what}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  beforeAll(async () => {
    startWork(`clot-${CLOT}`);
    docker("exec", `clot-${CLOT}`, "git", "init", "-q", "/workspace/repo");
    model = await startScriptedModel();
    driver = await engineDriver(model, "live");
  }, 120_000);
  afterAll(async () => {
    await driver?.end();
    await model?.close();
    quietly("rm", "-f", `clot-${CLOT}`);
  });
  const engineName = () => docker("ps", "--format", "{{.Names}}").split("\n").find((one) => one.includes("contract-live"))!;
  const main = (prompt: string, more: Partial<MainTurnRequest> = {}): MainTurnRequest => ({ role: "main", prompt, effort: "low", model: HAIKU, newSessionId: randomUUID(), onText: () => undefined, ...more });

  it("is signed in, and lists its models with their efforts", async () => {
    const status = await loginStatus(engineName());
    expect(status.state).toBe("signed-in");
    say("the sign-in is known with an address", status.email !== undefined);
    const { data } = await driver.live!.api<{ data: { id: string; providerID: string; name: string; limit: { context: number }; variants?: { id: string }[] }[] }>("GET", "/api/model", { folder: PROBE_FOLDER });
    const mine = data.filter((one) => one.providerID === "claude-agent");
    say("models", mine.map((one) => ({ id: one.id, name: one.name, window: one.limit.context, efforts: one.variants?.map((variant) => variant.id) })));
    for (const name of ["opus", "sonnet", "haiku"]) expect(mine.map((one) => one.id)).toContain(name);
  });

  it.each([[OPUS, "low"], [SONNET, "medium"], [HAIKU, "medium"]] as const)("runs %s at %s effort, and says what that took of the plan", async (id, effort) => {
    const texts: string[] = [];
    const from = driver.limits!.length;
    const result = await driver.runner.startTurn(main("Which exact model ID are you, as your instructions give it? Reply with the ID alone.", { model: id, effort, onText: (text) => void texts.push(text) })).done;
    say(`${id} ${effort}`, { said: texts.join(), cost: result.totalCostUsd, context: result.context, limits: driver.limits!.slice(from) });
    expect(result).toMatchObject({ ok: true });
    expect(texts.join()).toContain(id);
    expect(result.totalCostUsd).toBeGreaterThan(0);
    expect(driver.limits!.slice(from).length).toBeGreaterThan(0);
  });

  it("answers a side question from the session's cache, which leaves nothing in it, and is rewound", async () => {
    const id = randomUUID();
    await driver.runner.startTurn(main("The code word is PELICAN. Reply OK.", { newSessionId: id, model: SONNET, rowId: "one", promptId: promptIdOf("one") })).done;
    const texts: string[] = [];
    const ask = (prompt: string, more: Partial<MainTurnRequest> = {}) => driver.runner.startTurn(main(prompt, { newSessionId: undefined, resume: id, model: SONNET, onText: (text) => void texts.push(text), ...more })).done;
    const side = await ask("Which code word did I give you? The word alone, in words and with no tool. (HERON is a bird too.)", { side: { id: randomUUID(), abort: new AbortController() } });
    say("a side question's cost", side.ownCostUsd);
    expect(texts.join()).toContain("PELICAN");
    texts.length = 0;
    await ask("Which bird names stand in this chat? The names alone.", { rowId: "two", promptId: promptIdOf("two") });
    expect(texts.join()).not.toContain("HERON");
    texts.length = 0;
    expect(await driver.runner.rewindSession!(id, promptIdOf("two"))).toEqual({ sessionId: id, cut: true });
    await ask("How many questions did I ask you before this one? The number alone.");
    say("after the rewind, questions seen", texts.join());
  });

  it("reads the plan's use without a prompt", async () => {
    const usage = await readUsage(engineName(), "/engine", {});
    say("use", { fiveHour: usage?.fiveHour?.percent, sevenDay: usage?.sevenDay?.percent });
    expect(usage?.fiveHour ?? usage?.sevenDay).toBeDefined();
  });

  it("answers the browser's reviewer, and searches the web", async () => {
    const asker = new AskModel({ hub: driver.live!, rules: [REVIEWER_SYSTEM_PROMPT], ready: () => true, write: (folder, files) => driver.live!.engine.writeFolder(folder, files) });
    const verdict = await sdkBrowserReviewer((usd) => say("a review's cost", usd), asker.ask).review("x", { action: "click", element: { role: "button", name: "Buy now" }, url: "https://shop.example/cart", title: "Cart", intent: "Buy the laptop for $900" } as never);
    say("the reviewer", verdict);
    expect(verdict.rating).toBe("high");
    expect(Object.keys(REVIEWER_SCHEMA.properties)).toContain("rating");
    const used: string[] = [];
    const texts: string[] = [];
    await driver.runner.startTurn(main("Search the web for the newest Node.js LTS version, with your web search tool. Reply with the version alone.", { onToolUse: ({ name }) => void used.push(name), onText: (text) => void texts.push(text) })).done;
    expect(used).toContain("WebSearch");
    expect(texts.join()).toMatch(/\d\d/);
    expect(texts.join()).not.toMatch(/cancel/i);
    say("a web search", { used, answer: texts.join().slice(0, 200) });
  });
});
