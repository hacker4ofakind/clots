import { createHash } from "node:crypto";
import type { CallGate } from "../agent/runner.js";
import { handOverRowId, type AskKind, type AskKindName, type AskView } from "../asks.js";
import { labelOf } from "../clot-name.js";
import { stable } from "../mcp/calls.js";
import { askText } from "../permissions/gate.js";
import type { Store } from "../store.js";
import { blockedLine, json, minutes, waitedMinutes } from "./common.js";

/**
 * A call the daemon cannot make itself, because it happens inside a session: on the user's yes, the session that asked (the main session,
 * or a worker that is still there) is told to make exactly the same call again, which then runs once. The yes is for the one turn that is
 * told: a turn that ends without making the call leaves nothing behind, so a later identical call is asked again. Silence never approves.
 */
export interface RepeatPayload {
  /** The name the session calls the tool by. */
  name: string;
  /** Every argument, as the user is shown them. */
  args: Record<string, unknown>;
  /** Asked for in a turn an outsider's text started. */
  outsider: boolean;
  /** The worker that asked; absent for the main session. */
  worker?: { id: string; title: string; worktree?: string };
  /** The folder a shell line was to run in: a relative path in it means something else anywhere else. */
  cwd?: string;
}

/** How long a yes waits for the turn it is for. */
export const CALL_YES_MS = 24 * 60 * 60 * 1000;

/** The turn a yes is for: the main session's turn of an inbox row, or a worker's turn by its number. */
export const mainTurnKey = (row: string) => `main:${row}`;
export const workerTurnKey = (worker: string, turn: number) => `worker:${worker}:${turn}`;

const SHELL_TOOLS = new Set(["Bash", "Monitor"]);

/**
 * What makes two calls the same one: a shell line is its command and the folder it runs in (not its description or timeout), any other
 * call its whole input.
 */
const identity = (name: string, args: Record<string, unknown>, cwd?: string) => (SHELL_TOOLS.has(name) ? { command: args.command, cwd } : args);

/** The state key of a yes to one call. The prefix is the one stored yeses have always had. */
export const yesKey = (clot: string, name: string, args: Record<string, unknown>, cwd?: string) => `connector-yes:${clot}:${createHash("sha256").update(`${name}\n${stable(identity(name, args, cwd))}`).digest("hex")}`;

/** The yeses to calls, each kept in the store for the one turn that is told of it. */
export class CallYeses {
  constructor(private store: Pick<Store, "getState" | "setState" | "deleteState">, private now: () => number) {}

  allow(key: string, turn: string): void {
    this.store.setState(key, JSON.stringify({ turn, until: this.now() + CALL_YES_MS }));
  }

  /** Takes this turn's yes, once. False when there is none, it is for another turn, or it is more than a day old. */
  take(key: string, turn: string): boolean {
    const kept = this.store.getState(key);
    if (kept === undefined) return false;
    const yes = JSON.parse(kept) as { turn?: string; until: number };
    if (yes.turn !== turn) return false;
    this.store.deleteState(key);
    return yes.until > this.now();
  }
}

