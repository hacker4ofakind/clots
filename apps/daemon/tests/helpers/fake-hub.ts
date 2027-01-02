import Database from "better-sqlite3";
import type { RunnerOptions } from "../../src/agent/runner.js";
import { EngineApiError } from "../../src/engine/api.js";
import type { EngineHub, HubTurn } from "../../src/engine/events.js";
import type { EngineModel } from "../../src/engine/models.js";
import { EngineRunner } from "../../src/engine/runner.js";
import { EngineSessions } from "../../src/engine/sessions.js";
import { until } from "./engine.js";

/**
 * A stand-in for the engine and the hub, for what `EngineRunner` itself does: what it sends, what it makes of the events, and how it
 * ends a turn. The engine here keeps each session's messages and answers nothing by itself: a test says what happens next.
 */
export const ONE: EngineModel = { providerID: "openai", id: "gpt-6.2-sol", variant: "" };
export const CLAUDE: EngineModel = { providerID: "claude-agent", id: "haiku", variant: "" };

export interface Sent {
  method: string;
  at: string;
  body?: any;
}

interface Session {
  model?: unknown;
  messages: Record<string, any>[];
}

export function fakeHub(o: { model?: EngineModel; options?: Partial<RunnerOptions>; stopMs?: number } = {}) {
  const model = o.model ?? ONE;
  const requests: Sent[] = [];
  const engineSessions = new Map<string, Session>();
  const running = new Map<string, HubTurn>();
  const sessions = new EngineSessions(new Database(":memory:"));
  /** What the session folders were asked to hold, and the tools offered in them. */
  const synced: { clot: string; kind: string; cwd: string; prompt: string }[] = [];
  const offered: string[][] = [];
  const laid = new Set<string>();
  /** What the daemon wrote out of a message the user typed: the only place a mentioned file is read. */
  const typed: string[] = [];
  const killed: string[] = [];
  /** What the plugin was told of each session as its turn began. */
  const told: Record<string, unknown>[] = [];
  let made = 0;
  /** Held: a side call answers only once this is done. */
  const held: { generate?: Promise<void> } = {};

  const api = async (method: string, at: string, request: { body?: any; signal?: AbortSignal } = {}): Promise<any> => {
    requests.push({ method, at, body: request.body });
    const url = new URL(at, "http://engine");
    const [, , what, id, ...rest] = url.pathname.split("/");
    const tail = rest.join("/");
    if (what === "model") return { data: [{ id: model.id, providerID: model.providerID, limit: { context: 100_000 } }] };
    if (what === "experimental") return { data: [] };
    if (what !== "session") return {};
    if (id === undefined && method === "POST") {
      const engineId = request.body.id ?? `ses_made_${(made += 1)}`;
      engineSessions.set(engineId, { model: request.body.model, messages: [] });
      return { data: { id: engineId } };
    }
    if (id === "active") return { data: {} };
    const session = engineSessions.get(id!);
    if (!session) throw new EngineApiError(404, `Session not found: ${id}`);
    if (tail === "") {
      if (method === "DELETE") engineSessions.delete(id!);
      return { data: { model: session.model } };
    }
    if (tail === "inbox") return { data: [] };
    if (tail === "model") session.model = request.body.model;
    if (tail === "prompt") session.messages.push({ id: request.body.id, type: "user", text: request.body.text });
    if (tail === "generate") {
      await held.generate;
      if (request.signal?.aborted) throw new Error("aborted");
      return { data: { text: "answer", tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } } };
    }
    if (tail === "message") return { data: url.searchParams.get("order") === "desc" ? [...session.messages].reverse() : session.messages };
    if (tail === "revert/stage") session.messages.splice(session.messages.findIndex((message) => message.id === request.body.messageID));
    return {};
  };

  const hub = {
    sessions,
    api,
    engine: {
      current: { startId: "1" } as unknown,
      bridge: { ask: async (_path: string, _what: string, said: Record<string, unknown>) => (told.push(said), {}) },
      killClaude: async (id: string) => void killed.push(id),
      restart: () => undefined,
    },
    folders: {
      sync: async (clot: string, kind: string, cwd: string, prompt: string) => {
        synced.push({ clot, kind, cwd, prompt });
        const path = `/engine/clots/${clot}/${kind}`;
        laid.add(path);
        return { path, instructions: prompt };
      },
      typed: async (_clot: string, _kind: string, message: string) => (typed.push(message), `WRITTEN-OUT(${message})`),
      skillName: (_clot: string, _kind: string, id: string) => id,
      skill: async () => ({ text: "" }),
      agentTools: () => undefined,
    },
    hands: { tools: { resolve: async () => undefined }, shell: { killTurn: async () => undefined } },
    cleaning: new Map<string, Promise<void>>(),
    heard: async () => undefined,
    sweep: async () => undefined,
    offer: async (_path: string, specs: { name: string }[]) => void offered.push(specs.map((spec) => spec.name)),
    laidOut: (path: string) => laid.has(path),
    add: (id: string, turn: HubTurn) => void running.set(id, turn),
    remove: (id: string) => void running.delete(id),
    planOf: () => [],
    claudeSaid: () => undefined,
    childrenBelow: async () => [],
    isBelow: async () => false,
  };

  const runner = new EngineRunner({ clot: "graphite", env: {}, ...o.options }, { hub: hub as unknown as EngineHub, modelOf: () => model, stopMs: o.stopMs });
  const posted = () => requests.filter((request) => request.at.endsWith("/prompt"));

  /** The turn of a daemon's session, once its prompt is in the engine. */
  const turnOf = async (sessionId: string) => {
    const current = () => running.get(sessions.get(sessionId)?.engineId ?? "");
    await until(() => current() !== undefined && engineSessions.get(sessions.get(sessionId)!.engineId)!.messages.length > 0, 5_000, "the turn's prompt");
    const engineId = sessions.get(sessionId)!.engineId;
    const hubTurn = current()!;
    const emit = (type: string, data: Record<string, unknown> = {}) => hubTurn.onEvent({ type, data: { sessionID: engineId, ...data } } as never);
    const delivered = () => {
      for (const message of engineSessions.get(engineId)!.messages) emit("session.inbox.delivered", { inboxID: message.id });
    };
    return {
      engineId,
      emit,
      /** As the plugin asks before each request of the model's. */
      step: () => hubTurn.onStep(),
      succeed: () => (delivered(), emit("session.execution.succeeded")),
      fail: (error: { type: string; message: string; status?: number }) => (delivered(), emit("session.execution.failed", { error })),
    };
  };

  return { runner, requests, posted, turnOf, engineSessions, sessions, synced, offered, typed, killed, told, held };
}
