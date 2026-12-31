import { randomUUID } from "node:crypto";
import { query, type McpServerStatus, type Options, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Effort, LimitInfo, TurnActivity } from "../types.js";
import { ActivityCollector } from "./activity.js";
import type { DaemonTools, WorkerTools } from "../tools.js";
import { isClapboardFile } from "../clapboards/hook.js";
import { DEAD_TOKEN_MESSAGE } from "./claude-account.js";
import { AUDIT_TOOL_SERVER, CREDENTIALS_REFUSAL, DAEMON_TOOL_SERVER, hookAnswer, isMemoryPath, LOCK_REMOVED_TOOLS, lockDecision, MEMORY_REFUSAL, mentionsCredentials, memoryReads, REMOVED_TOOLS, sweepDecision, type Verdict } from "./command-check.js";
import { connectorTools, findConnectorTool, isClaudeAiConnector, ownServerAlone, settledStatus, stillConnecting, waitForConnectors, type Connectors } from "./connectors.js";
import { memoryDir } from "./memory-folder.js";
import { askRuleFor, ruleAsked, ruleRefusal, type TurnRules } from "../permissions/gate.js";
import { FIRST_PUSH_TIMEOUT_MS, pushRules, type LiveQueries } from "../permissions/live.js";
import type { NativeRules, ResolvedRules, ValidRule } from "../permissions/rules.js";
import { confinedToolServer, toolServer, WORKER_TOOL_SERVER, workerToolServer } from "./tool-server.js";
import { confinedToolSpecs } from "../audit/tool-specs.js";
import type { ConfinedTools } from "../audit/tools.js";
import { MAX_REQUESTS, type TurnGuard } from "../audit/budget.js";
import { containerName, deleteSession, killSession, makeSpawn, PLUGIN_DIR, readSession, sessionExists, truncateSession } from "./container.js";
import { planCut } from "./rewind.js";
import { CLOT_SYSTEM_PROMPT, PR_ATTRIBUTION } from "./prompts.js";
import { InputQueue } from "./input-queue.js";
import { isSuccessfulResult, isTurnActivity, TurnTracker } from "./turn-tracker.js";
import { parseRateLimit, type RateLimitState } from "./usage.js";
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
  /**
   * The prompt is a chat message the user typed. Only then does Claude Code expand its `@path` and `@server:resource` mentions,
   * which it does before the model runs, past every lock and hook: any other prompt can hold a stranger's text, and goes verbatim.
   * A typed one also gets the CLI's turn-start context (skill and tool listings, nested CLAUDE.md), which a verbatim one only gets
   * after its first tool call.
   */
  typed?: boolean;
  /**
   * What the daemon puts ahead of the prompt, which can quote a stranger. It goes as a text block of its own: Claude Code reads
   * mentions from a message's last text block only, so none is read here even when the prompt is typed.
   */
  context?: string;
  /** How a call that needs the user's say (a connector's write, an ask rule's) is put to them. Without it such a call is refused. */
  calls?: CallGate;
}

/** A call of a claude.ai connector's tool, exactly as the session made it. */
export interface ConnectorCall {
  /** The name the session calls it by: `mcp__<server>__<tool>`. */
  name: string;
  server: string;
  tool: string;
  args: Record<string, unknown>;
  description: string;
}

/**
 * The user's say over calls made inside a session, which the daemon cannot run itself: the session calls again, with the same arguments,
 * and the yes is taken then.
 */
export interface CallGate {
  /** Takes the user's yes to exactly this call, if there is one: it may then run, once. */
  take(call: { name: string; args: Record<string, unknown>; cwd?: string }): boolean;
  /** Puts a connector's write to the user. Returns what the session is told. */
  ask(call: ConnectorCall): Promise<string>;
  /** Puts a call an ask rule covers to the user; `rule` is undefined when which one could not be told. Returns what the session is told. */
  askRule(call: { name: string; args: Record<string, unknown>; cwd?: string }, rule: ValidRule | undefined): Promise<string>;
}

/** The Clot's permission rules, for its sessions. */
export interface RunnerPermissions {
  /** Read at each call: a change applies to the call after it. */
  rules(): ResolvedRules;
  /** What Claude Code is given to match itself. */
  native(): NativeRules;
  /** Where running sessions are kept, to be given a change at once. */
  live: LiveQueries;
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
  /** How many requests it may make by itself after a reply, which a confined turn's budget keeps room for; `CHAIN` when not said. */
  readonly unasked?: number;
  startTurn(req: TurnRequest): TurnHandle;
  /**
   * Cuts the session's transcript to what it held before the message sent under `promptId`, with no model call.
   * Throws RewindRefusedError, changing nothing, when the part to discard holds what the daemon did not send.
   * Absent on a runner that cannot do it.
   */
  rewindSession?(sessionId: string, promptId: string): Promise<RewindResult>;
}

/** How the runner reads and cuts a session's transcript in the Clot's container. */
export interface SessionIo {
  read(container: string, sessionId: string): Promise<string | undefined>;
  truncate(container: string, sessionId: string, keepLines: number): Promise<void>;
}

/**
 * A session that is not a turn of a Clot: it answers once, with JSON that fits a schema, and leaves nothing
 * behind. The sweep runs one to read the claude.ai connectors, which hold what strangers wrote.
 */
export interface OneOffRequest {
  /** Built once the connectors are known: their names, as the MCP status gives them. */
  prompt: string | ((connectors: string[]) => string);
  systemPrompt: string;
  model: string;
  effort: Effort;
  cwd?: string;
  schema: Record<string, unknown>;
  timeoutMs: number;
}

export interface OneOffResult {
  ok: boolean;
  /** The structured output of a successful run. */
  output?: unknown;
  totalCostUsd?: number;
  limit?: LimitInfo;
  error?: string;
  /** The connectors the session could read from, by the names the MCP status gave. */
  connectors?: string[];
}

export const ONE_OFF_MAX_TURNS = 30;

