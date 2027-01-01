import type { PermissionEntry } from "@clots/ui-api-schemas";
import type { CallGate } from "../agent/runner.js";
import type { Verdict } from "../agent/command-check.js";
import { matchCall, type DaemonCall } from "./match.js";
import type { ResolvedRules, ValidRule } from "./rules.js";

/**
 * What the rules say of a call, in the one order every path follows: a deny before an ask. The fixed floors come before this and the
 * deterministic ratings and reviewers after it. A call is often several things at once (a shell line is a command for Claude Code's
 * rules and a possible delete), so it is given as each of them.
 */
export type RuleHit = { action: "ask" | "deny"; entry: ValidRule } | undefined;

export function applyRules(rules: ResolvedRules, calls: DaemonCall[]): RuleHit {
  for (const action of ["deny", "ask"] as const) {
    for (const call of calls) {
      const entry = matchCall({ deny: [], ask: [], [action]: rules[action] }, call);
      if (entry) return { action, entry };
    }
  }
  return undefined;
}

/** A tool use as each of the things the rules know it as. `own` is the name of the session's daemon server. */
export function callsOf(toolName: string, input: Record<string, unknown>, o: { cwd: string; root?: string; worktree?: string; own?: string; alone?: boolean; links?: ReadonlyMap<string, string> }): DaemonCall[] {
  if (toolName.startsWith("mcp__")) {
    const own = o.own === undefined ? undefined : `mcp__${o.own}__`;
    return [{ kind: "connector", name: toolName }, ...(own !== undefined && toolName.startsWith(own) ? [{ kind: "clots" as const, tool: toolName.slice(own.length) }] : [])];
  }
  const command = (toolName === "Bash" || toolName === "Monitor") && typeof input.command === "string" ? input.command : undefined;
  return [{ kind: "tool", tool: toolName, input, cwd: o.cwd, ...(o.root === undefined ? {} : { root: o.root }), ...(o.alone ? { alone: true } : {}), ...(o.links ? { links: o.links } : {}) }, ...(command === undefined ? [] : [{ kind: "bash" as const, command, cwd: o.cwd, worktree: o.worktree }])];
}

/** One session's turn, as the rules need it. `granted` keeps the ids of the calls a yes let through: a yes is taken once. */
export interface TurnRules {
  rules: ResolvedRules;
  gate?: CallGate;
  granted: Set<string>;
  /** Set where no Claude Code matches its own forms of rules: the daemon's reading is then the only one. */
  alone?: boolean;
}

const NOT_FROM_HERE = "Refused: a permission rule asks before this, and it cannot be put to the user from this turn.";

/** Lets a call through that the user allowed; otherwise puts it to them and refuses it. */
async function allowedOrAsked(turn: TurnRules, name: string, args: Record<string, unknown>, cwd: string, callId: string | undefined, entry: ValidRule | undefined): Promise<Verdict> {
  if (callId !== undefined && turn.granted.has(callId)) return { ok: true };
  const call = { name, args, ...(name === "Bash" || name === "Monitor" ? { cwd } : {}) };
  if (turn.gate?.take(call)) {
    if (callId !== undefined) turn.granted.add(callId);
    return { ok: true };
  }
  return { ok: false, reason: turn.gate ? await turn.gate.askRule(call, entry) : NOT_FROM_HERE };
}

/**
 * The rules' say before a call runs: a deny of any form, and an ask that Claude Code will not put itself (a daemon form's, and anything
 * run by Monitor). Returns the refusal, or undefined for the call to go on. `also` is the call as it would be with its links followed: a
 * rule that covers either covers the call. `links` does the same for the files a shell line names.
 */
export async function ruleRefusal(turn: TurnRules, toolName: string, input: Record<string, unknown>, o: { cwd: string; root?: string; worktree?: string; own?: string; callId?: string; also?: Record<string, unknown>; links?: ReadonlyMap<string, string> }): Promise<Verdict | undefined> {
  const calls = [input, ...(o.also ? [o.also] : [])].flatMap((one) => callsOf(toolName, one, { ...o, alone: turn.alone }));
  const hit = applyRules(turn.rules, calls);
  if (hit?.action === "deny") return { ok: false, reason: denyText(hit.entry) };
  const mine = turn.alone || toolName === "Monitor" ? turn.rules.ask : turn.rules.ask.filter((r) => r.parsed.form !== "native");
  const ask = applyRules({ deny: [], ask: mine }, calls);
  if (!ask) return undefined;
  const verdict = await allowedOrAsked(turn, toolName, input, o.cwd, o.callId, ask.entry);
  return verdict.ok ? undefined : verdict;
}

