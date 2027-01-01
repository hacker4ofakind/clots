import { randomBytes } from "node:crypto";
import type { Verdict } from "../agent/command-check.js";
import { afterCall, confinedVerdict, mainVerdict, McpStatusCache, workerVerdict, type CallGate, type CallUnderLock, type LockContext, type RunnerOptions, type TurnRequest } from "../agent/runner.js";
import { filesToFollow, hiddenFrom } from "../permissions/match.js";
import type { ResolvedRules } from "../permissions/rules.js";
import type { ValidRule } from "../permissions/rules.js";
import { canonical, type CanonicalCall } from "./canonical.js";
import { namesTool } from "./folder.js";
import type { JudgeAnswer, ToolOutput } from "./protocol.js";

/** A turn that runs, or the lack of one, as the lock sees it. */
export interface LiveTurn {
  clot: string;
  kind: "main" | "worker" | "confined" | "none";
  /** The session's folder in the Clot's container. */
  cwd: string;
  request?: TurnRequest;
  /** The Clot's own runner options: its rules, test command, revoked skills. */
  options?: RunnerOptions;
  /** Every call already judged, by session and call ID: a second request for one is refused. */
  granted: Set<string>;
  /** A path with its links followed, by the Clot's helper; undefined when there is nothing there. */
  resolve?(file: string): Promise<string | undefined>;
  /** Whether a session is one of this turn's own subagents. */
  owns?(sessionId: string): boolean | Promise<boolean>;
  /** The name a skill has on Claude Code, and what loading it gives. */
  skillName?(id: string): string | undefined;
  skill?(id: string): Promise<ToolOutput>;
  /** The calls an agent's file holds it to, by Claude Code's names. */
  agent?: { only?: Set<string>; not: Set<string> };
  /** The turn this one was made from, for a subagent with limits of its own. */
  base?: LiveTurn;
  /** Runs one of the daemon's own tools, by its whole name. */
  callTool?(name: string, input: Record<string, unknown>): Promise<ToolOutput>;
}

export const UNKNOWN_SESSION = "Refused: this session has no running turn.";
export const NO_CALLS = "Refused: this turn uses no tools. Answer in words.";
export const JUDGED_BEFORE = "Refused: this call was judged before. Make a new one.";
const FOREIGN_SUBAGENT = "Refused: that is not one of this session's own subagents.";
const PATH_KEYS = ["file_path", "path"] as const;

/** The daemon's tools are its own here, with no other server beside them. */
const ALONE = new McpStatusCache(async () => []);

/** A call with the links in its path followed, when it then names another file. */
async function resolved(turn: LiveTurn, call: CanonicalCall, seen?: Map<string, string>): Promise<Record<string, unknown> | undefined> {
  if (!turn.resolve || call.name.startsWith("mcp__")) return undefined;
  for (const key of PATH_KEYS) {
    const file = call.input[key];
    if (typeof file !== "string") continue;
    const real = await turn.resolve(file);
    if (real !== undefined) seen?.set(file, real);
    if (real !== undefined && real !== file) return { ...call.input, [key]: real };
  }
  return undefined;
}

/** More files than this of one line are not looked up: the line is refused. */
const FOLLOWED = 200;
const TOO_MANY = "Refused: a rule about files applies here, and this line names too many of them to check. Split it.";

/** Where the files a shell line names really are, for those that are somewhere else than they say, when a rule could be about one. */
async function linksOf(turn: LiveTurn, call: CanonicalCall, rules: ResolvedRules | undefined): Promise<Map<string, string> | undefined | "too many"> {
  if (!turn.resolve || !rules) return undefined;
  const files = filesToFollow(rules, call.name, call.input, call.cwd ?? turn.cwd);
  if (files.length > FOLLOWED) return "too many";
  const links = new Map<string, string>();
  await Promise.all(files.map(async (file) => {
    // One that cannot be looked up ends the judging, which refuses the call.
    const real = await turn.resolve!(file);
    if (real !== undefined && real !== file) links.set(file, real);
  }));
  return links.size > 0 ? links : undefined;
}

/**
 * The verdict on a call, from the session's kind and the checks a Claude Code session goes through. A patch is several calls, and runs
 * only when each passes. The user's yes is looked for last and taken once for the whole call, so that a call refused for another
 * reason does not use it up; `whole` is the call as the user is shown it and as the session repeats it.
 */