const NO_TOOLS_REFUSAL = "Refused: this turn uses no tools. Answer in words.";
const CWD = "/workspace/repo";
const MAX_STEP = 120;

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
type ImageType = (typeof IMAGE_TYPES)[number];

/** A streamed message. Unless the user typed it, the CLI delivers its text as written (see `TurnRequest.typed`). The text stays the last block (see `TurnRequest.context`). */
function userMessage(text: string, images: ImageInput[] = [], promptId?: string, typed?: boolean, context?: string): SDKUserMessage {
  const valid = images.filter((image): image is ImageInput & { mediaType: ImageType } => (IMAGE_TYPES as readonly string[]).includes(image.mediaType));
  const extra = { ...(promptId === undefined ? {} : { uuid: promptId as SDKUserMessage["uuid"] }), ...(typed ? {} : { client_composed: true as const }) };
  const before = context === undefined || context === "" ? [] : [{ type: "text" as const, text: `${context}\n\n` }];
  if (valid.length === 0 && before.length === 0) return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, ...extra };
  const content = [...valid.map((image) => ({ type: "image" as const, source: { type: "base64" as const, media_type: image.mediaType, data: image.data } })), ...before, { type: "text" as const, text }];
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null, ...extra };
}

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

type HookAnswer = { hookSpecificOutput?: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } };

/** The tools that run a shell command line given as `command`: each goes to the worker guard. */
const SHELL_TOOLS = new Set(["Bash", "Monitor"]);
const FILE_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);

/**
 * The answer of the hook that runs before every tool call of a worker, apart from MCP tools (`mcpDecision`): shell command lines,
 * from Bash or Monitor, go to the guard, and no tool may name the Claude sign-in files.
 */
export function workerHookAnswer(toolName: string, input: unknown, guard: GuardContext): HookAnswer {
  if (mentionsCredentials(input)) return hookAnswer({ ok: false, reason: CREDENTIALS_REFUSAL });
  // The folder is root's: a write would fail anyway, and this says what to do instead.
  const target = input as { file_path?: unknown; notebook_path?: unknown } | null;
  if (FILE_TOOLS.has(toolName) && (isMemoryPath(target?.file_path) || isMemoryPath(target?.notebook_path))) return hookAnswer({ ok: false, reason: MEMORY_REFUSAL });
  if (SHELL_TOOLS.has(toolName)) {
    const command = (input as { command?: unknown } | null)?.command;
    if (typeof command !== "string") return hookAnswer({ ok: false, reason: "Refused: the command could not be read." });
    return hookAnswer(guardCommand(command, guard));
  }
  return {};
}

/** Reads a turn's MCP status once, and again when a tool is not in it (a connector that finished connecting since). */
export class McpStatusCache {
  private last: Promise<McpServerStatus[]> | undefined;

  constructor(private read: () => Promise<McpServerStatus[]>) {}

  get(fresh = false): Promise<McpServerStatus[]> {
    if (fresh || this.last === undefined) this.last = this.read().catch(() => []);
    return this.last;
  }
}

/**
 * The verdict on an MCP tool call, main session's or worker's alike; undefined for a tool that is not an MCP tool. The session's own
 * daemon server (`own`) runs, unless another server shares its name. A claude.ai connector's tool that declares itself read-only runs;
 * any other is put to the user through `gate`, and runs once they allowed exactly that call. Any other MCP server's tool is refused.
 * `granted` keeps, for the turn, the ids of the calls a yes let through, so the permission callback that may follow for the same
 * call (`callId`) does not ask again: a yes is taken once.
 */
export async function mcpDecision(toolName: string, input: Record<string, unknown>, o: { own: string; status: McpStatusCache; gate?: CallGate; granted: Set<string>; callId?: string }): Promise<Verdict | undefined> {
  if (!toolName.startsWith("mcp__")) return undefined;
  if (toolName.startsWith(`mcp__${o.own}__`)) {
    return ownServerAlone(await o.status.get(), o.own) ? { ok: true } : { ok: false, reason: `Refused: another MCP server is named ${o.own}, so none of its tools is called. Tell the user.` };
  }
  const found = findConnectorTool(await o.status.get(), toolName) ?? findConnectorTool(await o.status.get(true), toolName);
  if (!found) return { ok: false, reason: `Refused: ${toolName} is not available. Only the daemon's tools and those of the user's claude.ai connectors are.` };
  if (found.readOnly) return { ok: true };
  const call: ConnectorCall = { name: toolName, server: found.server, tool: found.tool, args: input, description: found.description };
  if (o.callId !== undefined && o.granted.has(o.callId)) return { ok: true };
  if (o.gate?.take(call)) {
    if (o.callId !== undefined) o.granted.add(o.callId);
    return { ok: true };
  }
  if (!o.gate) return { ok: false, reason: `Refused: ${found.tool} on ${found.server} may change things, and it cannot be put to the user from this turn.` };
  return { ok: false, reason: await o.gate.ask(call) };
}

export interface RunnerOptions {
  clot: string;
  env: Record<string, string>;
  graceMs?: number;
  /** How long a stopped turn gets to end after its interrupt (a running tool may not heed it) before its Claude Code process is killed. */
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
  /** Reads and cuts transcripts for `rewindSession`; the Clot's container by default. */
  sessionIo?: SessionIo;
  /** Called once for each turn or one-off run on the Claude sign-in that ends in an authentication error: that sign-in may no longer work. */
  onAuthError?: () => void;
  /** The imported plugins synced into this Clot's container, for main sessions and workers. One-off sessions get none. */
  pluginDirs?: () => string[];
  /** The user's imported rules, as one block of the system prompt; "" when there are none. Read as each turn starts. */
  userRules?: () => string;
  /** The ask and deny rules. Absent: none apply. */
  permissions?: RunnerPermissions;
  /** Why a call may not be made whatever the rules say: it runs a version of a skill that was replaced or removed. */
  revoked?: (toolName: string, toolInput: unknown) => string | undefined;
}