/** The answer for a call one of Claude Code's own ask rules sent to the permission callback. */
export async function ruleAsked(turn: TurnRules, toolName: string, input: Record<string, unknown>, o: { cwd: string; callId?: string }): Promise<Verdict> {
  return allowedOrAsked(turn, toolName, input, o.cwd, o.callId, askRuleFor(turn.rules, toolName, input, o.cwd));
}

/** Which of Claude Code's ask rules covers a call, as far as the daemon can tell. */
export const askRuleFor = (rules: ResolvedRules, toolName: string, input: Record<string, unknown>, cwd: string): ValidRule | undefined => matchCall({ deny: [], ask: rules.ask }, { kind: "tool", tool: toolName, input, cwd });

/** What a refused call is told. */
export const denyText = (entry: PermissionEntry): string => `Refused by the permission rule ${entry.rule}.${entry.note ? ` (${entry.note})` : ""}`;

/** What a session is told of a call that was put to the user. Without an entry the rule is one the daemon could not name. */
export const askText = (entry: PermissionEntry | undefined): string => `Asked the user: ${entry?.rule ?? "a permission rule"} asks before this. If they allow it you are told; then make exactly the same call again in that turn.`;

/** The reason shown on a `composio`, `mcp` or `browser` card a rule raised. */
export const ruleWhy = (entry: PermissionEntry): string => `Permission rule ${entry.rule}${entry.note ? ` (${entry.note})` : ""}`;

/** The reply for such a card, with the rule before it, so the session need not guess why from a list it read earlier. */
export const saidWhy = (why: string, reply: string): string => `${why} asks before this. ${reply}`;

/** Where a repository's files are for the rules: a project change is held to the paths a session would have used. */
export const REPO_ROOT = "/workspace/repo";

/** The names of what the daemon publishes by itself, for `Clots(...)` rules. */
export const PUBLICATION_TOOLS = { related: "project_publish_related", housekeeping: "project_publish_pull_request", direct: "project_publish_direct" } as const;

/** Reading a repository's file, in each way the rules know. */
export const repoReadCalls = (file: string): DaemonCall[] => {
  const at = `${REPO_ROOT}/${file}`;
  return [...callsOf("Read", { file_path: at }, { cwd: REPO_ROOT }), ...callsOf("Grep", { path: at }, { cwd: REPO_ROOT }), ...[`'${at}'`, at, file].flatMap((name) => callsOf("Bash", { command: `cat ${name}` }, { cwd: REPO_ROOT }))];
};

/**
 * What publishing a change is, as each of the things the rules know: its writes and deletions, the publication by its own
 * name, and the Git and GitHub commands a session would have run for the same effect.
 */
export function publicationCalls(o: { route: keyof typeof PUBLICATION_TOOLS; branch: string; opensPull: boolean; files: { path: string; removed: boolean }[] }): DaemonCall[] {
  const shell = (command: string) => callsOf("Bash", { command }, { cwd: REPO_ROOT });
  return [
    ...o.files.flatMap(({ path, removed }) => {
      const at = `${REPO_ROOT}/${path}`;
      return removed ? [`'${at}'`, at, path].flatMap((name) => shell(`rm ${name}`)) : [...callsOf("Edit", { file_path: at }, { cwd: REPO_ROOT }), ...callsOf("Write", { file_path: at }, { cwd: REPO_ROOT })];
    }),
    { kind: "clots", tool: PUBLICATION_TOOLS[o.route] },
    ...shell("git commit"),
    ...shell(`git push origin ${o.branch}`),
    ...(o.opensPull ? shell("gh pr create") : []),
  ];
}

/** Every ask rule that covers any of the calls, or the first deny. */
export function publicationVerdict(rules: ResolvedRules, calls: DaemonCall[]): { deny: ValidRule } | { ask: ValidRule[] } {
  const hit = applyRules({ deny: rules.deny, ask: [] }, calls);
  if (hit) return { deny: hit.entry };
  return { ask: rules.ask.filter((rule) => calls.some((call) => matchCall({ deny: [], ask: [rule] }, call) !== undefined)) };
}
