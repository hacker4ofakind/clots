import path from "node:path";
import { randomUUID } from "node:crypto";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Effort, LimitInfo, TurnActivity } from "../types.js";
import type { DaemonTools, WorkerTools } from "../tools.js";
import { isClapboardFile } from "../clapboards/hook.js";
import { AUDIT_TOOL_SERVER, CREDENTIALS_REFUSAL, DAEMON_TOOL_SERVER, isMemoryPath, lockDecision, MEMORY_REFUSAL, mentionsCredentials, memoryReads, type Verdict } from "./command-check.js";
import { ruleRefusal, type TurnRules } from "../permissions/gate.js";
import type { ResolvedRules, ValidRule } from "../permissions/rules.js";
import { isConnectorTool } from "@clots/ui-api-schemas";
import { WORKER_TOOL_SERVER } from "./tool-server.js";
import { confinedToolSpecs } from "../audit/tool-specs.js";
import type { ConfinedTools } from "../audit/tools.js";
import type { TurnGuard } from "../audit/budget.js";
import { inMainCheckout, killSession, makeSpawn } from "./container.js";
import type { RateLimitState } from "./usage.js";
import type { Reading, UsageSnapshot } from "../gates.js";
import { guardCommand, pushVerdict, type GuardContext } from "./worker-guard.js";

interface TurnBase {
  /** Set to continue an existing session. */
  resume?: string;
  /** Set to start a new session with this ID. Exactly one of resume and newSessionId is set. */
  newSessionId?: string;
  prompt: string;
  effort: Effort;
  /** The full model ID. */
  model: string;
  /** Overrides the runner's directory. */
  cwd?: string;
  /** Overrides what the runner adds to Claude Code's own system prompt. */
  systemPrompt?: string;
  /** Called with each piece of text the session writes, whole. `key` ties it to the deltas that were streamed for it. */
  onText: (text: string, key?: string) => void;
  /** Called with the text of a reply as it is written, under a key that its `onText` repeats. Setting it turns partial messages on. */
  onTextDelta?: (key: string, delta: string) => void;
  /** Called for each tool call the session makes itself (not its subagents). */
  onToolUse?: (block: { name: string; input: unknown }) => void;
  /** Called for each tool call the session makes itself (not its subagents), with a short name for it. */
  onStep?: (step: string) => void;
  /** Images that go with the prompt, as base64. */
  images?: ImageInput[];
  /** The inbox row the turn runs. A runner that keeps a record of its own knows by it what became of an earlier run of the same row. */
  rowId?: string;
  /** The UUID the first prompt is sent under (`promptIdOf` of its chat message), which the transcript keeps. */
  promptId?: string;
  /** The prompt is a chat message the user typed. Any other can hold a stranger's text, in which no mention of a file is followed. */
  typed?: boolean;
  /** What the daemon puts ahead of the prompt, which can quote a stranger. It is kept apart from what the user typed. */
  context?: string;
  /** How a call an ask rule covers is put to the user. Without it such a call is refused. */
  calls?: CallGate;
}

/**
 * The user's say over calls made inside a session, which the daemon cannot run itself: the session calls again, with the same arguments,
 * and the yes is taken then.
 */
export interface CallGate {
  /** Takes the user's yes to exactly this call, if there is one: it may then run, once. */
  take(call: { name: string; args: Record<string, unknown>; cwd?: string }): boolean;
  /** Puts a call an ask rule covers to the user; `rule` is undefined when which one could not be told. Returns what the session is told. */
  askRule(call: { name: string; args: Record<string, unknown>; cwd?: string }, rule: ValidRule | undefined): Promise<string>;
}

/** The Clot's permission rules, for its sessions. */
export interface RunnerPermissions {
  /** Read at each call: a change applies to the call after it. */
  rules(): ResolvedRules;
}

/** An image the user attached. */
export interface ImageInput {
  mediaType: string;
  /** Base64. */
  data: string;
}