/** What Claude Code says when the login it has is missing or dead (see tests/fixtures/claude-login/auth-error-*.jsonl). */
const AUTH_ERROR_TEXT = /^(Not logged in|Failed to authenticate)/;

/** Whether a message from a session reports a missing or dead login: the assistant message flagged `authentication_failed`, or the failed result carrying its text. */
export function isAuthError(message: SDKMessage): boolean {
  if (message.type === "assistant") return message.error === "authentication_failed";
  if (message.type === "result") {
    const m = message as { is_error?: unknown; result?: unknown };
    return m.is_error === true && typeof m.result === "string" && AUTH_ERROR_TEXT.test(m.result);
  }
  return false;
}

type PostToolAnswer = { hookSpecificOutput?: { hookEventName: "PostToolUse"; additionalContext: string } };

/** The answer of the hook that runs after every tool call: the daemon's note about what the call did, when it has one. */
async function postToolAnswer(o: RunnerOptions, hook: { tool_name: string; tool_input: unknown }): Promise<PostToolAnswer> {
  const context = await o.afterTool?.(hook.tool_name, hook.tool_input).catch((error) => {
    console.error(`[${o.clot}] the after-tool hook failed:`, error);
    return undefined;
  });
  return context === undefined ? {} : { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } };
}

/** What a turn's hooks read from its running session: its MCP status, and the connector calls a yes let through. */
export interface TurnLive {
  status: McpStatusCache;
  granted: Set<string>;
}

const asRecord = (input: unknown): Record<string, unknown> => (typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {});

/** One call as it comes to the lock, on either engine. */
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
}

/** What the lock needs of a turn beside its request. */
export interface LockContext {
  o: RunnerOptions;
  live: TurnLive;
  /** The permission rules, with the user's say; undefined when none apply. */
  rules: TurnRules | undefined;
}

const ruledCall = async (t: LockContext, call: CallUnderLock, o: { own: string; worktree?: string }): Promise<Verdict | undefined> =>
  t.rules && (await ruleRefusal(t.rules, call.name, asRecord(call.input), { cwd: call.cwd, root: call.root, worktree: o.worktree, own: o.own, callId: call.callId, also: call.resolved }));

/** The verdict on a worker's call: the guard, a push that would lose a commit, revoked skills, the permission rules, and the MCP tools' own. */
export async function workerVerdict(req: WorkerTurnRequest, t: LockContext, call: CallUnderLock): Promise<Verdict> {
  for (const input of [call.input, ...(call.resolved ? [call.resolved] : [])]) {
    const answer = workerHookAnswer(call.name, input, req.guard);
    if (answer.hookSpecificOutput) return { ok: false, reason: answer.hookSpecificOutput.permissionDecisionReason };
  }
  const { command } = asRecord(call.input);
  const push = typeof command === "string" ? await pushVerdict(command, req.guard) : undefined;
  if (push && !push.ok) return push;
  const gone = t.o.revoked?.(call.name, call.input);
  if (gone) return { ok: false, reason: gone };
  const refused = await ruledCall(t, call, { own: WORKER_TOOL_SERVER, worktree: req.cwd });
  if (refused) return refused;
  return (await mcpDecision(call.name, asRecord(call.input), { own: WORKER_TOOL_SERVER, status: t.live.status, gate: req.calls, granted: t.live.granted, callId: call.callId })) ?? { ok: true };
}

/** A side session's question quotes a stranger: it may call nothing, whatever else its request says. */
const withoutTools = (req: MainTurnRequest): boolean => req.noTools === true || req.side !== undefined;

