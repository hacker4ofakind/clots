import type { RateLimitState } from "../agent/usage.js";
import type { ClotTools } from "./clot-tools.js";
import { engineApi, engineHeaders } from "./api.js";
import type { Engine, EngineContainer } from "./container.js";
import type { AgentTools, EngineFolders } from "./folder.js";
import { namesTool } from "./folder.js";
import { EngineHands } from "./hands.js";
import type { LiveTurn, Ticket } from "./judge.js";
import { planOfProvider, type EngineModel } from "./models.js";
import type { Requests, ToolSpec } from "./protocol.js";
import type { EngineSessions } from "./sessions.js";

/** An event of OpenCode's stream. */
export interface EngineEvent {
  id?: string;
  type: string;
  data: Record<string, any>;
}

/** A turn as the hub knows it: told of its session's events, asked before the session goes idle, and of outages. */
export interface HubTurn {
  live: LiveTurn;
  onEvent(event: EngineEvent): void;
  /** An event of one of its subagents, at any depth. */
  onChild(event: EngineEvent): void;
  onIdle(background: Requests["idle"]["in"]["background"]): Promise<{ goOn?: string; id?: string }>;
  onStep(): { stop?: boolean };
  /** Events may have been missed: what the session holds says what happened. */
  reread(): void;
  /** The engine is gone. */
  onOutage(): void;
}

export interface HubOptions {
  engine: EngineContainer;
  sessions: EngineSessions;
  folders: EngineFolders;
  container?: (clot: string) => string;
  tools?: ClotTools;
  runId?: string;
  log?: (line: string) => void;
}

/** What the plugin tells of ChatGPT's plan in a `codex.rate_limits` frame. */
export interface PlanWindow {
  usedPercent: number;
  /** Unix seconds. */
  resetsAt: number;
  /** How long the window is. */
  minutes?: number;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Where a session's commands find the Clot's values. Never the Claude token: no command of the engine's has a use for it. */
const commandEnv = (ticket: Ticket): Record<string, string> => {
  const { CLAUDE_CODE_OAUTH_TOKEN: _, ...env } = ticket.turn.options?.env ?? {};
  return { ...env, ...(ticket.turn.request?.role === "worker" ? ticket.turn.request.env : {}) };
};

/** One for the daemon: OpenCode's event stream, and which running turn each session of the engine belongs to. */
export class EngineHub {
  readonly engine: EngineContainer;
  readonly sessions: EngineSessions;
  readonly folders: EngineFolders;
  readonly hands: EngineHands;
  /** The latest windows of the ChatGPT plan. */
  plan: PlanWindow[] = [];
  /** Those of the Claude plan, as its turns last told them. What is shown and gated by is the usage meter's. */
  private claudePlan: PlanWindow[] = [];
  /** The windows known of the plan a model is on, for when a refusal does not say when it ends. */
  planOf(model: EngineModel): PlanWindow[] {
    return planOfProvider(model.providerID) === "chatgpt" ? this.plan : this.claudePlan;
  }
  claudeSaid({ windows }: RateLimitState): void {
    if (windows) this.claudePlan = Object.values(windows).map(({ utilization, resetsAt }) => ({ usedPercent: utilization, resetsAt }));
  }
  /** Told when the plan said how much of it is used. */
  onPlan: () => void = () => undefined;
  private running = new Map<string, HubTurn>();
  private relations = new Map<string, Promise<{ parent?: string; agent?: string }>>();
  private stream: AbortController | undefined;
  private listening: Promise<void> = Promise.reject(new Error("the engine is not running"));
  private swept = new Set<string>();
  private offered = new Map<string, string>();

  constructor(private o: HubOptions) {
    this.listening.catch(() => undefined);
    this.engine = o.engine;
    this.sessions = o.sessions;
    this.folders = o.folders;
    this.hands = new EngineHands({ turnOf: (id) => this.turnOf(id), env: commandEnv, container: o.container, tools: o.tools, runId: o.runId });
    const { bridge } = o.engine;
    this.hands.attach(bridge);
    bridge.on("idle", async ({ sessionId, background }) => (await this.running.get(sessionId)?.onIdle(background)) ?? {});
    bridge.on("step", async ({ sessionId }) => this.running.get(sessionId)?.onStep() ?? {});
    bridge.on("limits", async ({ frame }) => this.readPlan(frame));
    o.engine.onUp((engine) => this.connect(engine));
    o.engine.onDown(() => {
      this.stream?.abort();
      this.offered.clear();
      this.folders.forget();
      for (const turn of [...this.running.values()]) turn.onOutage();
    });
  }

  private log(line: string): void {
    (this.o.log ?? ((text) => console.log(`[engine] ${text}`)))(line);
  }