/** A main session turn, always under the lock: it reads and looks things up, and changes nothing but its memory. */
export interface MainTurnRequest extends TurnBase {
  role: "main";
  /** The daemon's tools for this turn. They run in the daemon, and are made for the turn so that they know what kind it is. */
  tools?: DaemonTools;
  /** What the session's system prompt says of the Clots, appended after the Clot's own prompt. Only the turn that creates a session sets its prompt: on a resume Claude Code keeps the one the session began with. */
  roster?: string;
  /**
   * A keep-warm or side turn: every tool call is refused. The tools stay in the request so that its prefix is the one
   * the Clot's other turns send, which is what is cached.
   */
  noTools?: boolean;
  /**
   * A side session: a fork of the `resume` session that is never saved, so that session sees neither the question nor the answer.
   * With no session to resume, a new unsaved one, and `newSessionId` is `id`. `id` is the side session's own: it is what its
   * process is found by when it is stopped, never the session it forked. Aborting `abort` ends the process.
   */
  side?: { id: string; abort: AbortController };
  /** Called once the session has begun: by then a resumed session's transcript has been read. */
  onBegin?: () => void;
  /**
   * Asked when the session is about to end its turn. An answer sends the turn on, with the text as the reason (the Claritee checker's
   * errors, so that a widget is written again); undefined lets it end. `lastMessage` is the text of the session's last reply.
   */
  onStop?: (info: { lastMessage?: string }) => Promise<string | undefined>;
  /** Called with the memory entries a call of this turn read. Bound to the turn's session and input, however late it is called. */
  onRead?: (files: string[]) => void;
  /**
   * A turn of a session that is closing: an audit, a discussion of one of its cards, or its recap. No built-in tool, no other
   * MCP server, no project setting, hook, plugin or memory of its own: only `tools`, when it has any.
   */
  confined?: Confinement;
}

export interface Confinement {
  tools?: ConfinedTools;
  /** Holds the turn to its budget. */
  guard?: TurnGuard;
}

/** A worker's turn: it works freely in its own directory, behind the worker guard. */
export interface WorkerTurnRequest extends TurnBase {
  role: "worker";
  cwd: string;
  systemPrompt: string;
  guard: GuardContext;
  workerTools: WorkerTools;
  onStep: (step: string) => void;
  /** Extra environment for the session: the worker's own PORT. */
  env?: Record<string, string>;
}

export type TurnRequest = MainTurnRequest | WorkerTurnRequest;

export interface TurnResult {
  sessionId: string;
  contextPercent: number;
  ok: boolean;
  limit?: LimitInfo;
  activity?: TurnActivity;
  /** Whether any model response came back. A turn that failed before one did is worth trying again. */
  responded?: boolean;
  /** The session's running cost in USD, as its last result reported it. Undefined when the turn failed before one. */
  totalCostUsd?: number;
  /** The session's context after the turn, in tokens, and the model's window. Undefined when it could not be read. */
  context?: { tokens: number; window: number };
  /** Set when the answer was there before the turn began, after an outage: the model and effort that gave it. */
  answeredBy?: { id: string; effort?: string };
  /** What this call alone cost, for a side question whose runner knows it; `totalCostUsd` is then not set. */
  ownCostUsd?: number;
  /** An outage of the runner's cut the turn off, or kept it from starting: it is run again and is no failure. */
  interrupted?: boolean;
  /** The runner has no such session any more: it has to begin again. */
  missing?: boolean;
  /** How often the session's context was compacted during the turn. */
  compactions?: number;
  /** The prompt IDs of messages `push` took that never reached the session. */
  undelivered?: string[];
}