/** The lock's verdict on a call: an MCP tool's from mcpDecision, any other's from the lock's rules. */
async function lockVerdict(req: MainTurnRequest, t: LockContext, call: Pick<CallUnderLock, "name" | "input" | "callId">): Promise<Verdict> {
  if (withoutTools(req)) return { ok: false, reason: NO_TOOLS_REFUSAL };
  return (await mcpDecision(call.name, asRecord(call.input), { own: DAEMON_TOOL_SERVER, status: t.live.status, gate: req.calls, granted: t.live.granted, callId: call.callId })) ?? lockDecision(call.name, asRecord(call.input), t.o.testCommand);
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
  const verdict = await lockVerdict(req, t, call);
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

/** The verdict on a confined turn's call: only its own tools, and the user's rules, none of which can be asked about from there. */
export async function confinedVerdict(tools: ConfinedTools | undefined, t: LockContext, call: CallUnderLock): Promise<Verdict> {
  const allowed = tools !== undefined && confinedToolSpecs(tools).some((spec) => `mcp__${AUDIT_TOOL_SERVER}__${spec.name}` === call.name);
  if (!allowed || !ownServerAlone(await t.live.status.get(), AUDIT_TOOL_SERVER)) return { ok: false, reason: CONFINED_REFUSAL };
  return (await ruledCall({ ...t, rules: t.rules && { ...t.rules, gate: undefined } }, call, { own: AUDIT_TOOL_SERVER })) ?? { ok: true };
}

/** What a call that ran is followed by: the memory it read is reported, and the daemon's note about it given back. */
export async function afterCall(req: TurnRequest, o: RunnerOptions, call: { name: string; input: unknown }): Promise<string | undefined> {
  if (req.role === "main" && !withoutTools(req)) {
    const read = memoryReads(call.name, call.input);
    if (read.length > 0) req.onRead?.(read);
  }
  return (await postToolAnswer(o, { tool_name: call.name, tool_input: call.input })).hookSpecificOutput?.additionalContext;
}

/** The SDK options for a turn, apart from its input and session ID. `live` is read by its hooks; without it no connector tool is found. */
export function turnOptions(req: TurnRequest, o: RunnerOptions, live: TurnLive = { status: new McpStatusCache(async () => []), granted: new Set() }): Options {
  const cwd = req.cwd ?? o.cwd ?? CWD;
  const container = containerName(o.clot);
  const roster = req.role === "main" ? (req.roster ?? "") : "";
  const rules = o.userRules?.() ?? "";
  const imported = (o.pluginDirs?.() ?? []).map((path) => ({ type: "local" as const, path }));
  const turnRules = (): TurnRules | undefined => (o.permissions ? { rules: o.permissions.rules(), gate: req.calls, granted: live.granted } : undefined);
  // The folder each call is made in, which only the hook is told: the permission callback that may follow looks it up.
  const folders = new Map<string, string>();
  const folderOf = (callId: string | undefined) => (callId === undefined ? undefined : folders.get(callId)) ?? cwd;
  const lock = (): LockContext => ({ o, live, rules: turnRules() });
  const common = {
    model: req.model,
    effort: req.effort,
    cwd,
    allowDangerouslySkipPermissions: true,
    systemPrompt: { type: "preset" as const, preset: "claude_code" as const, append: (req.systemPrompt ?? o.systemPrompt ?? CLOT_SYSTEM_PROMPT) + roster + (rules === "" ? "" : `

${rules}`) },
    // A main session's text is streamed to the chat as it is written; workers are not streamed.
    ...(req.role === "main" && req.onTextDelta ? { includePartialMessages: true } : {}),
    // The daemon's own skills, installed into the container at its start, and the imported plugins. Skills in ~/.claude and the
    // project's .claude load too, from the settings Claude Code reads by default; MCP servers from a project or the user's own
    // settings do not (the managed settings keep them out), and a hook decides on every MCP tool.
    plugins: [{ type: "local" as const, path: PLUGIN_DIR }, ...imported],
  };
  if (req.role === "worker") {
    const env = { ...o.env, ...req.env };
    return {
      ...common,
      mcpServers: { [WORKER_TOOL_SERVER]: workerToolServer(req.workerTools) },
      permissionMode: "bypassPermissions",
      // A worker reads the main session's memory: one per Clot, which only the daemon writes.
      settings: { attribution: { pr: PR_ATTRIBUTION }, autoMemoryDirectory: memoryDir() } as Options["settings"],
      // A worker asks the main session with ask_main.
      disallowedTools: REMOVED_TOOLS,
      // In bypassPermissions only a call one of Claude Code's ask rules covers gets here.
      ...(o.permissions
        ? {
            canUseTool: async (toolName: string, toolInput: Record<string, unknown>, options: { toolUseID?: string }) => {
              const verdict = await ruleAsked(turnRules()!, toolName, toolInput, { cwd: folderOf(options?.toolUseID), callId: options?.toolUseID });
              return verdict.ok ? { behavior: "allow" as const, updatedInput: toolInput } : { behavior: "deny" as const, message: verdict.reason };
            },
          }
        : {}),
      hooks: {
        PreToolUse: [
          {
            hooks: [
              async (hook, callId) => {
                if (hook.hook_event_name !== "PreToolUse") return {};
                if (callId !== undefined && hook.cwd) folders.set(callId, hook.cwd);
                return hookAnswer(await workerVerdict(req, lock(), { name: hook.tool_name, input: hook.tool_input, callId, cwd: hook.cwd ?? cwd }));
              },
            ],
          },
        ],
        PostToolUse: [{ hooks: [async (hook) => (hook.hook_event_name === "PostToolUse" ? postToolAnswer(o, hook) : {})] }],
      },
      spawnClaudeCodeProcess: makeSpawn({ container, cwd, env }),
    };
  }
  if (req.confined) return confinedOptions(req, o, req.confined, { common, container, cwd, live, turnRules, folderOf });
  return {
    ...common,
    ...(req.tools ? { mcpServers: { [DAEMON_TOOL_SERVER]: toolServer(req.tools) } } : {}),
    // The lock has two parts. The hook below is asked before every tool call, ahead of any
    // permission rule, and refuses what the lock does not approve: an allow rule in a settings
    // file cannot get past it. What it lets through goes on to the usual check, where in the
    // default mode everything that is not plainly read-only is put to the callback, which gives
    // the same answer. Plan mode is not used, because it never consults the callback.
    permissionMode: "default",
    settings: { attribution: { pr: PR_ATTRIBUTION }, autoMemoryDirectory: memoryDir() } as Options["settings"],
    // AskUserQuestion: its prompts cannot be shown in chat; the Clot asks in plain text instead.
    disallowedTools: [...REMOVED_TOOLS, ...LOCK_REMOVED_TOOLS],
    hooks: {
      PreToolUse: [
        {
          hooks: [
            async (hook, callId) => {
              if (hook.hook_event_name !== "PreToolUse") return {};
              if (callId !== undefined && hook.cwd) folders.set(callId, hook.cwd);
              return hookAnswer(await mainVerdict(req, lock(), { name: hook.tool_name, input: hook.tool_input, callId, cwd: hook.cwd ?? cwd }));
            },
          ],
        },
      ],
      PostToolUse: [
        {
          hooks: [
            async (hook) => {
              if (hook.hook_event_name !== "PostToolUse") return {};
              const note = await afterCall(req, o, { name: hook.tool_name, input: hook.tool_input });
              return note === undefined ? {} : { hookSpecificOutput: { hookEventName: "PostToolUse" as const, additionalContext: note } };
            },
          ],
        },
      ],
      // The widgets the turn wrote are checked before it ends (spec 5): errors send it back to write them again.
      ...(req.onStop
        ? {
            Stop: [
              {
                hooks: [
                  async (hook) => {
                    if (hook.hook_event_name !== "Stop") return {};
                    const reason = await req.onStop!({ lastMessage: hook.last_assistant_message }).catch((error) => {
                      console.error(`[${o.clot}] the stop hook failed:`, error);
                      return undefined;
                    });
                    return reason === undefined ? {} : { decision: "block" as const, reason };
                  },
                ],
              },
            ],
          }
        : {}),
    },
    canUseTool: async (toolName: string, toolInput: Record<string, unknown>, options: { toolUseID?: string; decisionReasonType?: string }) => {
      let verdict = await lockVerdict(req, lock(), { name: toolName, input: toolInput, callId: options?.toolUseID });
      // An ask rule's call is told by the reason's type; a compound line can come under another, so the daemon's own reading counts too.
      // The lock has spoken first: a yes never unlocks a write.
      const turn = turnRules();
      if (verdict.ok && turn && !toolName.startsWith("mcp__") && (options?.decisionReasonType === "rule" || askRuleFor(turn.rules, toolName, toolInput, folderOf(options?.toolUseID)))) {
        verdict = await ruleAsked(turn, toolName, toolInput, { cwd: folderOf(options?.toolUseID), callId: options?.toolUseID });
      }
      return verdict.ok ? { behavior: "allow" as const, updatedInput: toolInput } : { behavior: "deny" as const, message: verdict.reason };
    },
    spawnClaudeCodeProcess: makeSpawn({ container, cwd, env: o.env }),
  };
}

/** What a confined turn is refused with. */
const CONFINED_REFUSAL = "Refused: only this review's own tools run here, and nothing else can be used.";

/**
 * The options of a confined turn. The resumed session keeps its system prompt, its history and the CLI's record of the
 * tools it had, so nothing of the prefix it has cached changes; what it can call is only what is named here. Each gate
 * fails closed: what is offered, the hook before a call, and the permission callback.
 */
function confinedOptions(
  req: MainTurnRequest,
  o: RunnerOptions,
  confinement: Confinement,
  t: { common: object; container: string; cwd: string; live: TurnLive; turnRules: () => TurnRules | undefined; folderOf: (callId: string | undefined) => string },
): Options {
  const { tools, guard } = confinement;
  const verdict = (name: string, input: unknown, callId: string | undefined): Promise<Verdict> => confinedVerdict(tools, { o, live: t.live, rules: t.turnRules() }, { name, input, callId, cwd: t.folderOf(callId) });
  const env: Record<string, string> = {
    ...o.env,
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    DISABLE_AUTO_COMPACT: "1",
    CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1",
    ...(guard ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(guard.budget.maxOutput) } : {}),
  };
  // Nothing here has a use for GitHub.
  delete env.GH_TOKEN;
  return {
    ...(t.common as Options),
    tools: [],
    mcpServers: tools ? { [AUDIT_TOOL_SERVER]: confinedToolServer(tools, (result) => (guard ? guard.fit(result) : Promise.resolve(result))) } : {},
    strictMcpConfig: true,
    settingSources: [],
    plugins: [],
    permissionMode: "default",
    settings: { attribution: { pr: PR_ATTRIBUTION }, autoMemoryEnabled: false, autoMemoryDirectory: memoryDir() } as Options["settings"],
    disallowedTools: [...REMOVED_TOOLS, ...LOCK_REMOVED_TOOLS],
    includePartialMessages: true,
    ...(guard ? { maxTurns: MAX_REQUESTS } : {}),
    hooks: {
      PreToolUse: [
        {
          hooks: [
            async (hook, callId) => {
              if (hook.hook_event_name !== "PreToolUse") return {};
              return hookAnswer(await verdict(hook.tool_name, hook.tool_input, callId));
            },
          ],
        },
      ],
      ...(guard
        ? {
            // Asked before the next request, once every call of the reply is done.
            PostToolBatch: [{ hooks: [async (hook) => (hook.hook_event_name === "PostToolBatch" && !guard.afterBatch() ? { continue: false, stopReason: "The review's budget is used up." } : {})] }],
          }
        : {}),
    },
    canUseTool: async (toolName: string, toolInput: Record<string, unknown>, options: { toolUseID?: string }) => {
      const said = await verdict(toolName, toolInput, options?.toolUseID);
      return said.ok ? { behavior: "allow" as const, updatedInput: toolInput } : { behavior: "deny" as const, message: said.reason };
    },
    spawnClaudeCodeProcess: makeSpawn({ container: t.container, cwd: t.cwd, env }),
  };
}