  /** One request to the running engine. */
  api<T = any>(method: string, at: string, o: { body?: unknown; folder?: string; ms?: number; signal?: AbortSignal } = {}): Promise<T> {
    const engine = this.engine.current;
    return engine ? engineApi<T>(engine, method, at, o) : Promise.reject(new Error("the engine is not running"));
  }

  /** Resolves once events are heard. */
  heard(): Promise<void> {
    return this.listening;
  }

  /** What a stopped turn is still clearing away, by session: the next turn waits for it. */
  readonly cleaning = new Map<string, Promise<void>>();

  add(engineId: string, turn: HubTurn): void {
    this.running.set(engineId, turn);
  }

  remove(engineId: string, turn: HubTurn): void {
    if (this.running.get(engineId) === turn) this.running.delete(engineId);
    this.hands.judge.forget(turn.live);
  }

  /** Resolves once no turn runs, or after this long. */
  async quiet(ms: number): Promise<void> {
    for (const end = Date.now() + ms; this.running.size > 0 && Date.now() < end; ) await wait(200);
  }

  isRunning(engineId: string): boolean {
    return this.running.has(engineId);
  }

  /** Ends what an earlier daemon left running in a Clot's container, before the first turn there. */
  async sweep(clot: string): Promise<void> {
    if (this.swept.has(clot)) return;
    this.swept.add(clot);
    await this.hands.shell.sweep(clot);
  }

  /** Checks a folder's plugin and gives it its tools. A session keeps the tools it began with; `fresh` says a new one begins. */
  async offer(folder: string, specs: ToolSpec[], fresh: boolean): Promise<void> {
    const text = JSON.stringify(specs);
    const known = this.offered.get(folder);
    // Another check when the folder's plugin was loaded anew: it has forgotten what it was given.
    const ready = this.engine.ready(folder, known !== undefined && !fresh ? (JSON.parse(known) as ToolSpec[]) : specs);
    await ready;
    if (known !== undefined && fresh && known !== text) await this.engine.bridge.ask(folder, "tools", { specs });
    if (known === undefined || fresh) this.offered.set(folder, text);
  }

  /** Whether a folder was laid out and checked since the engine started, as it is before each turn. One that never was may not even be there. */
  laidOut(folder: string): boolean {
    return this.offered.has(folder);
  }

  /** The running subagents of a session, whatever their depth. */
  async childrenBelow(engineId: string): Promise<string[]> {
    const { data } = await this.api<{ data: Record<string, unknown> }>("GET", "/api/session/active");
    const found: string[] = [];
    for (const id of Object.keys(data)) if (await this.isBelow(id, engineId)) found.push(id);
    return found;
  }

  /** Whether a session is a subagent of another, at any depth. */
  async isBelow(sessionId: string, engineId: string): Promise<boolean> {
    let id: string | undefined = sessionId;
    for (let depth = 0; id !== undefined && depth < 20; depth += 1) {
      id = (await this.relation(id).catch(() => undefined))?.parent;
      if (id === engineId) return true;
    }
    return false;
  }

  private relation(sessionId: string): Promise<{ parent?: string; agent?: string }> {
    let known = this.relations.get(sessionId);
    if (!known) {
      known = this.api("GET", `/api/session/${encodeURIComponent(sessionId)}`).then(({ data }) => ({ parent: data.parentID as string | undefined, agent: data.agent as string | undefined }));
      this.relations.set(sessionId, known);
      known.catch(() => this.relations.delete(sessionId));
    }
    return known;
  }

  /** The session with a running turn that this one is, or is below; undefined when there is none. */
  private async rootOf(sessionId: string): Promise<string | undefined> {
    let id: string | undefined = sessionId;
    for (let depth = 0; id !== undefined && depth < 20; depth += 1) {
      if (this.running.has(id)) return id;
      id = (await this.relation(id).catch(() => undefined))?.parent;
    }
    return undefined;
  }

  /** The turn a session's calls are judged by: its own, or the one it was started from, held to what its agent may use. */
  private async turnOf(sessionId: string): Promise<LiveTurn | undefined> {
    const root = await this.rootOf(sessionId);
    const live = root === undefined ? undefined : this.running.get(root)?.live;
    if (!live || root === sessionId) return live;
    const limits: AgentTools[] = [];
    // An agent's subagent is held to both.
    for (let id: string | undefined = sessionId; id !== undefined && id !== root; ) {
      const relation: { parent?: string; agent?: string } | undefined = await this.relation(id).catch(() => undefined);
      // Whose limits it has cannot be told: nothing runs.
      if (!relation) return undefined;
      const mine = relation.agent === undefined ? undefined : this.folders.agentTools(live.clot, live.request?.role === "worker" ? "workers" : "main", relation.agent);
      if (!mine) return undefined;
      if (mine.not) limits.push({ ...mine, not: mine.not });
      id = relation.parent;
    }
    if (limits.length === 0) return live;
    const only = limits.map((limit) => limit.only).filter((one) => one !== undefined);
    const agent = { not: new Set(limits.flatMap((limit) => [...limit.not])), ...(only.length === 0 ? {} : { only: new Set(only.flatMap((one) => [...one]).filter((name) => only.every((one) => namesTool(one, name)))) }) };
    return Object.assign(Object.create(live) as LiveTurn, { agent, base: live });
  }

