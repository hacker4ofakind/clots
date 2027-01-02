import type { AgentRunner, ImageInput, MainTurnRequest, RewindResult, RunnerOptions, TurnHandle, TurnRequest, TurnResult } from "../agent/runner.js";
import { stepOf } from "../agent/runner.js";
import { lockDecision, type Verdict } from "../agent/command-check.js";
import { CLOT_SYSTEM_PROMPT, CUT_OFF_TEXT, PR_ATTRIBUTION } from "../agent/prompts.js";
import { promptIdOf, RewindRefusedError } from "../agent/rewind.js";
import { confinedTools, mainTools, toolSpecs, workerTools, type RunnableTool } from "../agent/tool-server.js";
import { parseRateLimit, type RateLimitState } from "../agent/usage.js";
import type { ConfinedTools } from "../audit/tools.js";
import { ruleRefusal } from "../permissions/gate.js";
import type { LimitInfo, TurnActivity } from "../types.js";
import { DEAD_TOKEN_MESSAGE } from "./account.js";
import { EngineApiError } from "./api.js";
import { canonical } from "./canonical.js";
import type { EngineEvent, EngineHub, HubTurn } from "./events.js";
import { engineFolder, type FolderKind } from "./folder.js";
import type { LiveTurn } from "./judge.js";
import { parsePatch } from "./patch.js";
import { engineModelOf, fullId, notOffered, planOfProvider, type EngineModel } from "./models.js";
import { costOf, totalOf, type Tokens } from "./prices.js";
import type { Requests } from "./protocol.js";
import type { EngineSessions, EngineSessionRow } from "./sessions.js";

const CWD = "/workspace/repo";
/** `done` resolves within this of a stop, whatever the engine does. */
const STOP_MS = 12_000;
/** With no event for this long a running turn is looked at, should one have been missed. */
const QUIET_MS = 15_000;
const MODEL_MS = 60_000;

const PR_LINE = `When you open a pull request, end its description with this line, after an empty one:\n${PR_ATTRIBUTION}`;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const problem = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const missingSession = (error: unknown): boolean => error instanceof EngineApiError && error.status === 404;

/** A message of a session, as OpenCode stores it. */
interface StoredMessage {
  id: string;
  type: string;
  content?: { type: string; text?: string; state?: ToolState; native?: { sessionID?: string } }[];
  /** How a reply ended: "tool-calls" when another follows it. */
  finish?: string;
  metadata?: { shellID?: string; childID?: string; state?: string };
  tokens?: Tokens;
  model?: { id: string; providerID: string; variant?: string };
  outcome?: "succeeded" | "failed" | "interrupted";
  error?: SessionFailure;
  time?: { completed?: number };
}

interface ToolState {
  status?: string;
  input?: { background?: boolean; persistent?: boolean };
  content?: { text?: string }[];
  metadata?: { status?: string; shellID?: string };
}

interface SessionFailure {
  type: string;
  message: string;
  status?: number;
  retryAfterMs?: number;
  response?: { body: string };
}

/**
 * Whether a turn's messages end with its whole reply. The session's own word on how it ended does not say: with no daemon to ask, the
 * plugin interrupts a session whose reply is already there, and one that waits for a subagent or a command calls each wait a success.
 */
export function wasAnswered(messages: StoredMessage[]): boolean {
  const last = messages.filter((message) => message.type !== "idle").at(-1);
  if (last?.type !== "assistant" || last.time?.completed === undefined || last.error || last.finish === undefined || last.finish === "tool-calls") return false;
  const waiting = new Set<string>();
  for (const { type, content, metadata } of messages) {
    // One the outage cancelled was not waited out: what the model says of that is not the answer.
    if (type === "synthetic" && metadata?.state !== "cancelled") for (const id of [metadata?.shellID, metadata?.childID]) if (id !== undefined) waiting.delete(id);
    for (const { state } of content ?? []) {
      if (state?.status !== "completed") continue;
      const { input, metadata: ran } = state;
      if (ran?.status === "running" && ran.shellID !== undefined && !input?.background && !input?.persistent) waiting.add(ran.shellID);
      const child = /^The subagent is working in the background \(sessionID: (\w+)\)/.exec(state.content?.[0]?.text ?? "")?.[1];
      if (child !== undefined) waiting.add(child);
    }
  }
  return waiting.size === 0;
}

/** Claude Code says that its login is missing or dead in words alone, under no type of its own. */
const isAuth = (error: SessionFailure): boolean => error.type === "provider.auth" || error.status === 401 || /not logged in|failed to authenticate|claude auth login/i.test(error.message);
/** A reply longer than it may be is cut off elsewhere; Claude Code makes an error of it, once its own tries are spent. */
const isTooLong = (error: SessionFailure): boolean => /exceeded the \d+ output token maximum/i.test(error.message);
const LIMIT_TYPES = new Set(["provider.quota", "provider.chatgpt-limit", "provider.chatgpt-workspace-limit"]);

/** When a plan's limit ends, from the error, else from what the plan last said of itself. */
export function limitOf(error: SessionFailure, plan: { usedPercent: number; resetsAt: number }[], now = Date.now()): LimitInfo | undefined {
  if (!LIMIT_TYPES.has(error.type)) return undefined;
  const seconds = Math.floor(now / 1000);
  let body: Record<string, any> = {};
  try {
    const said: unknown = JSON.parse(error.response?.body ?? "{}");
    if (typeof said === "object" && said !== null) body = said as Record<string, any>;
  } catch {
    // Words only.
  }
  const said = [body.resetsAt, body.resets_at, body.error?.resets_at, body.rateLimit?.resetsAt].find((one): one is number => typeof one === "number" && one > seconds);
  if (said !== undefined) return { resetsAt: said };
  const after = body.error?.resets_in_seconds;
  if (typeof after === "number") return { resetsAt: seconds + Math.ceil(after) };
  if (error.retryAfterMs !== undefined && error.retryAfterMs > 0) return { resetsAt: seconds + Math.ceil(error.retryAfterMs / 1000) };
  const spent = plan.filter((one) => one.usedPercent >= 99 && one.resetsAt > seconds).map((one) => one.resetsAt);
  return { resetsAt: spent.length > 0 ? Math.max(...spent) : seconds + 5 * 3600 };
}