/** The kind of ask whose yes tells the session to make the call again. */
export function repeatKind<P extends RepeatPayload>(
  kind: AskKindName,
  d: { tellWorker(clot: string, id: string, text: string): Promise<number | undefined> },
  o: {
    what(p: P): string;
    view(clot: string, p: P): AskView;
    filed: string;
    /** Keeps the yes for the turn that is told. */
    allow(clot: string, p: P, turn: string): void;
    /** Why the call is refused now, though the user allows it. */
    denied?(clot: string, p: P): string | undefined;
    /** The call means what was shown only in the session that asked: when that worker is gone, nothing runs. */
    askerOnly?: boolean;
  },
): AskKind<P> {
  const { what } = o;
  return {
    kind,
    answers: ["allow", "block"],
    view: (clot, p) => o.view(clot, p),
    texts: {
      filed: o.filed,
      already: "This call is already with the user, waiting for their answer.",
      full: (open) => `${open} calls are already with the user, waiting for their answers. Do not ask for more until they answer.`,
      notAsked: (reason) => `The user could not be asked just now${reason ? ` (${reason})` : ""}. Say what you wanted to do instead.`,
    },

    async onAnswer(ask, answer, io) {
      const p = ask.payload;
      if (answer.action === "block") {
        await io.close("declined", `The user declined ${what(p)}; nothing was run. Do not ask again unless the user asks.`, `Declined: ${what(p)}.`);
        return;
      }
      if (answer.action !== "allow" || !io.setBusy()) return;
      const refused = o.denied?.(ask.clot, p);
      if (refused !== undefined) {
        const line = `Not run: ${refused}`;
        const note = `The user allowed ${what(p)}, but it was not run. ${refused}`;
        if (p.worker) await d.tellWorker(ask.clot, p.worker.id, note);
        await io.close("failed", note, line);
        return;
      }
      const callAgain = `The user allowed ${what(p)} with these arguments. Make that call now, once: exactly the same call again, with exactly the same arguments (*** stands for a secret, given as you gave it).${p.cwd && p.cwd !== p.worker?.worktree ? ` Run it from ${p.cwd}: cd there first if you are elsewhere.` : ""} The yes ends with this turn; after it, and for any other call, they are asked again.\n${json(p.args)}`;
      const turn = p.worker ? await d.tellWorker(ask.clot, p.worker.id, callAgain) : undefined;
      if (p.worker && turn !== undefined) {
        o.allow(ask.clot, p, workerTurnKey(p.worker.id, turn));
        await io.close("approved", `The user allowed ${what(p)}, which worker "${p.worker.title}" asked for; it was told to make the call.`, `Allowed: ${what(p)}.`);
        return;
      }
      if (p.worker && o.askerOnly) {
        const gone = `worker "${p.worker.title}" is gone`;
        await io.close("withdrawn", `The user allowed ${what(p)}, but ${gone}, so it was not run.`, `Withdrawn: ${gone}, so ${what(p)} was not run.`);
        return;
      }
      const from = p.worker ? ` Worker "${p.worker.title}" asked for it and is gone, so it is yours to make.` : "";
      const row = `${kind}-yes:${ask.id}`;
      // Kept first: closing the ask starts the turn.
      o.allow(ask.clot, p, mainTurnKey(handOverRowId(row, ask)));
      await io.close("approved", null, `Allowed: ${what(p)}.`, { inbox: { id: row, text: `[From the daemon] ${callAgain}${from}`, kind: "message", outsider: p.outsider } });
    },

    async onFeedback(ask, text, io) {
      const p = ask.payload;
      const message = `[The user's reply to your ask to run ${what(p)}. It was not run, and the ask is closed:]\n${text}`;
      await io.close("feedback", null, `Your reply about ${what(p)} was passed on; it was not run.`, { inbox: { id: `${kind}-feedback:${ask.id}`, text: message, kind: "message", outsider: p.outsider } }, "You answered in chat.");
    },

    async onDeadline(ask, io) {
      await io.close("timed_out", `The user did not answer your ask to run ${what(ask.payload)} within ${minutes(waitedMinutes(ask))}, so it was not run. Do not ask again unless the user asks.`, blockedLine(ask));
    },

    async interrupted(ask, io) {
      const p = ask.payload;
      await io.close("failed", `The daemon stopped while your ask to run ${what(p)} was being answered, so nothing was run. Ask again if it is still needed.`, `${what(p)} was not run.`);
    },
  };
}

/** A call an ask rule stopped. The arguments are kept with their secrets masked; `key` names the yes to the call as it was made. */
export interface ToolPayload extends RepeatPayload {
  key: string;
  /** The rule that asked, "" when the daemon could not tell which of Claude Code's it was. */
  rule: string;
  note?: string;
}

