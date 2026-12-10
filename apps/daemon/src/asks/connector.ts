import type { CallGate, ConnectorCall } from "../agent/runner.js";
import type { AskKind } from "../asks.js";
import { labelOf } from "../clot-name.js";
import { stable } from "../mcp/calls.js";
import { askText } from "../permissions/gate.js";
import type { Store } from "../store.js";
import { json } from "./common.js";
import { CallYeses, repeatKind, shownTool, yesKey, type RepeatPayload, type ToolPayload } from "./tool.js";

export { CALL_YES_MS as CONNECTOR_YES_MS, mainTurnKey, workerTurnKey } from "./tool.js";

/**
 * A call of a claude.ai connector's tool that may change things. The connectors run inside the Clot's sessions, under the Claude sign-in,
 * so the daemon cannot make the call itself: on a yes the session makes it again (see tool.ts).
 */
export interface ConnectorPayload extends RepeatPayload {
  server: string;
  tool: string;
  description: string;
}

export const CONNECTOR_FILED =
  "Put to the user in the chat, with every argument. Do not wait for the answer, and do not say it was done. If they allow it, you are told: then make exactly the same call again in that turn, with the same arguments, and it runs.";

type AskOptions = { summary: string; dedupe: string; outsider: boolean };

export interface ConnectorCallsDeps {
  store: Pick<Store, "getState" | "setState" | "deleteState">;
  /** Opens a `connector` ask. Returns what the session is told. */
  ask(clot: string, payload: ConnectorPayload, o: AskOptions): Promise<string>;
  /** Opens a `tool` ask, for a call a rule asks about. */
  askTool?(clot: string, payload: ToolPayload, o: AskOptions): Promise<string>;
  /** Takes the secrets out of arguments before they are stored or shown. */
  mask?(args: Record<string, unknown>): Record<string, unknown>;
  now(): number;
}

/** The gate a session's calls go through when they need the user's say: a connector's write, or a call a permission rule asks about. */
export class ConnectorCalls {
  private yeses: CallYeses;

  constructor(private d: ConnectorCallsDeps) {
    this.yeses = new CallYeses(d.store, d.now);
  }

  /** The gate of one session's turn (`turn`, from `mainTurnKey` or `workerTurnKey`). */
  gate(clot: string, who: { outsider: boolean; turn: string; worker?: { id: string; title: string; worktree?: string } }): CallGate {
    const by = { outsider: who.outsider, ...(who.worker ? { worker: who.worker } : {}) };
    return {
      take: (call) => this.yeses.take(yesKey(clot, call.name, call.args, call.cwd), who.turn),
      ask: (call: ConnectorCall) => {
        const payload: ConnectorPayload = { name: call.name, server: call.server, tool: call.tool, args: call.args, description: call.description, ...by };
        return this.d.ask(clot, payload, { summary: `${call.tool} on ${call.server}`, dedupe: `connector:${call.name}:${stable(call.args)}`, outsider: who.outsider });
      },
      askRule: async (call, rule) => {
        if (!this.d.askTool) return "Refused: a permission rule asks before this, and it cannot be put to the user from this turn.";
        const key = yesKey(clot, call.name, call.args, call.cwd);
        const args = this.d.mask?.(call.args) ?? call.args;
        const payload: ToolPayload = { name: call.name, args, key, rule: rule?.rule ?? "", ...(call.cwd ? { cwd: call.cwd } : {}), ...(rule?.note ? { note: rule.note } : {}), ...by };
        const told = await this.d.askTool(clot, payload, { summary: `run ${typeof args.command === "string" ? args.command : shownTool(call.name)}`, dedupe: key, outsider: who.outsider });
        // The ask's own words for "filed" cannot name the rule.
        return told === askText(undefined) ? askText(rule) : told;
      },
    };
  }

  /** Keeps the user's yes to a call for the turn that is told of it. */
  allow(clot: string, p: Pick<ConnectorPayload, "name" | "args">, turn: string): void {
    this.yeses.allow(yesKey(clot, p.name, p.args), turn);
  }

  allowKey(key: string, turn: string): void {
    this.yeses.allow(key, turn);
  }
}

export function connectorKind(d: { calls: Pick<ConnectorCalls, "allow">; tellWorker(clot: string, id: string, text: string): Promise<number | undefined> }): AskKind<ConnectorPayload> {
  const what = (p: ConnectorPayload) => `${p.tool} on ${p.server}`;
  return repeatKind<ConnectorPayload>("connector", d, {
    what,
    filed: CONNECTOR_FILED,
    allow: (clot, p, turn) => d.calls.allow(clot, p, turn),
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
  });
}