/** What Claude says of its plan with a refusal. */
function rateLimitOf(error: SessionFailure): RateLimitState | undefined {
  try {
    const body = JSON.parse(error.response?.body ?? "") as Record<string, unknown> | null;
    return parseRateLimit({ type: "rate_limit_event", rate_limit_info: body?.rateLimit ?? body });
  } catch {
    return undefined;
  }
}

/** What a file of the Clot's may be read for by the daemon in its place: the same verdict as on a `Read` of a main session. */
export async function mayRead(options: RunnerOptions, file: string): Promise<Verdict> {
  const locked = lockDecision("Read", { file_path: file });
  if (!locked.ok || !options.permissions) return locked;
  return (await ruleRefusal({ rules: options.permissions.rules(), granted: new Set() }, "Read", { file_path: file }, { cwd: options.cwd ?? CWD })) ?? locked;
}

/** Every tool a closing session may have, whatever one of them brings: a session is offered them all from its start. */
const AUDIT_SPECS = () => toolSpecs(confinedTools(new Proxy({}, { get: () => async () => "" }) as ConfinedTools));

export interface EngineRunnerDeps {
  hub: EngineHub;
  /** What a turn runs on. Absent: the model and effort it asks for. */
  modelOf?: (req: TurnRequest) => EngineModel;
  stopMs?: number;
}

/** Runs a Clot's sessions on the engine. The daemon's session IDs stay what they are; `EngineSessions` maps them. */
export class EngineRunner implements AgentRunner {
  readonly stableKeys = true;

  constructor(
    private o: RunnerOptions,
    private d: EngineRunnerDeps,
  ) {}

  setEnv(env: Record<string, string>): void {
    this.o = { ...this.o, env };
  }

  setTestCommand(testCommand: string | undefined): void {
    this.o = { ...this.o, testCommand };
  }

  modelOf(req: TurnRequest): EngineModel {
    return this.d.modelOf?.(req) ?? engineModelOf(req.model, req.effort);
  }

  startTurn(req: TurnRequest): TurnHandle {
    if (req.role === "main" && (req.side || req.noTools)) return this.aside(req);
    const turn = new EngineTurn(req, this.o, this.d, this.modelOf(req));
    return { push: (text, images, promptId, typed) => turn.push(text, images, promptId, typed), stop: () => turn.stop(), done: turn.done };
  }

  /** A side question or a keep-warm ping: one call that sees the whole session, runs no tool and leaves nothing in it. */
  private aside(req: MainTurnRequest): TurnHandle {
    const { hub } = this.d;
    const over = new AbortController();
    req.side?.abort.signal.addEventListener("abort", () => over.abort(), { once: true });
    const sessionId = req.resume ?? req.newSessionId ?? "";
    const model = this.modelOf(req);
    const run = async (): Promise<TurnResult> => {
      const result: TurnResult = { sessionId, contextPercent: 0, ok: false, responded: false, compactions: 0 };
      let made: string | undefined;
      try {
        const kept = req.resume === undefined ? undefined : hub.sessions.get(req.resume);
        if (req.resume !== undefined && !kept) return { ...result, missing: true };
        let engineId = kept?.engineId;
        // As before a turn: OpenCode answers that there is no such session when its folder is not there. Beside a turn that runs it is.
        if (engineId === undefined || !hub.laidOut(engineFolder(this.o.clot, "main"))) {
          const { path, instructions } = await hub.folders.sync(this.o.clot, "main", req.cwd ?? this.o.cwd ?? CWD, promptOf(req, this.o));
          await hub.offer(path, specsOf(req), false);
          await modelListed(hub, path, model, over.signal);
          // A session with nothing in it yet has no context to ask in: a new one, that goes again.
          engineId ??= made = await createSession(hub, path, model, instructions);
        }
        req.onBegin?.();
        const text = req.context ? `${req.context}\n\n${req.prompt}` : req.prompt;
        const { data } = await hub.api<{ data: { text: string; tokens: Tokens } }>("POST", `/api/session/${engineId}/generate`, { body: { prompt: text }, signal: over.signal, ms: 10 * 60_000 });
        const cost = costOf(model.id, data.tokens);
        if (req.side) result.ownCostUsd = cost;
        else {
          hub.sessions.addCost(sessionId, `ping:${Date.now()}:${Math.random()}`, cost);
          result.totalCostUsd = hub.sessions.cost(sessionId);
        }
        await measure(hub, result, engineFolder(this.o.clot, "main"), model, data.tokens);
        result.ok = result.responded = true;
        // Nothing is what a try at a tool comes back as: no answer.
        if (data.text.trim() !== "") req.onText(data.text, undefined);
      } catch (error) {
        if (missingSession(error)) {
          result.missing = true;
          console.error(`[${this.o.clot}] a side call on the engine found no session: ${problem(error)}`);
        } else if (!hub.engine.current) result.interrupted = true;
        else if (!over.signal.aborted) {
          if (isAuth({ type: "", message: problem(error) })) this.o.onAuthError?.();
          const limit = /usage limit|quota/i.test(problem(error)) ? limitOf({ type: "provider.quota", message: "" }, hub.planOf(model)) : undefined;
          if (limit) result.limit = limit;
          console.error(`[${this.o.clot}] a side call on the engine failed: ${problem(error)}`);
        }
      } finally {
        if (made !== undefined) void hub.api("DELETE", `/api/session/${made}`).catch(() => undefined);
      }
      return result;
    };
    return { push: () => false, stop: () => over.abort(), done: run() };
  }