/** Which session a turn's process is: a new one, a resumed one, or a side session, which saves nothing. */
export function sessionIdentity(req: TurnRequest, resume: string | undefined): Pick<Options, "resume" | "sessionId" | "forkSession" | "persistSession" | "abortController"> {
  const side = req.role === "main" ? req.side : undefined;
  if (!side) return resume ? { resume } : { sessionId: req.newSessionId };
  return { sessionId: side.id, persistSession: false, abortController: side.abort, ...(resume ? { resume, forkSession: true } : {}) };
}

/**
 * Follows a turn's partial messages, to give each streamed text block a key and its text deltas. A block's key
 * is `<message id>:<n>`, n counting the message's text blocks in the order they begin; the finished message
 * names the same keys in the same order, so the final text finds the deltas it was streamed as.
 */
export class TextStreams {
  private messageId: string | undefined;
  private blocks = new Map<number, string>();
  private begun = new Map<string, number>();
  private finished = new Map<string, number>();

  /** Reads one stream event; returns text to send on, when it carries some. */
  observe(event: unknown): { key: string; text: string } | undefined {
    const e = event as { type?: string; message?: { id?: string }; index?: number; content_block?: { type?: string }; delta?: { type?: string; text?: string } } | null;
    if (!e || typeof e !== "object") return undefined;
    if (e.type === "message_start") {
      this.messageId = e.message?.id;
      this.blocks.clear();
    } else if (e.type === "content_block_start" && e.content_block?.type === "text" && this.messageId !== undefined && typeof e.index === "number") {
      const n = this.begun.get(this.messageId) ?? 0;
      this.begun.set(this.messageId, n + 1);
      this.blocks.set(e.index, `${this.messageId}:${n}`);
    } else if (e.type === "content_block_delta" && e.delta?.type === "text_delta" && typeof e.delta.text === "string" && typeof e.index === "number") {
      const key = this.blocks.get(e.index);
      if (key !== undefined && e.delta.text !== "") return { key, text: e.delta.text };
    }
    return undefined;
  }

  /** The key of the next finished text block of a message, or undefined when none was streamed for it. */
  finish(messageId: string): string | undefined {
    const n = this.finished.get(messageId) ?? 0;
    if (n >= (this.begun.get(messageId) ?? 0)) return undefined;
    this.finished.set(messageId, n + 1);
    return `${messageId}:${n}`;
  }
}