export async function judgeCall(turn: LiveTurn, callId: string, calls: CanonicalCall[], whole: CanonicalCall = calls[0]!, real?: Map<string, string>): Promise<Verdict> {
  const { request, options } = turn;
  if (turn.kind === "none") return { ok: false, reason: NO_CALLS };
  if (!request || !options) return { ok: false, reason: UNKNOWN_SESSION };
  if (turn.granted.has(callId)) return { ok: false, reason: JUDGED_BEFORE };
  turn.granted.add(callId);
  if (calls.length === 0) return { ok: false, reason: "Refused: this call does nothing." };

  const { agent } = turn;
  if (agent?.only && calls.some((call) => !namesTool(agent.only!, call.name))) return { ok: false, reason: `Refused: this agent may use only ${[...agent.only].join(", ") || "words"}.` };
  if (agent && calls.some((call) => namesTool(agent.not, call.name))) return { ok: false, reason: "Refused: this agent may not use that tool." };

  const seen: CallUnderLock[] = [];
  for (const call of calls) {
    if (call.name === "Agent" && call.input.resume !== undefined && !(await turn.owns?.(String(call.input.resume)))) return { ok: false, reason: FOREIGN_SUBAGENT };
    const there = await resolved(turn, call, real);
    const links = await linksOf(turn, call, options.permissions?.rules());
    if (links === "too many") return { ok: false, reason: TOO_MANY };
    seen.push({ name: call.name, input: call.input, callId, cwd: call.cwd ?? turn.cwd, root: turn.cwd, ...(there ? { resolved: there } : {}), ...(links ? { links } : {}) });
  }

  const pass = async (gate: CallGate | undefined): Promise<Verdict> => {
    const req = { ...request, calls: gate } as TurnRequest;
    for (const call of seen) {
      const rules = options.permissions ? { rules: options.permissions.rules(), gate, granted: new Set<string>(), alone: true } : undefined;
      const context: LockContext = { o: options, live: { status: ALONE, granted: new Set() }, rules };
      const verdict = await (req.role === "worker" ? workerVerdict(req, context, call) : turn.kind === "confined" ? confinedVerdict(req.confined?.tools, context, call) : mainVerdict(req, context, call));
      if (!verdict.ok) return verdict;
    }
    return { ok: true };
  };

  const gate = request.calls;
  if (!gate) return pass(undefined);
  let needed = false;
  // Everything but the user's say first.
  const floors = await pass({ ...gate, take: () => (needed = true) });
  if (!floors.ok || !needed) return floors;
  const shown = { name: whole.name, args: whole.input, ...(whole.name === "Bash" ? { cwd: whole.cwd ?? turn.cwd } : {}) };
  let taken: boolean | undefined;
  return pass({ ...gate, take: () => (taken ??= gate.take(shown)), askRule: (_call, rule: ValidRule | undefined) => gate.askRule(shown, rule) });
}

/** What a ticket lets run: the call as it was judged. Nothing the engine sends back later is run in its place. */
export interface Ticket {
  id: string;
  clot: string;
  /** The session that made the call, which can be a subagent's. */
  sessionId: string;
  callId: string;
  tool: string;
  input: Record<string, unknown>;
  calls: CanonicalCall[];
  turn: LiveTurn;
  /** Files a search must not show. */
  hidden: string[];
  /** Each path of the call with where it led when it was judged. */
  real: [string, string][];
}

export interface JudgeDeps {
  /** The running turn of a session, a subagent's being its parent's at any depth; undefined for a session that is not known or has none. */
  turnOf(sessionId: string): Promise<LiveTurn | undefined>;
}

/** Judges the calls of the engine's sessions and hands out their tickets, each good for one run. */
export class EngineJudge {
  private tickets = new Map<string, Ticket>();

  constructor(private d: JudgeDeps) {}

  async judge(r: { sessionId: string; callId: string; tool: string; input?: unknown }): Promise<JudgeAnswer> {
    const no = (reason: string): JudgeAnswer => ({ run: false, reason });
    const turn = await this.d.turnOf(r.sessionId);
    if (!turn) return no(UNKNOWN_SESSION);
    const calls = canonical(r.tool, r.input, turn.cwd, turn.skillName);
    if (!calls) return no(turn.kind === "none" ? NO_CALLS : r.tool === "patch" ? "Refused: the patch could not be read. Check its format." : `Refused: ${r.tool} is not available, or was not called with what it takes.`);
    const input = r.input as Record<string, unknown>;
    const whole = r.tool === "patch" ? { name: "Patch", input } : calls[0];
    const real = new Map<string, string>();
    const verdict = await judgeCall(turn, `${r.sessionId}/${r.callId}`, calls, whole, real);
    if (!verdict.ok) return no(verdict.reason);
    const id = randomBytes(18).toString("base64url");
    const rules = turn.options?.permissions?.rules();
    this.tickets.set(id, { id, clot: turn.clot, sessionId: r.sessionId, callId: r.callId, tool: r.tool, input, calls, turn, hidden: rules && ["grep", "glob", "read"].includes(r.tool) ? hiddenFrom(rules, turn.cwd) : [], real: [...real] });
    return { run: true, ticket: id };
  }

  /** Takes a ticket, once, for one of these tools. */
  take(id: string, tools: (tool: string) => boolean): Ticket | undefined {
    const ticket = this.tickets.get(id);
    if (!ticket || !tools(ticket.tool)) return undefined;
    this.tickets.delete(id);
    return ticket;
  }

  /** The turn is over: what it did not use cannot be used any more. */
  forget(turn: LiveTurn): void {
    for (const [id, ticket] of this.tickets) if (ticket.turn === turn || ticket.turn.base === turn) this.tickets.delete(id);
  }

  /** What follows a call that ran: its note, for the session to read. */
  async after(r: { sessionId: string; tool: string; input?: unknown; ok: boolean }): Promise<{ note?: string }> {
    const turn = await this.d.turnOf(r.sessionId);
    if (!r.ok || !turn?.request || !turn.options) return {};
    const notes: string[] = [];
    for (const call of canonical(r.tool, r.input, turn.cwd, turn.skillName) ?? []) {
      const note = await afterCall(turn.request, turn.options, call);
      if (note !== undefined) notes.push(note);
    }
    return notes.length === 0 ? {} : { note: [...new Set(notes)].join("\n\n") };
  }
}