  async rewindSession(sessionId: string, promptId: string): Promise<RewindResult> {
    const { hub } = this.d;
    const kept = hub.sessions.get(sessionId);
    const sent = hub.sessions.sent(sessionId, promptId);
    if (!kept || sent.length === 0) return { sessionId, cut: false };
    let messages: StoredMessage[];
    try {
      await clear(hub, kept.engineId);
      messages = await readFrom(hub, kept.engineId, sent);
    } catch (error) {
      if (missingSession(error)) return { sessionId, cut: false };
      throw error;
    }
    const target = messages.find((message) => sent.includes(message.id));
    if (!target) return { sessionId, cut: false };
    const part = messages.slice(messages.indexOf(target));
    if (part.some((message) => message.type === "user" && !hub.sessions.known(message.id))) throw new RewindRefusedError("the part to discard holds a message that was not the daemon's");
    const before = await hub.api<{ data: StoredMessage[] }>("GET", `/api/session/${kept.engineId}/message?order=asc&limit=50`);
    const first = before.data.find((message) => message.type === "user" || message.type === "synthetic");
    if (first?.id === target.id) {
      // One that could not be deleted keeps its mapping, and the rewind has not happened.
      await hub.api("DELETE", `/api/session/${kept.engineId}`).catch((error) => (missingSession(error) ? undefined : Promise.reject(error)));
      hub.sessions.begin(sessionId, kept.clot);
      return { sessionId, cut: true, empty: true };
    }
    await hub.api("POST", `/api/session/${kept.engineId}/revert/stage`, { body: { messageID: target.id, files: false } });
    await hub.api("POST", `/api/session/${kept.engineId}/revert/commit`);
    for (const message of part) if (message.type === "user") hub.sessions.drop(message.id);
    return { sessionId, cut: true };
  }
}

/** What is added to a session's instructions of its Clot: the prompt, who the Clots are, and the line of a pull request. */
const promptOf = (req: TurnRequest, o: RunnerOptions): string => `${req.systemPrompt ?? o.systemPrompt ?? CLOT_SYSTEM_PROMPT}${req.role === "main" ? (req.roster ?? "") : ""}\n\n${PR_LINE}`;

const specsOf = (req: TurnRequest) => (req.role === "worker" ? toolSpecs(workerTools(req.workerTools)) : [...(req.tools ? toolSpecs(mainTools(req.tools)) : []), ...AUDIT_SPECS()]);

const refOf = (model: EngineModel) => ({ providerID: model.providerID, id: model.id, ...(model.variant === "" ? {} : { variant: model.variant }) });

const instruct = (hub: EngineHub, engineId: string, value: string) => hub.api("PUT", `/api/experimental/session/${engineId}/instructions/entries/clots`, { body: { value } });

async function createSession(hub: EngineHub, folder: string, model: EngineModel, instructions: string, id?: string): Promise<string> {
  const { data } = await hub.api<{ data: { id: string } }>("POST", "/api/session", { body: { ...(id === undefined ? {} : { id }), title: "Clots", model: refOf(model), location: { directory: folder } } });
  await instruct(hub, data.id, instructions);
  return data.id;
}

/** The models are listed a while after the engine starts. */
async function modelListed(hub: EngineHub, folder: string, model: EngineModel, signal?: AbortSignal): Promise<{ context: number }> {
  for (const end = Date.now() + MODEL_MS; ; ) {
    const { data } = await hub.api<{ data: { id: string; providerID: string; limit: { context: number } }[] }>("GET", "/api/model", { folder, signal });
    const found = data.find((one) => one.id === model.id && one.providerID === model.providerID);
    if (found) return found.limit;
    if (Date.now() > end) throw new Error(notOffered(model));
    await wait(500);
  }
}

async function measure(hub: EngineHub, result: TurnResult, folder: string, model: EngineModel, tokens: Tokens): Promise<void> {
  try {
    const { context: window } = await modelListed(hub, folder, model);
    const held = totalOf(tokens);
    result.context = { tokens: held, window };
    result.contextPercent = window > 0 ? (held / window) * 100 : 0;
  } catch {
    result.context = undefined;
  }
}

/** A session's messages from the first of these IDs on, oldest first; with none of them there, all. */
async function readFrom(hub: EngineHub, engineId: string, ids: string[]): Promise<StoredMessage[]> {
  const found: StoredMessage[] = [];
  let at = `/api/session/${engineId}/message?order=desc&limit=100`;
  const left = new Set(ids);
  for (;;) {
    const { data, cursor } = await hub.api<{ data: StoredMessage[]; cursor?: { next?: string | null } }>("GET", at);
    found.push(...data);
    for (const message of data) left.delete(message.id);
    if (left.size === 0 || data.length === 0 || !cursor?.next) {
      found.reverse();
      // A page also holds what came before.
      return found.slice(Math.max(0, found.findIndex((message) => ids.includes(message.id))));
    }
    at = `/api/session/${engineId}/message?limit=100&cursor=${encodeURIComponent(cursor.next)}`;
  }
}

