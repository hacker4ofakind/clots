import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { engineApi, engineHeaders } from "../../src/engine/api.js";
import { ClotTools } from "../../src/engine/clot-tools.js";
import { EngineContainer, type EngineContainerOptions } from "../../src/engine/container.js";
import { EngineHands } from "../../src/engine/hands.js";
import type { LiveTurn } from "../../src/engine/judge.js";
import { startScriptedModel, type ScriptedModel } from "./scripted-model.js";

/** The tests against the real images run only when asked for: they need Docker and `pnpm run image`. */
export const ENGINE_TESTS = Boolean(process.env.CLOTS_ENGINE_TESTS);

export const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 }).trim();
export const quietly = (...args: string[]): string => {
  try {
    return docker(...args);
  } catch {
    return "";
  }
};
export async function until<T>(read: () => T | Promise<T>, ms = 20_000, what = "a state"): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve().then(read).catch(() => undefined);
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export const GPT = { providerID: "openai", id: "gpt-scripted" };
export const calls = (...list: { name: string; args: unknown }[]) => `CALL ${JSON.stringify(list)} END`;
/** A worker nothing holds back, for what is not about the lock. */
export const freeWorker = (clot: string, more: Partial<LiveTurn> = {}): Omit<LiveTurn, "granted"> => ({
  clot,
  kind: "worker",
  cwd: "/workspace/repo",
  options: { clot, env: {} },
  request: { role: "worker", prompt: "", model: "m", effort: "low", newSessionId: `w-${clot}`, cwd: "/workspace/repo", systemPrompt: "", guard: { branch: "b", base: "main" }, workerTools: {} as never, onText: () => undefined, onStep: () => undefined },
  ...more,
});

export const shell = (command: string, more: object = {}) => ({ name: "shell", args: { command, ...more } });

/** Names of one test file's own, so that files can run beside each other and beside the owner's engine. */
let made = 0;
export const testName = (what: string) => `clots-test-${what}-${process.pid}-${(made += 1)}`;

/** Provider settings that send OpenAI's models to the scripted one. */
export const scriptedProviders = (model: ScriptedModel, limits: Record<string, number> = { "gpt-scripted": 200_000 }) => ({
  openai: {
    settings: { baseURL: `${model.url}/v1`, apiKey: "scripted" },
    models: Object.fromEntries(Object.entries(limits).map(([id, context]) => [id, { name: id, capabilities: { tools: true, input: ["text", "image"], output: ["text"] }, limit: { context, output: 8_000 } }])),
  },
});

export function engineOptions(name: string, model: ScriptedModel, more: Partial<EngineContainerOptions> = {}): EngineContainerOptions {
  let kept: string | undefined;
  return { state: { get: () => kept, set: (value) => void (kept = value) }, name, providers: scriptedProviders(model), env: { OPENCODE_DISABLE_MODELS_FETCH: "1" }, upMs: 20_000, log: () => undefined, ...more };
}

export function removeEngine(name: string): void {
  quietly("rm", "-f", name);
  quietly("volume", "rm", `${name}-data`);
  quietly("network", "rm", `${name}-net`);
}

/** A Clot's container: the Clot image, with the helpers as they are in this checkout. */
export function startWork(name: string, more: string[] = []): void {
  docker("run", "-d", "--init", "--name", name, ...more, "clots-clot:dev", "sleep", "infinity");
  for (const file of ["clot-tools.mjs", "clot-run.mjs", "clot-confine.sh"]) docker("cp", fileURLToPath(new URL(`../../docker/${file}`, import.meta.url)), `${name}:/usr/local/lib/${file}`);
  docker("exec", name, "mkdir", "-p", "/workspace/repo");
}

export interface EngineEvent {
  type: string;
  data: any;
}

/** The engine with a scripted model and one Clot's container, and a judge that knows the turns given to it: all but the runner. */
export async function startStage(more: Partial<EngineContainerOptions> = {}) {
  const name = testName("engine");
  const work = testName("work");
  const model = await startScriptedModel();
  const turns = new Map<string, LiveTurn>();
  /** Of subagents' sessions. */
  const parents = new Map<string, string>();
  const engine = new EngineContainer(engineOptions(name, model, more));
  const hands = new EngineHands({
    turnOf: async (id) => turns.get(id) ?? turns.get(parents.get(id) ?? ""),
    env: () => ({}),
    container: () => work,
    tools: new ClotTools(() => ["docker", "exec", "-i", "-u", "clot", work, "node", "/usr/local/lib/clot-tools.mjs"]),
  });
  const { judge, tools } = hands;
  hands.attach(engine.bridge);
  engine.bridge.on("idle", async () => ({}));
  engine.bridge.on("limits", async () => undefined);

  const events: EngineEvent[] = [];
  const over = new AbortController();
  const listen = async () => {
    const { url, password } = engine.current!;
    const response = await fetch(`${url}/api/event`, { headers: engineHeaders(password), signal: over.signal });
    void (async () => {
      const decoder = new TextDecoder();
      let rest = "";
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        rest += decoder.decode(chunk, { stream: true });
        for (let at: number; (at = rest.indexOf("\n\n")) >= 0; rest = rest.slice(at + 2)) {
          const data = rest.slice(0, at).split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("");
          if (data === "") continue;
          const event = JSON.parse(data) as EngineEvent;
          events.push(event);
          if (event.type === "permission.asked") void api("POST", `/api/session/${event.data.sessionID}/permission/${event.data.id}/reply`, { decision: "reject", message: "nobody judged this call" }).catch(() => undefined);
        }
      }
    })().catch(() => undefined);
    await until(() => events.some((event) => event.type === "server.connected"), 10_000, "the event stream");
  };
  const api = (method: string, at: string, body?: unknown, folder?: string) => engineApi(engine.current!, method, at, { body, folder });

  return {
    name, work, model, engine, judge, tools, shell: hands.shell, hands, parents, events, api, turns, listen,
    /** A session whose turn runs as `turn` says. */
    async session(folder: string, turn: Omit<LiveTurn, "granted">): Promise<string> {
      docker("exec", name, "mkdir", "-p", folder);
      await engine.ready(folder);
      const id = (await api("POST", "/api/session", { title: "test", model: GPT, location: { directory: folder } })).data.id as string;
      turns.set(id, { ...turn, granted: new Set() });
      return id;
    },
    /** Prompts and waits for the session's own end. */
    async turn(id: string, text: string, ms = 40_000): Promise<void> {
      const from = events.length;
      await api("POST", `/api/session/${id}/prompt`, { text });
      await until(() => events.slice(from).some((e) => /^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type) && e.data.sessionID === id), ms, "the turn's end");
    },
    async end() {
      over.abort();
      engine.detach();
      tools.close();
      await model.close();
      removeEngine(name);
      quietly("rm", "-f", work);
    },
  };
}
export type Stage = Awaited<ReturnType<typeof startStage>>;