export interface TurnHandle {
  /**
   * Feeds a message into the running turn. Returns false when the turn no longer accepts input; the message was then not delivered.
   * `promptId` is the UUID the message is sent under (`promptIdOf` of its chat message).
   * `typed` says the text is a chat message the user typed (see `TurnRequest.typed`).
   */
  push(text: string, images?: ImageInput[], promptId?: string, typed?: boolean): boolean;
  /** Ends the turn: closes its input and interrupts the session. `done` still resolves. */
  stop(): void;
  done: Promise<TurnResult>;
}

/** What `rewindSession` did to a session. */
export interface RewindResult {
  /** The session ID to go on with: the same one, the transcript being cut in place. */
  sessionId: string;
  /** False when the prompt is not in the transcript, so nothing was cut. */
  cut: boolean;
  /** True when the prompt opened the session, so the transcript is gone and the session begins again under its ID. */
  empty?: boolean;
}

export interface AgentRunner {
  /** The keys `onText` and `onTextDelta` are called with mean the same text for good, across restarts too. */
  readonly stableKeys?: boolean;
  startTurn(req: TurnRequest): TurnHandle;
  /**
   * Cuts the session's transcript to what it held before the message sent under `promptId`, with no model call.
   * Throws RewindRefusedError, changing nothing, when the part to discard holds what the daemon did not send.
   * Absent on a runner that cannot do it.
   */
  rewindSession?(sessionId: string, promptId: string): Promise<RewindResult>;
}

const NO_TOOLS_REFUSAL = "Refused: this turn uses no tools. Answer in words.";
const MAX_STEP = 120;

/** A word that can only be a program's name: no URL, path, assignment or value. */
const PLAIN_WORD = /^[a-z][a-z0-9._-]{0,39}$/i;

const PACKAGE_MANAGER = ["test", "run", "install", "ci", "build", "exec", "start", "lint", "add"];
/** The subcommands a step may name, by program. Any other second word could be an argument, and a secret. */
const SUBCOMMANDS: Record<string, Set<string>> = {
  npm: new Set(PACKAGE_MANAGER),
  pnpm: new Set(PACKAGE_MANAGER),
  yarn: new Set(PACKAGE_MANAGER),
  bun: new Set(PACKAGE_MANAGER),
  git: new Set(["status", "diff", "log", "show", "add", "commit", "push", "fetch", "pull", "checkout", "switch", "branch", "rebase", "merge", "stash", "reset", "restore", "worktree"]),
  gh: new Set(["pr", "issue", "run", "repo", "api", "auth"]),
  docker: new Set(["build", "run", "compose", "ps", "exec", "logs"]),
  cargo: new Set(["build", "test", "run", "check", "clippy", "fmt"]),
  go: new Set(["build", "test", "run", "vet", "mod"]),
};

/**
 * A short name for a tool call, shown to the user as a worker's latest step. For Bash it is the
 * program's name, and its subcommand when the program is a known one and the word one of its
 * subcommands, nothing else: a command line can hold a connection string or a token, in an
 * assignment, a URL or any argument.
 */