/** Leaves nothing running or waiting in a session. */
async function clear(hub: EngineHub, engineId: string): Promise<void> {
  const active = async () => engineId in (await hub.api<{ data: Record<string, unknown> }>("GET", "/api/session/active")).data;
  await cancelInbox(hub, engineId);
  if (!(await active())) return;
  await hub.api("POST", `/api/session/${engineId}/interrupt`);
  for (const end = Date.now() + 10_000; Date.now() < end && (await active()); ) await wait(100);
  await cancelInbox(hub, engineId);
}

async function cancelInbox(hub: EngineHub, engineId: string): Promise<void> {
  const { data } = await hub.api<{ data: { id: string }[] }>("GET", `/api/session/${engineId}/inbox`);
  await Promise.all(data.map(({ id }) => hub.api("DELETE", `/api/session/${engineId}/inbox/${id}`)));
}

interface Pushed {
  text: string;
  images?: ImageInput[];
  promptId?: string;
  typed?: boolean;
}

/** One turn: from its prompt to the session's going idle with nothing it still waits for. */
class EngineTurn implements HubTurn {
  readonly done: Promise<TurnResult>;
  readonly live: LiveTurn;
  private hub: EngineHub;
  private sessions: EngineSessions;
  private sessionId: string;
  private kind: FolderKind;
  private cwd: string;
  private engineId = "";
  private result: TurnResult;
  private end!: () => void;
  private ended = new Promise<void>((resolve) => (this.end = resolve));
  private closed = false;
  private stopping = false;
  /** Whether the prompt is on its way: a stop before that sends nothing. */
  private sent = false;
  private early: Pushed[] = [];
  /** Messages sent and not yet in the session, with their prompt IDs. */
  private undelivered = new Map<string, string | undefined>();
  private lastSent = "";
  /** Where the turn begins in the session: nothing before it is this turn's to tell. */
  private firstSent = "";
  /** Texts that ended in the step that runs: one the step was cut off in is not told, as it is written again. */
  private written: { key: string; text: string }[] = [];
  private said = new Set<string>();
  private names = new Map<string, string>();
  private commands = new Map<string, string>();
  private files = new Map<string, { path: string; added: number; removed: number }>();
  /** Commands the model put in the background itself: nothing waits for them. */
  private unwaited = new Set<string>();
  private unwaitedCalls = new Set<string>();
  private waiting = 0;
  private usedShell = false;
  private tokens: Tokens | undefined;
  private lastEvent = Date.now();
  private quiet: NodeJS.Timeout | undefined;
  private stopTimer: NodeJS.Timeout | undefined;
  private killTimer: NodeJS.Timeout | undefined;
  /** Claude Code's own ID of the session, when Claude runs it. */
  private claudeId: string | undefined;
  private reading: Promise<void> = Promise.resolve();
  private own: Map<string, RunnableTool>;
  /** What gave the answer that was there before the turn. */
  private answered: EngineModel | undefined;

  constructor(
    private req: TurnRequest,
    private o: RunnerOptions,
    private d: EngineRunnerDeps,
    private model: EngineModel,
  ) {
    this.hub = d.hub;
    this.sessions = d.hub.sessions;
    this.sessionId = req.resume ?? req.newSessionId ?? "";
    this.kind = req.role === "worker" ? "workers" : "main";
    this.cwd = req.cwd ?? o.cwd ?? CWD;
    this.result = { sessionId: this.sessionId, contextPercent: 0, ok: false, responded: false, compactions: 0 };
    const guard = this.guard;
    const confined = req.role === "main" ? req.confined : undefined;
    const tools = confined ? (confined.tools ? confinedTools(confined.tools, (text) => (guard ? guard.fit(text) : Promise.resolve(text))) : []) : req.role === "worker" ? workerTools(req.workerTools) : req.tools ? mainTools(req.tools) : [];
    this.own = new Map(tools.map((tool) => [tool.name, tool]));
    const { folders, hands } = this.hub;
    this.live = {
      clot: o.clot,
      kind: confined ? "confined" : req.role,
      cwd: this.cwd,
      request: req,
      options: o,
      granted: new Set(),
      resolve: (file) => hands.tools.resolve(o.clot, file),
      owns: (id) => this.hub.isBelow(id, this.engineId),
      skillName: (id) => folders.skillName(o.clot, this.kind, id),
      skill: (id) => folders.skill(o.clot, this.kind, id, this.cwd, this.forSession),
      callTool: async (name, input) => (await this.own.get(name)?.run(input)) ?? { error: `Refused: ${name} is not available in this turn.` },
    };
    this.done = this.run();
  }

  private get forSession() {
    return { id: this.sessionId, effort: this.req.effort };
  }

  private get guard() {
    return this.req.role === "main" ? this.req.confined?.guard : undefined;
  }

  private async run(): Promise<TurnResult> {
    const { result } = this;
    try {
      const go = await this.prepare();
      if (go) await this.ended;
    } catch (error) {
      if (missingSession(error)) result.missing = true;
      else if (!this.hub.engine.current) result.interrupted = true;
      else if (!this.stopping) console.error(`[${this.o.clot}] a turn on the engine failed: ${problem(error)}`);
    }
    this.closed = true;
    clearInterval(this.quiet);
    clearTimeout(this.stopTimer);
    clearTimeout(this.killTimer);
    // A cleanup that hangs holds up nobody.
    await Promise.race([this.leave().catch((error) => console.error(`[${this.o.clot}] clearing up after a turn failed: ${problem(error)}`)), wait(this.stopping ? 1_000 : 5_000)]);
    if (this.tokens) await Promise.race([measure(this.hub, result, engineFolder(this.o.clot, this.kind), this.answered ?? this.model, this.tokens), wait(2_000)]);
    if (this.sessions.get(this.sessionId)) result.totalCostUsd = this.sessions.cost(this.sessionId);
    const lost = [...this.undelivered.values(), ...this.early.map((one) => one.promptId), ...this.failed].filter((id) => id !== undefined);
    if (lost.length > 0) result.undelivered = [...new Set(lost)];
    result.activity = this.activity();
    return result;
  }