  private readPlan(frame: string): void {
    try {
      const { rate_limits: limits } = JSON.parse(frame) as { rate_limits?: Record<string, { used_percent?: number; reset_at?: number; window_minutes?: number } | null> };
      this.plan = Object.values(limits ?? {}).flatMap((one) => (typeof one?.used_percent === "number" && typeof one.reset_at === "number" ? [{ usedPercent: one.used_percent, resetsAt: one.reset_at, ...(typeof one.window_minutes === "number" ? { minutes: one.window_minutes } : {}) }] : []));
      this.onPlan();
    } catch {
      // Another form of the frame than the one known: the plan's use is then not known.
    }
  }

  private connect(engine: Engine): void {
    this.stream?.abort();
    this.relations.clear();
    const over = new AbortController();
    this.stream = over;
    this.listening = new Promise((resolve, reject) => {
      over.signal.addEventListener("abort", () => reject(new Error("the engine went down")), { once: true });
      void this.listen(engine, over.signal, resolve);
    });
    this.listening.catch(() => undefined);
  }

  private async listen(engine: Engine, signal: AbortSignal, first: () => void): Promise<void> {
    // Not the number of the try: the first one can fail before the engine ever says it is connected.
    let settled = false;
    while (!signal.aborted) {
      try {
        const response = await fetch(new URL("/api/event", engine.url), { headers: engineHeaders(engine.password), signal });
        if (!response.ok || !response.body) throw new Error(`the event stream answered ${response.status}`);
        const decoder = new TextDecoder();
        let rest = "";
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          const blocks = (rest + decoder.decode(chunk, { stream: true })).split("\n\n");
          rest = blocks.pop()!;
          for (const block of blocks) {
            const data = block.split("\n").flatMap((line) => (line.startsWith("data:") ? [line.slice(5)] : [])).join("");
            if (data === "") continue;
            const event = JSON.parse(data) as EngineEvent;
            if (event.type === "server.connected") {
              if (settled) for (const turn of this.running.values()) turn.reread();
              else {
                await this.settleOld(first);
                settled = true;
              }
            } else this.dispatch(event);
          }
        }
      } catch (error) {
        if (!signal.aborted) this.log(`the event stream broke: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (signal.aborted) return;
      this.engine.suspect();
      await wait(250);
    }
  }

  /** Nothing the last daemon started goes on by itself: its turns are taken up again from what their sessions hold. */
  private async settleOld(first: () => void): Promise<void> {
    const active = await this.api("GET", "/api/session/active").catch(() => ({ data: {} }));
    for (const id of Object.keys(active.data as object)) if (!this.running.has(id)) await this.api("POST", `/api/session/${id}/interrupt`).catch(() => undefined);
    first();
  }

  private dispatch(event: EngineEvent): void {
    const sessionId = event.data?.sessionID as string | undefined;
    if (sessionId === undefined) return;
    // What the daemon let run was allowed by the plugin. An ask that is still one has nobody to answer it.
    if (event.type === "permission.asked") {
      void this.api("POST", `/api/session/${sessionId}/permission/${event.data.id}/reply`, { body: { decision: "reject", message: "Refused: the daemon did not judge this call." } }).catch(() => undefined);
      return;
    }
    const turn = this.running.get(sessionId);
    if (turn) return turn.onEvent(event);
    if (event.type === "session.step.ended" || event.type === "session.step.failed") void this.rootOf(sessionId).then((root) => root !== undefined && this.running.get(root)?.onChild(event));
  }

  /** Ends every running turn's work, for a daemon that stops. What each had done stays in its session. */
  async endAll(): Promise<void> {
    await Promise.all(
      [...this.running].map(async ([engineId, { live }]) => {
        await this.api("POST", `/api/session/${engineId}/interrupt`).catch(() => undefined);
        await this.hands.shell.killTurn(live.clot, live.request?.newSessionId ?? live.request?.resume ?? "");
      }),
    );
  }

  close(): void {
    this.stream?.abort();
    this.hands.tools.close();
  }
}