export class SdkRunner implements AgentRunner {
  private graceMs: number;
  private stopKillMs: number;
  /** How many times the sessions have been given the Claude sign-in, renewals included: a failure counts only against the one its session started on. */
  private logins = 0;
  /** Whether the last session to wait for the account's connectors found any: undefined before the first, and after a sign-in. */
  private connectorsSeen: boolean | undefined;
  /** The connectors that were still connecting when the last session's wait for them ended. */
  private stuckConnectors = new Set<string>();

  constructor(private o: RunnerOptions) {
    this.graceMs = o.graceMs ?? 15_000;
    this.stopKillMs = o.stopKillMs ?? 5_000;
  }

  /** The secrets sessions get, changed by a sign-in or a dead login: sessions started from now on use them, and a running one keeps what it started with. */
  setEnv(env: Record<string, string>): void {
    this.o = { ...this.o, env };
    this.connectorsSeen = undefined;
    if (this.onOwnLogin()) this.logins++;
  }

  /**
   * Whether a session started now runs on the Claude sign-in: it is given no token. Read as a session starts, since the failure of such a
   * session puts the token back (setEnv) while it still runs.
   */
  private onOwnLogin(): boolean {
    return this.o.env.CLAUDE_CODE_OAUTH_TOKEN === undefined;
  }

  /** Tells the owner of this runner, once per turn or run, that the Claude sign-in failed. A failing hook never reaches the turn. */
  private authFailed(): void {
    try {
      this.o.onAuthError?.();
    } catch (error) {
      console.error(`[${this.o.clot}] the auth-error hook failed:`, error);
    }
  }

  /** The project's test command, changed in the configuration: the next turn's lock reads it. */
  setTestCommand(testCommand: string | undefined): void {
    this.o = { ...this.o, testCommand };
  }

  startTurn(req: TurnRequest): TurnHandle {
    // On the Claude sign-in the session has the account's connectors, which connect after it starts: its first message waits for them.
    // A confined turn has none, and waits for none.
    const confined = req.role === "main" ? req.confined : undefined;
    const waitForLogin = this.onOwnLogin() && !confined;
    // And for the permission rules, which the session has to hold before its first request.
    const rules = this.o.permissions;
    const input = new InputQueue<SDKUserMessage>([userMessage(req.prompt, req.images, req.promptId, req.typed, req.context)], { held: waitForLogin || rules !== undefined });
    const finish = () => input.close();

    // A first turn cut off by a daemon restart leaves its transcript behind, and
    // Claude Code refuses to start a session under an ID that already has one.
    // Workers checks that itself, without blocking, before it starts a worker's turn.
    const container = containerName(this.o.clot);
    const cwd = req.cwd ?? this.o.cwd ?? CWD;
    const side = req.role === "main" ? req.side : undefined;
    // A side session's id is made for it, so no transcript of it can be there to look for.
    const resume = req.resume ?? (req.role === "main" && !side && req.newSessionId && sessionExists(container, req.newSessionId) ? req.newSessionId : undefined);
    // Aborting kills the host's `docker exec` only: the process it started goes on in the container.
    side?.abort.signal.addEventListener("abort", () => void killSession(container, side.id), { once: true });

    const ownLogin = this.onOwnLogin();
    const login = this.logins;
    // The hooks read the session's MCP status, which exists once the query does.
    let running: Query | undefined;
    const live: TurnLive = { status: new McpStatusCache(async () => (running ? running.mcpServerStatus() : [])), granted: new Set() };
    const guard = confined?.guard;
    const session = query({
      prompt: input,
      options: { ...turnOptions(req, this.o, live), ...sessionIdentity(req, resume) },
    });
    running = session;
    const unregister = this.giveRules(session, rules, input, { connectors: waitForLogin ? () => this.connectorsReady(session) : undefined });

    let stopTimer: NodeJS.Timeout | undefined;
    // An interrupt sent before the session has begun (before its init message) finds no turn to end and is lost: it waits for the init.
    let begun = false;
    let stopping = false;
    const interrupt = () => void session.interrupt().catch(() => undefined);
    const tracker = new TurnTracker();
    const collector = new ActivityCollector(cwd);
    // Streamed text is keyed by the model's message and the order of its text blocks, which the finished message repeats.
    const streams = new TextStreams();
    const done = (async (): Promise<TurnResult> => {
      const result: TurnResult = { sessionId: req.resume ?? req.newSessionId ?? "", contextPercent: 0, ok: false, responded: false };
      let grace: NodeJS.Timeout | undefined;
      let authFailed = false;
      let toldDeadToken = false;
      try {
        for await (const message of session) {
          const authError = isAuthError(message);
          if (ownLogin && authError && !authFailed) {
            authFailed = true;
            if (login === this.logins) this.authFailed();
          }
          if (!begun && message.type === "system" && message.subtype === "init") {
            begun = true;
            if (stopping) interrupt();
            if (req.role === "main") req.onBegin?.();
          }
          if (grace && isTurnActivity(message.type)) {
            clearTimeout(grace);
            grace = undefined;
          }
          collector.observe(message);
          this.observe(message, result);
          if (message.type === "assistant") result.responded = true;
          if (message.type === "system" && message.subtype === "compact_boundary") result.compactions = (result.compactions ?? 0) + 1;
          // A reply nothing should follow ends the turn here. The CLI may have asked again already: the budget has room for that.
          if (guard && message.type === "stream_event" && message.parent_tool_use_id === null && guard.observe(message.event) === "stop") interrupt();
          if (message.type === "stream_event" && message.parent_tool_use_id === null && req.onTextDelta) {
            const delta = streams.observe(message.event);
            if (delta) req.onTextDelta(delta.key, delta.text);
          }
          // The CLI's auth error text ("Please run /login") is never a reply. On the Claude sign-in its own notice explains the failure
          // (onAuthError); on the server's token there is no notice, so the reply says what the user can do.
          // Said once: by the assistant message that carries the error, or by the result when it alone does.
          if (authError && !ownLogin && !toldDeadToken && (message.type === "result" || (message.type === "assistant" && message.parent_tool_use_id === null))) {
            toldDeadToken = true;
            req.onText(DEAD_TOKEN_MESSAGE);
          }
          if (!authError && message.type === "assistant" && message.parent_tool_use_id === null) {
            const messageId = (message.message as { id?: string }).id;
            for (const block of message.message.content) {
              if (block.type === "text") {
                // Every text block takes its key, so a blank one does not shift the keys of those after it.
                const key = messageId === undefined ? undefined : streams.finish(messageId);
                if (block.text.trim() !== "") req.onText(block.text, key);
              }
              if (block.type === "tool_use") {
                req.onStep?.(stepOf(block));
                req.onToolUse?.({ name: block.name, input: block.input });
              }
            }
          }
          if (message.type === "result") {
            result.sessionId = message.session_id;
            result.ok = isSuccessfulResult(message);
            try {
              const usage = await session.getContextUsage();
              result.contextPercent = usage.percentage;
              result.context = { tokens: usage.totalTokens, window: usage.maxTokens };
            } catch {
              // Leave the previous value; rollover is retried after the next turn.
              result.context = undefined;
            }
            if (grace) clearTimeout(grace);
            grace = undefined;
            const next = tracker.onResult(message.queued_turn_count);
            if (next === "finish") finish();
            else if (next === "grace") grace = setTimeout(finish, this.graceMs);
            // "wait": the SDK has queued turns, so another result is on its way.
          }
        }
      } catch {
        result.ok = false;
      } finally {
        if (grace) clearTimeout(grace);
        finish();
      }
      result.activity = collector.activity();
      return result;
    })();

    void done.finally(unregister);

    return {
      push: (text, images, promptId, typed) => {
        if (!input.push(userMessage(text, images, promptId, typed))) return false;
        tracker.onPush();
        return true;
      },
      stop: () => {
        finish();
        stopping = true;
        if (begun) interrupt();
        // A tool that is running (a long command) can hold the interrupt back: the process is killed when the turn has not ended in time.
        // Its own id for a side session: killing by the one it forked would end the user's running turn with it.
        const sessionId = side?.id ?? req.resume ?? req.newSessionId;
        if (sessionId === undefined || stopTimer !== undefined) return;
        stopTimer = setTimeout(() => void killSession(container, sessionId), this.stopKillMs);
        void done.finally(() => clearTimeout(stopTimer));
      },
      done,
    };
  }