  /** Brings the session to where its turn runs. False when there is nothing to wait for: it was stopped, or had been answered. */
  private async prepare(): Promise<boolean> {
    const { hub, req, o } = this;
    if (!hub.engine.current) {
      this.result.interrupted = true;
      return false;
    }
    await hub.heard();
    let kept = this.sessions.get(this.sessionId);
    if (!kept && req.resume !== undefined) {
      this.result.missing = true;
      return false;
    }
    await hub.sweep(o.clot);
    const { path, instructions } = await hub.folders.sync(o.clot, this.kind, this.cwd, promptOf(req, o));
    const there = kept !== undefined && (await hub.api("GET", `/api/session/${kept.engineId}`).then(() => true, (error) => (missingSession(error) ? false : Promise.reject(error))));
    if (kept && !there && req.resume !== undefined) {
      this.result.missing = true;
      return false;
    }
    await hub.offer(path, specsOf(req), !there);
    await modelListed(hub, path, this.model);
    if (this.stopping) return false;
    kept ??= this.sessions.begin(this.sessionId, o.clot);
    this.engineId = kept.engineId;
    // What a stopped turn still clears away is not this turn's.
    await hub.cleaning.get(kept.engineId);
    if (!there) await createSession(hub, path, this.model, instructions, kept.engineId);
    else {
      await this.takeUp(kept);
      // One that no turn has answered may have been made without them.
      if (req.resume === undefined) await instruct(hub, kept.engineId, instructions);
    }
    if (this.stopping) return false;
    if (req.role === "main") req.onBegin?.();

    hub.add(this.engineId, this);
    const guard = this.guard;
    const { relimited } = (await hub.engine.bridge.ask(path, "session", { sessionId: this.engineId, ...(guard ? { maxTokens: guard.budget.maxOutput, guarded: true } : {}) })) as { relimited?: boolean };
    if (relimited && planOfProvider(this.model.providerID) === "claude") await this.endClaude();
    const row = req.promptId ?? (req.rowId === undefined ? undefined : promptIdOf(req.rowId));
    const before = row === undefined || !there ? "new" : await this.earlier(row);
    if (before === "answered") return false;
    if (this.stopping) return false;
    const text = before === "cut off" ? CUT_OFF_TEXT : await this.textOf(req);
    // Stopped while a file it names was read: nothing is sent.
    if (this.stopping) return false;
    this.sent = true;
    await this.send({ text, images: before === "cut off" ? undefined : req.images, promptId: row });
    for (const one of this.early.splice(0)) this.pushNow(one);
    this.quiet = setInterval(() => {
      if (Date.now() - this.lastEvent > QUIET_MS) this.reread();
    }, 5_000);
    return true;
  }

  /**
   * Ends Claude's process of the session, which the next request starts again. It was started with the limit of its replies, and
   * OpenCode keeps one that waits for a tool's result whatever the limit is now: a turn that was ended there left it waiting.
   */
  private async endClaude(): Promise<void> {
    const { data } = await this.hub.api<{ data: StoredMessage[] }>("GET", `/api/session/${this.engineId}/message?order=desc&limit=100`);
    const id = data.flatMap((message) => message.content?.map((part) => part.native?.sessionID) ?? []).find((one) => one !== undefined);
    if (id === undefined) return;
    await this.hub.engine.killClaude(id).catch((error) => {
      // One that stays would take the next request under the old limit. The engine starts again, and the turn with it.
      this.hub.engine.restart("Claude's process of a session would not end");
      throw error;
    });
  }

  private async textOf(one: { prompt: string; context?: string; typed?: boolean }): Promise<string> {
    const text = one.typed ? await this.hub.folders.typed(this.o.clot, this.kind, one.prompt, this.cwd, this.forSession) : one.prompt;
    return one.context ? `${one.context}\n\n${text}` : text;
  }

  /** A session that is there: nothing of an earlier turn is left in it, and it runs on this turn's model. */
  private async takeUp(kept: EngineSessionRow): Promise<void> {
    const { hub, model } = this;
    await clear(hub, kept.engineId);
    const { data } = await hub.api<{ data: { model?: { id: string; providerID: string; variant?: string } } }>("GET", `/api/session/${kept.engineId}`);
    if (data.model?.id !== model.id || (data.model.variant ?? "") !== model.variant) await hub.api("POST", `/api/session/${kept.engineId}/model`, { body: { model: refOf(model) } });
  }

  /** What became of an earlier run of the same row. One that was answered is completed from what the session holds. */
  private async earlier(promptId: string): Promise<"new" | "answered" | "cut off"> {
    const sent = this.sessions.sent(this.sessionId, promptId);
    if (sent.length === 0) return "new";
    const messages = await readFrom(this.hub, this.engineId, sent);
    const at = messages.findIndex((message) => sent.includes(message.id));
    if (at < 0) {
      for (const id of sent) this.sessions.drop(id);
      return "new";
    }
    const after = messages.slice(at);
    this.tell(after);
    if (!wasAnswered(after)) return "cut off";
    this.result.ok = this.result.responded = true;
    // Answered before this turn began, by what ran then.
    const { model } = after.filter((message) => message.type === "assistant" && message.model !== undefined).at(-1) ?? {};
    if (model) {
      this.answered = { providerID: model.providerID, id: model.id, variant: model.variant ?? "" };
      this.result.answeredBy = { id: fullId(model.id), ...(model.variant === undefined ? {} : { effort: model.variant }) };
    }
    return "answered";
  }

