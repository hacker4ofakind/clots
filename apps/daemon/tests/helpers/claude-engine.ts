import Database from "better-sqlite3";
import type { AgentRunner, RunnerOptions } from "../../src/agent/runner.js";
import { ClotTools } from "../../src/engine/clot-tools.js";
import { EngineContainer, PROBE_FOLDER } from "../../src/engine/container.js";
import { EngineHub } from "../../src/engine/events.js";
import { EngineFolders } from "../../src/engine/folder.js";
import { EngineRunner, mayRead } from "../../src/engine/runner.js";
import { EngineSessions } from "../../src/engine/sessions.js";
import { engineOptions, removeEngine, testName, until } from "./engine.js";
import type { ModelRequest } from "./model-server.js";
import type { ScriptedModel } from "./scripted-model.js";

/**
 * The real engine with Claude, over one Clot's container that is there, against a local stand-in for the Messages API at `url` (as a
 * container reaches it): for the tests that need the real Claude Code. No paid call is made.
 */
export async function startClaudeEngine(o: { clot: string; work: string; url: string }): Promise<{ runner: AgentRunner; end(): void }> {
  const name = testName("claude-engine");
  const engine = new EngineContainer(
    engineOptions(name, { url: o.url } as ScriptedModel, { memory: "2g", providers: { "claude-agent": { settings: { baseURL: o.url } } }, env: { OPENCODE_DISABLE_MODELS_FETCH: "1", CLAUDE_CODE_OAUTH_TOKEN: "scripted" } }),
  );
  const tools = new ClotTools(() => ["docker", "exec", "-i", "-u", "clot", o.work, "node", "/usr/local/lib/clot-tools.mjs"]);
  const options: RunnerOptions = { clot: o.clot, cwd: "/workspace", env: {} };
  const one = { providerID: "claude-agent", id: "haiku", variant: "" };
  const folders = new EngineFolders({ plan: () => "claude", source: tools, write: (folder, files) => engine.writeFolder(folder, files), pluginDirs: () => [], userRules: () => "", mayRead: (_clot, file) => mayRead(options, file), models: () => ({ everyday: one, light: one, hard: one }) });
  const hub = new EngineHub({ engine, sessions: new EngineSessions(new Database(":memory:")), folders, container: () => o.work, tools, log: () => undefined });
  await engine.start();
  await until(() => hub.api("POST", "/api/integration/claude-agent/connect/external", { body: { methodID: "claude-login" }, folder: PROBE_FOLDER }).then(() => true), 30_000, "Claude's connection");
  await until(async () => (await hub.api<{ data: { providerID: string }[] }>("GET", "/api/model", { folder: PROBE_FOLDER })).data.some((model) => model.providerID === "claude-agent"), 60_000, "Claude's models");
  return {
    runner: new EngineRunner(options, { hub }),
    end() {
      hub.close();
      engine.detach();
      removeEngine(name);
    },
  };
}

/** The name a tool is offered to Claude under: the engine's tools go under a prefix. */
export const offeredAs = (request: ModelRequest, name: string): string => request.tools.find((tool) => tool.name === name || tool.name.endsWith(`__${name}`))?.name ?? name;
