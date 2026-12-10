import type { AskKind, AskResult, AskRow, Asks } from "../asks.js";
import { labelOf } from "../clot-name.js";
import type { BrowserControl } from "../browser/control.js";
import type { BrowserManager } from "../browser/manager.js";
import { ASKED_NOTE, GIVE_BACK_NOTE, hostOf } from "../browser/tools.js";
import type { Caller } from "../browser/tabs.js";
import { blockedLine, minutes, waitedMinutes } from "./common.js";

export interface InterventionPayload {
  clot: string;
  /** The caller's own tab when it asked: the ask is withdrawn only if this tab closes or the browser stops. */
  tabId: string;
  url: string;
  instruction: string;
  /** "main", or the worker's id. */
  caller: string;
}

const isWorker = (p: InterventionPayload): boolean => p.caller !== "main";

export interface InterventionKindDeps {
  store: { hasTab(clot: string, tabId: string): boolean; running(clot: string): boolean | undefined };
  control: Pick<BrowserControl, "intervention" | "interventionClosed">;
  /** Tells the worker how it ended, through the worker message path. Once. */
  resume(clot: string, worker: string, text: string): Promise<void> | void;
  release(clot: string, key: string): void;
}

export const INTERVENTION_ALREADY = "An intervention is already open: the user has not answered the earlier one. Do not ask again; end your turn.";
const HOLD_KEY = "intervention";

/**
 * A Clot asking for the user's hands: a login, a captcha, a 2FA code. The card shows the instruction and Open browser, which gives
 * the user control at once. Done answers it; the deadline runs only until Open browser is pressed. A message typed in the chat goes
 * to the main session and leaves the ask open. The caller's tab closing, or the browser stopping, withdraws it.
 */
export function interventionKind(d: InterventionKindDeps): AskKind<InterventionPayload> {
  const handOver = (ask: AskRow<InterventionPayload>, text: string) => (isWorker(ask.payload) ? undefined : { inbox: { id: `intervention:${ask.id}`, text: `[From the daemon] ${text}`, kind: "message" as const, outsider: false } });
  return {
    kind: "intervention",
    forWorker: isWorker,
    answers: ["allow"],
    view: (clot, p) => ({
      heading: `${labelOf(clot)} needs you in the browser`,
      shortHeading: "Needs you in the browser",
      rows: [{ label: "Site", value: hostOf(p.url) }],
      body: p.instruction,
      bodyProse: true,
      labels: { allow: "Done", block: "Not now" },
      openBrowser: true,
    }),
    texts: {
      filed: ASKED_NOTE,
      already: INTERVENTION_ALREADY,
      full: () => INTERVENTION_ALREADY,
      notAsked: (reason) => `The user could not be asked just now${reason ? ` (${reason})` : ""}. Say in your report what you needed them to do.`,
    },

    async onAnswer(ask, answer, io) {
      if (answer.action !== "allow") return;
      const text = `The user is done in the browser. ${GIVE_BACK_NOTE.replace(/^the user used the browser; /, "")}`;
      await io.close("approved", text, "Done in the browser.", handOver(ask, text));
    },

    async onDeadline(ask, io) {
      // Once the user has pressed Open browser the deadline no longer applies: a 2FA code can take a while.
      if (d.control.intervention(ask.clot)?.opened) return;
      const text = `The user was not available within ${minutes(waitedMinutes(ask))}, so the browser was not handed over. Say in your report what you needed them to do; do not ask again unless the user asks.`;
      await io.close("timed_out", text, blockedLine(ask), handOver(ask, text));
    },

    async interrupted(ask, io) {
      const text = "The daemon stopped while the user was in the browser. Take a fresh snapshot to see where the page is.";
      await io.close("failed", text, "Clots stopped while you were in the browser.", handOver(ask, text));
    },

    // Stored rows only: this runs at startup before any browser connection.
    stale(ask) {
      const p = ask.payload;
      if (!d.store.hasTab(p.clot, p.tabId)) return "the tab was closed";
      if (d.store.running(p.clot) === false) return "the browser stopped";
      return undefined;
    },

    async closed(ask, how) {
      const p = ask.payload;
      d.control.interventionClosed(ask.clot, how.outcome);
      d.release(ask.clot, HOLD_KEY);
      if (isWorker(p)) await d.resume(ask.clot, p.caller, how.told ?? how.outcome);
    },
  };
}

export interface AskInterventionDeps {
  asks: Pick<Asks, "open">;
  kind: AskKind<InterventionPayload>;
  control: Pick<BrowserControl, "openIntervention" | "interventionClosed">;
  /** The worker is about to end its turn waiting on the user; undone when the question could not be put. */
  workers: { wait(id: string): void; stopWaiting(id: string): void };
  hold(clot: string, key: string): void;
  release(clot: string, key: string): void;
}

/** `ask_for_computer_intervention`: opens the ask and tells the caller to end its turn. One per Clot at a time. */
export async function askIntervention(d: AskInterventionDeps, a: { clot: string; caller: Caller; instruction: string; tabId: string; url: string }): Promise<string> {
  if (!d.control.openIntervention(a.clot, { caller: a.caller, tabId: a.tabId, instruction: a.instruction })) return INTERVENTION_ALREADY;
  const worker = a.caller.kind === "worker" ? a.caller.id : undefined;
  const payload: InterventionPayload = { clot: a.clot, tabId: a.tabId, url: a.url, instruction: a.instruction, caller: worker ?? "main" };
  if (worker) d.workers.wait(worker);
  d.hold(a.clot, HOLD_KEY);
  const text = await d.asks.open(d.kind, a.clot, payload, { summary: `the browser needs you: ${a.instruction}`, dedupe: "intervention", max: 1 }).catch(() => d.kind.texts.notAsked());
  if (text !== d.kind.texts.filed && text !== d.kind.texts.already) {
    d.control.interventionClosed(a.clot, "not asked");
    if (worker) d.workers.stopWaiting(worker);
    d.release(a.clot, HOLD_KEY);
  }
  return text;
}

/** The caller's tab closing, or the browser stopping, withdraws the ask. */
export function withdrawInterventionOnBrowserEvents(browser: Pick<BrowserManager, "on">, asks: Pick<Asks, "withdrawWhere">): void {
  const log = (error: unknown) => console.error("[intervention] withdrawing an ask failed:", error);
  browser.on("tabClosed", ({ clot, tabId }) => void asks.withdrawWhere<InterventionPayload>("intervention", (p) => p.clot === clot && p.tabId === tabId, "the tab was closed").catch(log));
  browser.on("stopped", ({ clot }) => void asks.withdrawWhere<InterventionPayload>("intervention", (p) => p.clot === clot, "the browser stopped").catch(log));
}

export type { AskResult };