  /** Passes on what messages hold and was not told yet: their texts, their cost, how full the session is. */
  private tell(messages: StoredMessage[]): void {
    let correcting = false;
    for (const message of messages) {
      this.undelivered.delete(message.id);
      // What answers the stop hook of an earlier run is a widget written again, which that run put in its place.
      if (message.type === "user") correcting = this.sessions.unprompted(message.id) && !this.mine.has(message.id);
      if (message.type !== "assistant") continue;
      let ordinal = 0;
      const whole = message.time?.completed !== undefined && message.error?.type !== "aborted" && !correcting;
      for (const part of message.content ?? []) if (part.type === "text") this.say(`${message.id}:${ordinal++}`, whole ? part.text : undefined);
      if (message.tokens) this.step(message.id, message.model?.id ?? this.model.id, message.tokens, true);
    }
  }

  private say(key: string, text: string | undefined): void {
    if (text === undefined || this.said.has(key)) return;
    this.said.add(key);
    this.result.responded = true;
    if (text.trim() !== "") this.req.onText(text, key);
  }

  private step(id: string, model: string, tokens: Tokens, own: boolean): void {
    this.sessions.addCost(this.sessionId, id, costOf(model, tokens));
    if (!own) return;
    this.result.responded = true;
    // A step cut off before it was counted says nothing of how full the session is.
    if (totalOf(tokens) > 0) this.tokens = tokens;
  }

  private async send(one: Pushed): Promise<void> {
    const id = this.sessions.message(this.sessionId, one.promptId);
    this.undelivered.set(id, one.promptId);
    this.lastSent = id;
    this.firstSent ||= id;
    this.mine.add(id);
    const files = one.images?.map((image, index) => ({ uri: `data:${image.mediaType};base64,${image.data}`, name: `image-${index + 1}` }));
    for (let tries = 1; ; tries += 1) {
      try {
        await this.hub.api("POST", `/api/session/${this.engineId}/prompt`, { body: { id, text: one.text, delivery: "steer", ...(files?.length ? { files } : {}) } });
        return;
      } catch (error) {
        // The same ID again adds nothing, so an answer that was lost is asked for again.
        if (tries < 3 && !(error instanceof EngineApiError) && this.hub.engine.current) {
          await wait(200 * tries);
          continue;
        }
        this.sessions.drop(id);
        throw error;
      }
    }
  }

  push(text: string, images?: ImageInput[], promptId?: string, typed?: boolean): boolean {
    if (this.closed || this.stopping || this.guard) return false;
    const one = { text, images, promptId, typed };
    if (this.sent) this.pushNow(one);
    else this.early.push(one);
    return true;
  }

  private pushNow(one: Pushed): void {
    // Held open from here on: the turn does not end before this was read.
    const token = `sending:${Math.random()}`;
    this.undelivered.set(token, one.promptId);
    void this.textOf({ prompt: one.text, typed: one.typed })
      .then((text) => (this.stopping || this.closed ? Promise.reject(new Error("the turn is over")) : this.send({ ...one, text })))
      .then(
        () => void this.undelivered.delete(token),
        (error) => {
          // Kept as not delivered: the row it came from waits for the next turn.
          if (!this.closed) console.error(`[${this.o.clot}] a message did not reach the running turn: ${problem(error)}`);
          this.undelivered.delete(token);
          if (one.promptId !== undefined) this.failed.push(one.promptId);
          this.reread();
        },
      );
  }
  private failed: string[] = [];

  stop(): void {
    if (this.stopping || this.closed) return;
    this.stopping = true;
    if (!this.sent) return this.end();
    const { hub, engineId } = this;
    const cleaned = Promise.allSettled([
      cancelInbox(hub, engineId),
      hub.api("POST", `/api/session/${engineId}/interrupt`),
      this.stopBelow(),
      hub.hands.shell.killTurn(this.o.clot, this.shellSession),
    ]).then(() => {
      if (hub.cleaning.get(engineId) === cleaned) hub.cleaning.delete(engineId);
    });
    hub.cleaning.set(engineId, cleaned);
    // Claude's process can hold the interrupt back while a tool of its own runs: it is ended by the ID it names on its command line.
    this.killTimer = setTimeout(() => this.claudeId !== undefined && void hub.engine.killClaude(this.claudeId).catch((error) => console.error(`[${this.o.clot}] ending Claude's process failed: ${problem(error)}`)), this.o.stopKillMs ?? 5_000);
    this.stopTimer = setTimeout(() => this.finish(), this.d.stopMs ?? STOP_MS);
  }

  /** Ends the subagents and what they left running, quietly: a notice of their end would wake the session. */
  private async stopBelow(): Promise<void> {
    const { hub, engineId } = this;
    try {
      const { data } = await hub.api<{ data: { id: string }[] }>("GET", `/api/experimental/job?sessionID=${engineId}&descendants=true&status=running`);
      await Promise.all(data.map(({ id }) => hub.api("POST", `/api/experimental/job/${id}/cancel?quiet=true`).catch(() => undefined)));
      for (const id of await hub.childrenBelow(engineId)) await hub.api("POST", `/api/session/${id}/interrupt`).catch(() => undefined);
      await clear(hub, engineId);
    } catch {
      // The next turn clears the session before it starts.
    }
  }

  private get shellSession(): string {
    return this.req.newSessionId ?? this.req.resume ?? this.engineId;
  }

  private finish(): void {
    this.closed = true;
    this.end();
  }