  /**
   * Gives a new session its permission rules and keeps it for later changes, then lets its first message go (after `connectors`, when
   * it waits for those too). A session that will not take its rules is ended with nothing sent: it must not run without its denies.
   * Returns what takes the session out of the running ones.
   */
  private giveRules(session: Query, rules: RunnerPermissions | undefined, input: InputQueue<SDKUserMessage>, o: { connectors?: () => Promise<void> }): () => void {
    const first = rules?.native();
    // Sent before the session is registered, with nothing awaited between: a later change is sent after it and so wins.
    const pushed = first && first.ask.length + first.deny.length > 0 ? pushRules(session, first, FIRST_PUSH_TIMEOUT_MS) : Promise.resolve();
    const unregister = rules?.live.register(this.o.clot, session) ?? (() => undefined);
    const connected = o.connectors?.().catch(() => undefined);
    if (rules === undefined && connected === undefined) return unregister;
    void pushed.then(
      async () => {
        await connected;
        input.release();
      },
      (error) => {
        console.error(`[${this.o.clot}] a session did not take its permission rules and was ended: ${error instanceof Error ? error.message : String(error)}`);
        input.discard();
        session.close?.();
      },
    );
    return unregister;
  }

  /**
   * Waits for a new session's claude.ai connectors, so its first request carries their tools: one sent before they connect tells the
   * model they were removed. An account with none is waited for only briefly once that is known, and so is a connector that did not
   * finish connecting the last time.
   */
  private async connectorsReady(session: Query): Promise<void> {
    const appearMs = this.connectorsSeen === undefined ? 3_000 : this.connectorsSeen ? 5_000 : 1_000;
    const status = await waitForConnectors(() => session.mcpServerStatus(), { appearMs, settleMs: 10_000, stuck: this.stuckConnectors, stuckMs: 3_000 }).catch(() => undefined);
    if (status === undefined) return;
    this.connectorsSeen = status.some(isClaudeAiConnector);
    this.stuckConnectors = new Set(stillConnecting(status));
  }

  async rewindSession(sessionId: string, promptId: string): Promise<RewindResult> {
    const container = containerName(this.o.clot);
    const io: SessionIo = this.o.sessionIo ?? { read: readSession, truncate: truncateSession };
    const transcript = await io.read(container, sessionId);
    if (transcript === undefined) return { sessionId, cut: false };
    const plan = planCut(transcript, promptId);
    if (!plan.cut) return { sessionId, cut: false };
    await io.truncate(container, sessionId, plan.keepLines);
    return { sessionId, cut: true, ...(plan.keepLines === 0 ? { empty: true } : {}) };
  }

  /** What every session's messages tell the runner: rate-limit events (to the meter, and the limit when rejected) and the cost so far. */
  private observe(message: SDKMessage, result: { limit?: LimitInfo; totalCostUsd?: number }): void {
    const limit = parseRateLimit(message);
    if (limit) {
      try {
        this.o.onRateLimit?.(limit);
      } catch (error) {
        console.error(`[${this.o.clot}] rate-limit hook failed:`, error);
      }
      if (limit.status === "rejected") result.limit = { resetsAt: limit.resetsAt ?? Math.floor(Date.now() / 1000) + 5 * 3600 };
    }
    if (message.type === "result" && typeof message.total_cost_usd === "number") result.totalCostUsd = message.total_cost_usd;
  }