/** A daemon tool goes by its own name on a card, not by the name its server gives it. */
export const shownTool = (name: string): string => name.replace(/^mcp__clots(_worker)?__/, "");

type AskOptions = { summary: string; dedupe: string; outsider: boolean };

/** The gate a session's calls go through when a permission rule asks about them. */
export class RepeatCalls {
  private yeses: CallYeses;

  constructor(
    private d: {
      store: Pick<Store, "getState" | "setState" | "deleteState">;
      /** Opens a `tool` ask. Returns what the session is told. */
      ask(clot: string, payload: ToolPayload, o: AskOptions): Promise<string>;
      /** Takes the secrets out of arguments before they are stored or shown. */
      mask?(args: Record<string, unknown>): Record<string, unknown>;
      now(): number;
    },
  ) {
    this.yeses = new CallYeses(d.store, d.now);
  }

  /** The gate of one session's turn (`turn`, from `mainTurnKey` or `workerTurnKey`). */
  gate(clot: string, who: { outsider: boolean; turn: string; worker?: { id: string; title: string; worktree?: string } }): CallGate {
    return {
      take: (call) => this.yeses.take(yesKey(clot, call.name, call.args, call.cwd), who.turn),
      askRule: async (call, rule) => {
        const key = yesKey(clot, call.name, call.args, call.cwd);
        const args = this.d.mask?.(call.args) ?? call.args;
        const payload: ToolPayload = { name: call.name, args, key, rule: rule?.rule ?? "", ...(call.cwd ? { cwd: call.cwd } : {}), ...(rule?.note ? { note: rule.note } : {}), outsider: who.outsider, ...(who.worker ? { worker: who.worker } : {}) };
        const told = await this.d.ask(clot, payload, { summary: `run ${typeof args.command === "string" ? args.command : shownTool(call.name)}`, dedupe: key, outsider: who.outsider });
        // The ask's own words for "filed" cannot name the rule.
        return told === askText(undefined) ? askText(rule) : told;
      },
    };
  }

  /** Keeps the user's yes to a call for the turn that is told of it. */
  allowKey(key: string, turn: string): void {
    this.yeses.allow(key, turn);
  }
}

export function toolKind(d: {
  calls: { allowKey(key: string, turn: string): void };
  tellWorker(clot: string, id: string, text: string): Promise<number | undefined>;
  /** Why the deny rules in force now refuse this call, if they do. */
  denied(clot: string, p: ToolPayload): string | undefined;
}): AskKind<ToolPayload> {
  return repeatKind<ToolPayload>("tool", d, {
    what: (p) => shownTool(p.name),
    filed: askText(undefined),
    askerOnly: true,
    allow: (_clot, p, turn) => d.calls.allowKey(p.key, turn),
    denied: (clot, p) => d.denied(clot, p),
    view: (clot, p) => ({
      heading: `Allow ${labelOf(clot)} to run ${shownTool(p.name)}?`,
      shortHeading: `Allow ${shownTool(p.name)}?`,
      rows: [
        { label: "Tool", value: shownTool(p.name) },
        { label: "Rule", value: p.rule || "A permission rule" },
        ...(p.note ? [{ label: "Note", value: p.note }] : []),
        ...(p.worker ? [{ label: "Asked by", value: `Worker "${p.worker.title}"` }] : []),
        ...(p.worker?.worktree ? [{ label: "Worktree", value: p.worker.worktree }] : []),
        ...(p.worker && p.cwd && p.cwd !== p.worker.worktree ? [{ label: "Folder", value: p.cwd }] : []),
      ],
      body: SHELL_TOOLS.has(p.name) && typeof p.args.command === "string" ? p.args.command : json(p.args),
      labels: { allow: "Run", block: "Decline" },
      ...(p.outsider ? { warning: "From an outsider's report." } : {}),
    }),
  });
}