  /** Leaves nothing of the turn running. */
  private async leave(): Promise<void> {
    const { hub, engineId } = this;
    if (engineId === "") return;
    const up = hub.engine.current !== undefined;
    if (up && this.unwaited.size > 0) {
      // Quietly: a notice of their end would wake the session.
      await Promise.all([...this.unwaited].map((id) => hub.api("POST", `/api/experimental/job/${id}/cancel?quiet=true`).catch(() => undefined)));
    }
    hub.remove(engineId, this);
    if (this.usedShell) await hub.hands.shell.killTurn(this.o.clot, this.shellSession);
  }

  onOutage(): void {
    if (!this.stopping) this.result.interrupted = true;
    this.result.ok = false;
    this.finish();
  }

  onChild(event: EngineEvent): void {
    const { tokens, assistantMessageID, model } = event.data;
    if (tokens) this.step(assistantMessageID, model?.id ?? this.model.id, tokens as Tokens, false);
  }

  onStep(): { stop?: boolean } {
    const { guard } = this;
    if (!guard) return {};
    const first = guard.requests === 0;
    if (guard.exhausted || (!first && !guard.afterBatch())) return { stop: true };
    // What a request holds is told only at its end. Until then: all that came before it, and what was given back since.
    guard.observe({ type: "message_start", message: { usage: { input_tokens: guard.expect() } } });
    return {};
  }

  async onIdle(background: Requests["idle"]["in"]["background"]): Promise<{ goOn?: string; id?: string }> {
    // What a subagent left running wakes the subagent, not this session.
    this.waiting = background.filter((job) => job.kind === "subagent" || (job.sessionID === this.engineId && !this.unwaited.has(String(job.shellID)))).length;
    if (this.req.role !== "main" || !this.req.onStop || this.waiting > 0 || this.stopping) return {};
    const messages = await this.readTurn();
    this.tell(messages);
    const texts = messages.filter((message) => message.type === "assistant").at(-1)?.content?.filter((part) => part.type === "text" && part.text?.trim());
    const goOn = await this.req.onStop({ lastMessage: texts?.at(-1)?.text }).catch((error) => {
      console.error(`[${this.o.clot}] the stop hook failed:`, error);
      return undefined;
    });
    if (goOn === undefined || this.stopping) return {};
    const id = this.sessions.message(this.sessionId, undefined);
    this.mine.add(id);
    return { goOn, id };
  }
  /** The messages this turn sent, its stop hook's among them. */
  private mine = new Set<string>();

  private async readTurn(): Promise<StoredMessage[]> {
    const messages = await readFrom(this.hub, this.engineId, [this.firstSent]);
    return messages[0]?.id === this.firstSent ? messages : [];
  }

  reread(): void {
    this.lastEvent = Date.now();
    this.reading = this.reading
      .then(async () => {
        if (this.closed || !this.sent) return;
        const active = (await this.hub.api<{ data: Record<string, unknown> }>("GET", "/api/session/active")).data;
        const messages = await this.readTurn();
        this.tell(messages);
        if (this.closed || this.engineId in active) return;
        const at = messages.findIndex((message) => message.id === this.lastSent);
        const last = messages.slice(Math.max(0, at)).filter((message) => message.type === "idle").at(-1);
        if (last) this.over(last.outcome ?? "failed", last.error);
      })
      .catch((error) => {
        if (missingSession(error)) {
          this.result.missing = true;
          this.finish();
        }
      });
  }

  /** The session's execution ended. The turn did only when nothing is on its way to it and nothing it waits for still runs. */
  private over(outcome: "succeeded" | "failed" | "interrupted", error?: SessionFailure): void {
    if (this.closed) return;
    if (this.stopping) return this.finish();
    if (outcome === "succeeded") {
      if (this.undelivered.size > 0 || this.waiting > 0) return;
      this.result.ok = true;
      return this.finish();
    }
    if (outcome === "interrupted") {
      // Not by this turn: the plugin did it while no daemon was there, or the budget's guard.
      if (this.guard?.exhausted) this.result.ok = false;
      else this.result.interrupted = true;
      return this.finish();
    }
    if (error && this.guard && isTooLong(error)) this.guard.halt();
    else if (error) {
      // A refusal for the limit is no finished step: what it says of Claude's windows comes with the error.
      const state = planOfProvider(this.model.providerID) === "claude" ? rateLimitOf(error) : undefined;
      if (state) this.o.onRateLimit?.(state);
      const limit = limitOf(error, this.hub.planOf(this.model));
      if (limit) this.result.limit = limit;
      else if (isAuth(error)) this.authFailed();
      if (!limit) console.error(`[${this.o.clot}] the engine's turn failed: ${error.type}: ${error.message.slice(0, 300)}`);
    }
    this.finish();
  }

  /** The sign-in was refused. Where that is put right meanwhile the turn is run again; on the server's own token only a person can. */
  private authFailed(): void {
    if (this.o.onAuthError?.() === "again") this.result.interrupted = true;
    else if (planOfProvider(this.model.providerID) === "claude") this.say(`auth:${this.firstSent}`, DEAD_TOKEN_MESSAGE);
  }

