import { createHash } from "node:crypto";
import type { ConnectorCall, ConnectorGate } from "../agent/runner.js";
import { handOverRowId, type AskKind } from "../asks.js";
import { labelOf } from "../clot-name.js";
import { stable } from "../mcp/calls.js";
import type { Store } from "../store.js";
import { blockedLine, json, minutes, waitedMinutes } from "./common.js";

/**
 * A call of a claude.ai connector's tool that may change things. The connectors run inside the Clot's sessions, under the Claude sign-in,
 * so the daemon cannot make the call itself: the session that asked (the main session, or a worker that is still there) is told to
 * make exactly the same call again, which then runs once. The yes is for the one turn that is told: a turn that ends without making
 * the call leaves nothing behind, so a later identical call is asked again. Silence never approves.
 */
export interface ConnectorPayload {
  /** The name the session calls it by: `mcp__<server>__<tool>`. */
  name: string;
  server: string;
  tool: string;
  /** Every argument, as the user is shown them: a yes lets exactly these through. */
  args: Record<string, unknown>;
  description: string;
  /** Asked for in a turn an outsider's text started. */
  outsider: boolean;
  /** The worker that asked; absent for the main session. */
  worker?: { id: string; title: string };
}

export const CONNECTOR_FILED =
  "Put to the user in the chat, with every argument. Do not wait for the answer, and do not say it was done. If they allow it, you are told: then make exactly the same call again in that turn, with the same arguments, and it runs.";

/** How long a yes waits for the turn it is for. */
export const CONNECTOR_YES_MS = 24 * 60 * 60 * 1000;

/** The turn a yes is for: the main session's turn of an inbox row, or a worker's turn by its number. */
export const mainTurnKey = (row: string) => `main:${row}`;
export const workerTurnKey = (worker: string, turn: number) => `worker:${worker}:${turn}`;

const yesKey = (clot: string, name: string, args: Record<string, unknown>) => `connector-yes:${clot}:${createHash("sha256").update(`${name}\n${stable(args)}`).digest("hex")}`;

export interface ConnectorCallsDeps {
  store: Pick<Store, "getState" | "setState" | "deleteState">;
  /** Opens a `connector` ask. Returns what the session is told. */
  ask(clot: string, payload: ConnectorPayload, o: { summary: string; dedupe: string; outsider: boolean }): Promise<string>;
  now(): number;
}

/** The yeses to connector calls, each kept in the store for the one turn that is told of it. */
export class ConnectorCalls {
  constructor(private d: ConnectorCallsDeps) {}

  /** The gate one session's turn (`turn`, from `mainTurnKey` or `workerTurnKey`) puts its connector calls through. */
  gate(clot: string, who: { outsider: boolean; turn: string; worker?: { id: string; title: string } }): ConnectorGate {
    return {
      take: (call) => this.take(clot, who.turn, call),
      ask: (call: ConnectorCall) => {
        const payload: ConnectorPayload = { name: call.name, server: call.server, tool: call.tool, args: call.args, description: call.description, outsider: who.outsider, ...(who.worker ? { worker: who.worker } : {}) };
        return this.d.ask(clot, payload, { summary: `${call.tool} on ${call.server}`, dedupe: `connector:${call.name}:${stable(call.args)}`, outsider: who.outsider });
      },
    };
  }

  /** Keeps the user's yes to a call for the turn that is told of it. */
  allow(clot: string, p: Pick<ConnectorPayload, "name" | "args">, turn: string): void {
    this.d.store.setState(yesKey(clot, p.name, p.args), JSON.stringify({ turn, until: this.d.now() + CONNECTOR_YES_MS }));
  }

  /** Takes this turn's yes to exactly this call, once. False when there is none, it is for another turn, or it is more than a day old. */
  private take(clot: string, turn: string, call: Pick<ConnectorCall, "name" | "args">): boolean {
    const key = yesKey(clot, call.name, call.args);
    const kept = this.d.store.getState(key);
    if (kept === undefined) return false;
    const yes = JSON.parse(kept) as { turn?: string; until: number };
    if (yes.turn !== turn) return false;
    this.d.store.deleteState(key);
    return yes.until > this.d.now();
  }
}

/**
 * The ask a connector call that may change things puts to the user. `tellWorker` gives the number of the worker's turn that reads
 * the text, or undefined when the worker is gone: the main session is told instead.
 */
export function connectorKind(d: { calls: Pick<ConnectorCalls, "allow">; tellWorker(clot: string, id: string, text: string): Promise<number | undefined> }): AskKind<ConnectorPayload> {
  const what = (p: ConnectorPayload) => `${p.tool} on ${p.server}`;
  return {
    kind: "connector",
    answers: ["allow", "block"],
    view: (clot, p) => ({
      heading: `Allow ${labelOf(clot)} to run ${what(p)}?`,
      shortHeading: `Allow ${p.tool}?`,
      rows: [
        { label: "Connector", value: p.server },
        { label: "Tool", value: p.tool },
        ...(p.worker ? [{ label: "Asked by", value: `Worker "${p.worker.title}"` }] : []),
        ...(p.description ? [{ label: "What it does", value: p.description.replace(/\s+/g, " ").slice(0, 300) }] : []),
      ],
      body: json(p.args),
      labels: { allow: "Run", block: "Decline" },
      ...(p.outsider ? { warning: "From an outsider's report." } : {}),
    }),
    texts: {
      filed: CONNECTOR_FILED,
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
      const callAgain = `The user allowed ${what(p)} with these arguments. Make that call now, once, with exactly the same arguments. The yes ends with this turn; after it, and for any other call, they are asked again.\n${json(p.args)}`;
      const turn = p.worker ? await d.tellWorker(ask.clot, p.worker.id, callAgain) : undefined;
      if (p.worker && turn !== undefined) {
        d.calls.allow(ask.clot, p, workerTurnKey(p.worker.id, turn));
        await io.close("approved", `The user allowed ${what(p)}, which worker "${p.worker.title}" asked for; it was told to make the call.`, `Allowed: ${what(p)}.`);
        return;
      }
      const from = p.worker ? ` Worker "${p.worker.title}" asked for it and is gone, so it is yours to make.` : "";
      const row = `connector-yes:${ask.id}`;
      // Kept first: closing the ask starts the turn.
      d.calls.allow(ask.clot, p, mainTurnKey(handOverRowId(row, ask)));
      await io.close("approved", null, `Allowed: ${what(p)}.`, { inbox: { id: row, text: `[From the daemon] ${callAgain}${from}`, kind: "message", outsider: p.outsider } });
    },

    async onFeedback(ask, text, io) {
      const p = ask.payload;
      const message = `[The user's reply to your ask to run ${what(p)}. It was not run, and the ask is closed:]\n${text}`;
      await io.close("feedback", null, `Your reply about ${what(p)} was passed on; it was not run.`, { inbox: { id: `connector-feedback:${ask.id}`, text: message, kind: "message", outsider: p.outsider } }, "You answered in chat.");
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