  /**
   * Runs a one-off session in this Clot's container: a fresh session, no daemon tools, read-only connector
   * tools and nothing else, at most 30 turns and `timeoutMs`. A run
   * that times out has its process stopped inside the container. Its transcript is deleted when it ends.
   */
  async runOneOff(req: OneOffRequest): Promise<OneOffResult> {
    const container = containerName(this.o.clot);
    const sessionId = randomUUID();
    const cwd = req.cwd ?? this.o.cwd ?? CWD;
    const abort = new AbortController();
    const input = new InputQueue<SDKUserMessage>([]);
    // The sweep has no use for GitHub, and reads text strangers wrote: it does not get the token.
    const env: Record<string, string> = { ...this.o.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
    delete env.GH_TOKEN;
    const ownLogin = this.onOwnLogin();
    const login = this.logins;
    let authFailed = false;
    let allowed: ReadonlySet<string> = new Set();
    let ready: Promise<Connectors> = Promise.resolve({ tools: new Set<string>(), servers: [] });
    const record = (args: unknown) => (typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {});

    // A one-off session cannot put anything to the user: it gets the deny rules, and no more.
    const rules = this.o.permissions;
    const denied = async (name: string, args: Record<string, unknown>): Promise<Verdict> => {
      const verdict = sweepDecision(name, allowed);
      if (!verdict.ok || !rules) return verdict;
      const turn: TurnRules = { rules: { deny: rules.rules().deny, ask: [] }, granted: new Set() };
      return (await ruleRefusal(turn, name, args, { cwd })) ?? verdict;
    };

    const session = query({
      prompt: input,
      options: {
        model: req.model,
        effort: req.effort,
        cwd,
        sessionId,
        abortController: abort,
        maxTurns: ONE_OFF_MAX_TURNS,
        verbatimPrompts: true,
        allowDangerouslySkipPermissions: true,
        systemPrompt: { type: "preset", preset: "claude_code", append: req.systemPrompt },
        outputFormat: { type: "json_schema", schema: req.schema },
        permissionMode: "default",
        settings: { autoMemoryEnabled: false } as Options["settings"],
        // No built-in tool at all.
        tools: [],
        disallowedTools: [...REMOVED_TOOLS, ...LOCK_REMOVED_TOOLS],
        hooks: {
          PreToolUse: [
            {
              hooks: [
                async (hook) => {
                  if (hook.hook_event_name !== "PreToolUse") return {};
                  await ready;
                  return hookAnswer(await denied(hook.tool_name, record(hook.tool_input)));
                },
              ],
            },
          ],
        },
        canUseTool: async (toolName: string, toolInput: Record<string, unknown>) => {
          await ready;
          const verdict = await denied(toolName, toolInput);
          return verdict.ok ? { behavior: "allow" as const, updatedInput: toolInput } : { behavior: "deny" as const, message: verdict.reason };
        },
        spawnClaudeCodeProcess: makeSpawn({ container, cwd, env }),
      },
    });
    // Read at once, waiting for connectors that are still connecting: the hook waits for it before the first tool call.
    // A container logged in with claude /login has connectors to wait for; one using the token has none.
    ready = settledStatus(() => session.mcpServerStatus(), { expectServers: env.CLAUDE_CODE_OAUTH_TOKEN === undefined })
      .then(connectorTools)
      .catch(() => ({ tools: new Set<string>(), servers: [] }));

    const native = rules?.native().deny ?? [];
    const pushed = native.length > 0 ? pushRules(session, { ask: [], deny: native }, FIRST_PUSH_TIMEOUT_MS) : Promise.resolve();
    const unregister = rules?.live.register(this.o.clot, session, { denyOnly: true });
    // Looked at below, before the prompt goes.
    void pushed.catch(() => undefined);

    let timedOut = false;
    const stop = () => {
      abort.abort();
      void killSession(container, sessionId);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, req.timeoutMs);
    const result: OneOffResult = { ok: false };
    try {
      const connectors = await ready;
      allowed = connectors.tools;
      result.connectors = connectors.servers;
      if (connectors.tools.size === 0) {
        // Nothing was sent, so closing its input ends the session without a model call.
        result.error = "no connector available";
        return result;
      }
      await pushed;
      input.push(userMessage(typeof req.prompt === "string" ? req.prompt : req.prompt(connectors.servers)));
      for await (const message of session) {
        if (!authFailed && isAuthError(message)) {
          authFailed = true;
          if (ownLogin && login === this.logins) this.authFailed();
        }
        this.observe(message, result);
        if (message.type !== "result") continue;
        if (isSuccessfulResult(message) && message.subtype === "success" && message.structured_output !== undefined) {
          result.ok = true;
          result.output = message.structured_output;
        } else {
          result.error = message.subtype === "success" ? "no structured output" : message.subtype;
        }
        input.close();
      }
      if (result.limit) result.ok = false;
    } catch (error) {
      result.ok = false;
      result.error = timedOut ? "timed out" : error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
      unregister?.();
      input.close();
      if (timedOut) result.error = "timed out";
      // The SDK's error can quote the CLI's ("Please run /login"), and a repeated failure's reason is posted in the chat.
      if (authFailed) result.error = ownLogin ? "the Claude sign-in stopped working" : "the server's Claude token isn't working";
      await deleteSession(container, sessionId);
    }
    return result;
  }

  /**
   * Reads the account's five-hour and seven-day utilization with the SDK's experimental usage call, in
   * this Clot's container, without sending a prompt. Undefined on any failure, after 20 seconds at most.
   * Only a session logged in with `claude /login` has plan limits to read.
   */
  async readUsage(): Promise<UsageSnapshot | undefined> {
    const container = containerName(this.o.clot);
    const sessionId = randomUUID();
    const abort = new AbortController();
    const input = new InputQueue<SDKUserMessage>([]);
    const session = query({
      prompt: input,
      options: { cwd: "/workspace", sessionId, abortController: abort, spawnClaudeCodeProcess: makeSpawn({ container, cwd: "/workspace", env: this.o.env }) },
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
      input.close();
    }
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