  onEvent({ type, data }: EngineEvent): void {
    this.lastEvent = Date.now();
    if (this.closed) return;
    const { req, guard } = this;
    const key = `${data.assistantMessageID}:${data.ordinal}`;
    switch (type) {
      case "session.inbox.delivered":
        this.undelivered.delete(data.inboxID);
        return;
      case "session.text.started":
        guard?.observe({ type: "content_block_start", content_block: { type: "text" } });
        return;
      case "session.text.delta":
        if (req.role === "main" && !this.stopping) req.onTextDelta?.(key, data.delta);
        return;
      case "session.text.ended":
        this.claudeId = data.native?.["claude-agent"]?.sessionID ?? data.native?.sessionID ?? this.claudeId;
        this.written.push({ key, text: data.text });
        return;
      case "session.tool.input.started":
        this.sayWritten();
        this.names.set(data.id, data.name);
        guard?.observe({ type: "content_block_start", content_block: { type: "tool_use" } });
        return;
      case "session.tool.called":
        // A call cut off in the middle: Claude Code refuses it itself and asks again on its own, which no budget is asked about.
        if (guard && !guard.exhausted && (data.input as Record<string, unknown> | undefined)?.__unparsedToolInput !== undefined) {
          guard.halt();
          void this.hub.api("POST", `/api/session/${this.engineId}/interrupt`).catch(() => undefined);
        }
        return this.called(data.id, data.input as Record<string, unknown>);
      case "session.tool.success": {
        const name = this.names.get(data.id);
        const shellID = data.metadata?.shellID as string | undefined;
        if (name === "shell" && shellID !== undefined && this.unwaitedCalls.has(data.id)) this.unwaited.add(shellID);
        return;
      }
      case "session.tool.failed":
        if (JSON.stringify(data.error ?? "").includes("Refused:")) this.commands.delete(data.id);
        this.files.delete(data.id);
        return;
      case "session.step.streamed":
        // The reply's size is not known yet: it is taken to be as long as one may be.
        if (guard) guard.observe({ type: "message_delta", delta: { stop_reason: this.toolsInStep > 0 ? "tool_use" : "end_turn" }, usage: { output_tokens: guard.budget.maxOutput } });
        return;
      case "session.step.started":
        this.toolsInStep = 0;
        return;
      case "session.step.ended":
      case "session.step.failed": {
        if (type === "session.step.failed" && data.error?.type === "aborted") this.written = [];
        else this.sayWritten();
        const tokens = data.tokens as Tokens | undefined;
        if (tokens) this.step(data.assistantMessageID, this.model.id, tokens, true);
        const state = parseRateLimit({ type: "rate_limit_event", rate_limit_info: data.native?.rateLimit ?? data.native?.["claude-agent"]?.rateLimit });
        if (state) {
          this.hub.claudeSaid(state);
          this.o.onRateLimit?.(state);
        }
        if (guard && tokens) {
          const input = tokens.input + tokens.cache.read + tokens.cache.write;
          // Late, when the next request has begun: the estimate it began with stays.
          if ((this.stepsDone += 1) === guard.requests) guard.measured(input, tokens.output + tokens.reasoning);
          if (data.finish === "length") guard.observe({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: tokens.output } });
        }
        return;
      }
      case "session.usage.recorded":
        if (data.source === "compaction") this.step(`compaction:${JSON.stringify(data.tokens)}:${this.result.compactions}`, this.model.id, data.tokens as Tokens, false);
        return;
      case "session.compaction.ended":
        this.result.compactions = (this.result.compactions ?? 0) + 1;
        return;
      case "session.execution.succeeded":
        return this.over("succeeded");
      case "session.execution.failed":
        return this.over("failed", data.error as SessionFailure);
      case "session.execution.interrupted":
        return this.over("interrupted");
      case "session.deleted":
        this.result.missing = true;
        return this.finish();
    }
  }
  private toolsInStep = 0;
  private stepsDone = 0;

  private sayWritten(): void {
    for (const { key, text } of this.written.splice(0)) this.say(key, text);
  }

  private called(id: string, input: Record<string, unknown>): void {
    this.toolsInStep += 1;
    const tool = this.names.get(id) ?? "";
    if (tool === "shell") {
      this.usedShell = true;
      this.commands.set(id, String(input.command));
      if (input.background === true || input.persistent === true) this.unwaitedCalls.add(id);
    }
    const [call] = canonical(tool, input, this.cwd, this.live.skillName) ?? [{ name: tool, input }];
    if (!call) return;
    this.changed(id, tool, input);
    this.req.onStep?.(stepOf(call));
    this.req.onToolUse?.({ name: call.name, input: call.input });
  }

  /** What an edit changes, by its input: the lines it takes away and puts there. */
  private changed(id: string, tool: string, input: Record<string, unknown>): void {
    const lines = (text: unknown) => (typeof text !== "string" || text === "" ? 0 : text.replace(/\n$/, "").split("\n").length);
    const add = (path: string, added: number, removed: number) => void this.files.set(`${id}`.concat(this.files.has(id) ? `:${this.files.size}` : ""), { path, added, removed });
    if (tool === "write") add(String(input.path), lines(input.content), 0);
    if (tool === "edit") add(String(input.path), lines(input.newString), lines(input.oldString));
    if (tool !== "patch") return;
    try {
      for (const hunk of parsePatch(String(input.patchText))) {
        if (hunk.type === "add") add(hunk.path, lines(hunk.contents), 0);
        else if (hunk.type === "update") add(hunk.movePath ?? hunk.path, ...hunk.chunks.reduce<[number, number]>(([a, r], { oldLines, newLines }) => [a + newLines.filter((line) => !oldLines.includes(line)).length, r + oldLines.filter((line) => !newLines.includes(line)).length], [0, 0]));
      }
    } catch {
      // It was refused, so it changed nothing.
    }
  }

  private activity(): TurnActivity {
    const files = new Map<string, { path: string; added: number; removed: number }>();
    for (const one of this.files.values()) {
      const path = one.path.startsWith(`${this.cwd}/`) ? one.path.slice(this.cwd.length + 1) : one.path;
      const sum = files.get(path) ?? { path, added: 0, removed: 0 };
      files.set(path, { path, added: sum.added + one.added, removed: sum.removed + one.removed });
    }
    return { files: [...files.values()], commands: [...this.commands.values()] };
  }
}