export function stepOf(block: { name: string; input: unknown }): string {
  if (block.name !== "Bash") return block.name;
  const command = typeof (block.input as { command?: unknown })?.command === "string" ? (block.input as { command: string }).command : "";
  const words = (command.split(/\r?\n/)[0] ?? "").trim().split(/\s+/).filter((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  const program = (words[0] ?? "").split("/").pop() ?? "";
  if (!PLAIN_WORD.test(program)) return "Bash";
  return SUBCOMMANDS[program]?.has(words[1] ?? "") ? `${program} ${words[1]}`.slice(0, MAX_STEP) : program;
}

/** The tools that run a shell command line given as `command`: each goes to the worker guard. */
const SHELL_TOOLS = new Set(["Bash", "Monitor"]);
const FILE_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);

const CHECKOUT_REFUSAL = "Refused: /workspace/repo is the main session's checkout, which a worker never changes. Work in your own worktree.";

/** Whether a worker's file tool names a file of the main checkout. A command is held off it by the kernel (docker/clot-confine.sh). */
function changesCheckout(call: { name: string; input: unknown; cwd: string }): boolean {
  const { file_path, notebook_path } = asRecord(call.input);
  return FILE_TOOLS.has(call.name) && [file_path, notebook_path].some((file) => typeof file === "string" && inMainCheckout(path.posix.resolve(call.cwd, file)));
}

/** The floor under a worker's tool calls: shell command lines go to the guard, and no tool may name the Claude sign-in files. */
export function workerFloor(toolName: string, input: unknown, guard: GuardContext): Verdict {
  if (mentionsCredentials(input)) return { ok: false, reason: CREDENTIALS_REFUSAL };
  // The folder is root's: a write would fail anyway, and this says what to do instead.
  const target = input as { file_path?: unknown; notebook_path?: unknown } | null;
  if (FILE_TOOLS.has(toolName) && (isMemoryPath(target?.file_path) || isMemoryPath(target?.notebook_path))) return { ok: false, reason: MEMORY_REFUSAL };
  if (SHELL_TOOLS.has(toolName)) {
    const command = (input as { command?: unknown } | null)?.command;
    return typeof command === "string" ? guardCommand(command, guard) : { ok: false, reason: "Refused: the command could not be read." };
  }
  return { ok: true };
}

/** The verdict on an MCP tool call, main session's or worker's alike; undefined for a tool that is not one. Only the daemon's own (`own`) run. */
export function mcpDecision(toolName: string, own: string): Verdict | undefined {
  if (!toolName.startsWith("mcp__")) return undefined;
  if (toolName.startsWith(`mcp__${own}__`)) return { ok: true };
  if (isConnectorTool(toolName)) return { ok: false, reason: `Refused: ${toolName} is not available. claude.ai connectors are not supported: suggest that the user connects the service in Settings › Integrations.` };
  return { ok: false, reason: `Refused: ${toolName} is not available. Only the daemon's tools are.` };
}

export interface RunnerOptions {
  clot: string;
  env: Record<string, string>;
  /** How long a stopped turn gets to end after its interrupt before its Claude process is killed. */
  stopKillMs?: number;
  /** The project's test command, which a locked turn may run. */
  testCommand?: string;
  /** Where turns start in the container. A Clot with a repository starts in its clone. */
  cwd?: string;
  /** What is added to Claude Code's own system prompt. */
  systemPrompt?: string;
  /** Called for every rate-limit event of every turn, whatever its status. */
  onRateLimit?: (state: RateLimitState) => void;
  /** After each tool call of a turn of this Clot: what it returns is given to the session as context (a Clapboard save that was refused). */
  afterTool?: (toolName: string, toolInput: unknown) => Promise<string | undefined>;
  /** Whether a locked session may write this `~/clapboards/` path (it is not, or does not lead through, a link out of the folder). */
  clapboardPathOk?: (path: string) => Promise<boolean>;
  /** A turn on the Claude plan was refused for its sign-in. "again": what was wrong is being put right, and the turn is run again. */
  onAuthError?: () => void | "again";
  /** The imported plugins synced into this Clot's container, for main sessions and workers. */
  pluginDirs?: () => string[];
  /** The user's imported rules, as one block of the system prompt; "" when there are none. Read as each turn starts. */
  userRules?: () => string;
  /** The ask and deny rules. Absent: none apply. */
  permissions?: RunnerPermissions;
  /** Why a call may not be made whatever the rules say: it runs a version of a skill that was replaced or removed. */
  revoked?: (toolName: string, toolInput: unknown) => string | undefined;
}

const asRecord = (input: unknown): Record<string, unknown> => (typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {});

/** One call as it comes to the lock. */
export interface CallUnderLock {
  name: string;
  input: unknown;
  callId?: string;
  /** The folder it is made in. */
  cwd: string;
  /** The session's folder, where a relative rule begins, when the call names another to run in. */
  root?: string;
  /** Its input with every link in its path followed, when that is another. */
  resolved?: Record<string, unknown>;
  /** The same for the files a shell line names. */
  links?: ReadonlyMap<string, string>;
}

/** What the lock needs of a turn beside its request. */
export interface LockContext {
  o: RunnerOptions;
  /** The permission rules, with the user's say; undefined when none apply. */
  rules: TurnRules | undefined;
}

const ruledCall = async (t: LockContext, call: CallUnderLock, o: { own: string; worktree?: string }): Promise<Verdict | undefined> =>
  t.rules && (await ruleRefusal(t.rules, call.name, asRecord(call.input), { cwd: call.cwd, root: call.root, worktree: o.worktree, own: o.own, callId: call.callId, also: call.resolved, links: call.links }));

/** The verdict on a worker's call: the guard, a push that would lose a commit, revoked skills, the permission rules, and the MCP tools' own. */
export async function workerVerdict(req: WorkerTurnRequest, t: LockContext, call: CallUnderLock): Promise<Verdict> {
  for (const input of [call.input, ...(call.resolved ? [call.resolved] : [])]) {
    const floor = workerFloor(call.name, input, req.guard);
    if (!floor.ok) return floor;
    if (!inMainCheckout(req.cwd) && changesCheckout({ name: call.name, input, cwd: call.cwd })) return { ok: false, reason: CHECKOUT_REFUSAL };
  }
  const { command } = asRecord(call.input);
  const push = typeof command === "string" ? await pushVerdict(command, req.guard) : undefined;
  if (push && !push.ok) return push;
  const gone = t.o.revoked?.(call.name, call.input);
  if (gone) return { ok: false, reason: gone };
  const refused = await ruledCall(t, call, { own: WORKER_TOOL_SERVER, worktree: req.cwd });
  if (refused) return refused;
  return mcpDecision(call.name, WORKER_TOOL_SERVER) ?? { ok: true };
}

/** A side session's question quotes a stranger: it may call nothing, whatever else its request says. */
const withoutTools = (req: MainTurnRequest): boolean => req.noTools === true || req.side !== undefined;

/** The lock's verdict on a call: an MCP tool's from mcpDecision, any other's from the lock's rules. */
function lockVerdict(req: MainTurnRequest, t: LockContext, call: Pick<CallUnderLock, "name" | "input">): Verdict {
  if (withoutTools(req)) return { ok: false, reason: NO_TOOLS_REFUSAL };
  return mcpDecision(call.name, DAEMON_TOOL_SERVER) ?? lockDecision(call.name, asRecord(call.input), t.o.testCommand);
}

/** The verdict on a main session's call: revoked skills, the lock as a floor, the permission rules, the lock's say, and where a Clapboard file really is. */
export async function mainVerdict(req: MainTurnRequest, t: LockContext, call: CallUnderLock): Promise<Verdict> {
  const { o } = t;
  const input = asRecord(call.input);
  const gone = o.revoked?.(call.name, call.input);
  if (gone) return { ok: false, reason: gone };
  // The lock is a floor: it is looked at before the rules, so that nothing it refuses is ever put to the user. An MCP tool
  // has no lock but what mcpDecision says, which comes after them.
  if (!withoutTools(req) && (call.name.startsWith("mcp__") || lockDecision(call.name, input, o.testCommand).ok)) {
    const refused = await ruledCall(t, call, { own: DAEMON_TOOL_SERVER });
    if (refused) return refused;
  }
  const verdict = lockVerdict(req, t, call);
  if (!verdict.ok) return verdict;
  if (call.resolved && !call.name.startsWith("mcp__")) {
    const there = lockDecision(call.name, call.resolved, o.testCommand);
    if (!there.ok) return there;
  }
  // A file in ~/clapboards/ may be a link to somewhere else, made by a worker: it is written only when it is what it says it is.
  const target = input.file_path;
  if ((call.name === "Write" || call.name === "Edit") && isClapboardFile(target) && o.clapboardPathOk && !(await o.clapboardPathOk(target as string))) {
    return { ok: false, reason: "Refused: that path in ~/clapboards/ is a link to somewhere else, or could not be checked." };
  }
  return verdict;
}

/** What a confined turn is refused with. */
const CONFINED_REFUSAL = "Refused: only this review's own tools run here, and nothing else can be used.";

/** The verdict on a confined turn's call: only its own tools, and the user's rules, none of which can be asked about from there. */
export async function confinedVerdict(tools: ConfinedTools | undefined, t: LockContext, call: CallUnderLock): Promise<Verdict> {
  const allowed = tools !== undefined && confinedToolSpecs(tools).some((spec) => `mcp__${AUDIT_TOOL_SERVER}__${spec.name}` === call.name);
  if (!allowed) return { ok: false, reason: CONFINED_REFUSAL };
  return (await ruledCall({ ...t, rules: t.rules && { ...t.rules, gate: undefined } }, call, { own: AUDIT_TOOL_SERVER })) ?? { ok: true };
}

/** What a call that ran is followed by: the memory it read is reported, and the daemon's note about it given back. */
export async function afterCall(req: TurnRequest, o: RunnerOptions, call: { name: string; input: unknown }): Promise<string | undefined> {
  if (req.role === "main" && !withoutTools(req)) {
    const read = memoryReads(call.name, call.input);
    if (read.length > 0) req.onRead?.(read);
  }
  return o.afterTool?.(call.name, call.input).catch((error) => {
    console.error(`[${o.clot}] the after-tool hook failed:`, error);
    return undefined;
  });
}

/**
 * Reads the account's five-hour and seven-day utilization with the SDK's experimental usage call, in
 * a container that has the sign-in, without sending a prompt. Undefined on any failure, after 20 seconds at most.
 * Only a session logged in with `claude /login` has plan limits to read.
 */
export async function readUsage(container: string, cwd: string, env: Record<string, string>): Promise<UsageSnapshot | undefined> {
  const sessionId = randomUUID();
  const abort = new AbortController();
  // Nothing is ever said to the session: its input stays open until the answer is there.
  let close = (): void => undefined;
  const closed = new Promise<void>((resolve) => (close = resolve));
  const silent = (async function* (): AsyncGenerator<SDKUserMessage> {
    await closed;
  })();
  const session = query({
    prompt: silent,
    options: { cwd, sessionId, abortController: abort, spawnClaudeCodeProcess: makeSpawn({ container, cwd, env }) },
  });
  const timer = setTimeout(() => {
    abort.abort();
    void killSession(container, sessionId);
  }, 20_000);
  try {
    return parseUsageAnswer(await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), Date.now());
  } catch {
    void killSession(container, sessionId);
    return undefined;
  } finally {
    clearTimeout(timer);
    close();
  }
}

interface UsageWindow {
  utilization: number | null;
  resets_at: string | null;
}

/** The five-hour and seven-day windows of a usage answer, in percent and milliseconds. A window with no utilization or no reset time is left out. */
export function parseUsageAnswer(answer: { rate_limits_available?: boolean; rate_limits?: { five_hour?: UsageWindow | null; seven_day?: UsageWindow | null } | null }, readAt: number): UsageSnapshot | undefined {
  const limits = answer.rate_limits;
  if (!answer.rate_limits_available || !limits) return undefined;
  const reading = (w: UsageWindow | null | undefined): Reading | undefined => {
    if (!w || typeof w.utilization !== "number" || typeof w.resets_at !== "string") return undefined;
    const resetsAt = Date.parse(w.resets_at);
    return Number.isNaN(resetsAt) ? undefined : { percent: w.utilization, resetsAt, readAt };
  };
  const fiveHour = reading(limits.five_hour);
  const sevenDay = reading(limits.seven_day);
  if (!fiveHour && !sevenDay) return undefined;
  return { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) };
}
