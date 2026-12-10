import sharp from "sharp";
import type { AskKind, AskKindName, AskRow, Asks } from "../asks.js";
import { labelOf } from "../clot-name.js";
import type { ActivityLine } from "../conversation/activity-lines.js";
import type { FileStore } from "../files/store.js";
import { pathKey } from "../browser/snapshot.js";
import type { BrowserManager } from "../browser/manager.js";
import { ASKED_NOTE, Withdrawn, explain, hostOf, type ActionContext, type Box } from "../browser/tools.js";
import { blockedLine, minutes, waitedMinutes } from "./common.js";

export interface BrowserAskPayload {
  clot: string;
  /** The tab the action is in (Chromium's target id). */
  tabId: string;
  /** The address of the element's own frame. */
  url: string;
  /** Origin and path of the tab's page: the ask is about that page, and ends when the tab leaves it. */
  pageKey: string;
  action: ActionContext["action"];
  /** What the daemon read from the page, never what the model said. */
  role: string;
  name: string;
  /** The model's own label for it. */
  target: string;
  intent: string;
  /** Why it asks: the keyword that matched, or the reviewer's reason. */
  reason?: string;
  /** The snapshot ref the action was given, to find the element again. */
  ref?: string;
  /** A picture of the page with the element outlined: a stored file. Null when none could be taken. */
  cropFileId: string | null;
  /** The worker that acted: it is resumed with the outcome. */
  worker: string;
}

/** The key of what an ask is about: tab, page, role and name. Two asks about the same thing are one. */
export const askKey = (p: Pick<BrowserAskPayload, "tabId" | "pageKey" | "role" | "name">): string => `${p.tabId}|${p.pageKey}|${p.role}|${p.name}`;

/** A held action: what performing it needs, kept in memory while its ask is open. A restart loses it, and the ask is withdrawn. */
export interface PendingAction {
  again: ActionContext["again"];
  perform: ActionContext["perform"];
}

export const BROWSER_ALREADY = `This action is already with the user, waiting for their answer. ${endTurn()}`;

function endTurn(): string {
  return "End your turn now; you will be resumed with the outcome.";
}

/** How each action is spoken of: in the chat's lines, on the card, and in the activity row once done. */
const ACTIONS: Record<BrowserAskPayload["action"], { what(target: string): string; ask(name: string): string; short: string; done(target: string): ActivityLine }> = {
  click: { what: (t) => `clicking ${t}`, ask: (n) => `click “${n}”`, short: "Allow a click?", done: (t) => ({ icon: "CursorClick", text: `Clicked ${t} (allowed)` }) },
  enter: { what: (t) => `pressing Enter (${t})`, ask: () => "press Enter in a form", short: "Allow pressing Enter?", done: (t) => ({ icon: "Keyboard", text: `Pressed Enter in ${t} (allowed)` }) },
  dialog: { what: () => "accepting a dialog", ask: () => "accept a dialog", short: "Allow accepting a dialog?", done: () => ({ icon: "ChatCircle", text: "Accepted a dialog (allowed)" }) },
  type: { what: (t) => `typing in ${t}`, ask: (n) => `type in “${n}”`, short: "Allow typing?", done: (t) => ({ icon: "Keyboard", text: `Typed in ${t} (allowed)` }) },
  select: { what: (t) => `choosing in ${t}`, ask: (n) => `choose an option in “${n}”`, short: "Allow choosing an option?", done: (t) => ({ icon: "CursorClick", text: `Chose an option in ${t} (allowed)` }) },
  upload: { what: (t) => `uploading in ${t}`, ask: (n) => `upload a file in “${n}”`, short: "Allow an upload?", done: (t) => ({ icon: "CursorClick", text: `Chose files to upload in ${t} (allowed)` }) },
};

const what = (p: BrowserAskPayload): string => ACTIONS[p.action].what(p.target);

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export interface BrowserKindDeps {
  /** What the daemon stored about the browser: whether a tab row is there, and whether the browser is recorded as stopped. */
  store: { hasTab(clot: string, tabId: string): boolean; running(clot: string): boolean | undefined };
  /** The held actions, by `askKey`; shared with `askBrowserAction`. */
  pending: Map<string, PendingAction>;
  /** Tells the worker what happened, through the worker message path. Once per ask. */
  resume(clot: string, worker: string, text: string): Promise<void> | void;
  /** The browser may idle-stop again: the ask is closed. */
  release(clot: string, key: string): void;
  /** Posts an activity row in the Clot's chat. */
  say(clot: string, line: ActivityLine): void;
  /** Why a deny rule refuses acting on these pages now, if one does. */
  denied?(clot: string, urls: string[]): string | undefined;
}

/**
 * A browser action the checks sent to the user: a keyword, or a reviewer that rated it high. Allow makes the daemon do it (after
 * looking again: the tab still open and on the same page, the element still the one shown); Block does not; a typed reply goes to the
 * main session as the user's feedback and closes the ask. The tab, the page or the browser going away withdraws it, and every way it
 * ends resumes the worker once. It is a worker's ask: the main session is not left a note.
 */
export function browserKind(d: BrowserKindDeps): AskKind<BrowserAskPayload> {
  const name = (p: BrowserAskPayload) => clip(p.name, 60);
  return {
    kind: "browser",
    forWorker: true,
    answers: ["allow", "block"],
    view: (clot, p) => ({
      heading: `Allow ${labelOf(clot)} to ${ACTIONS[p.action].ask(name(p))}?`,
      shortHeading: ACTIONS[p.action].short,
      rows: [
        { label: "Site", value: hostOf(p.url) },
        { label: "Element", value: p.name === "" ? p.role : `${p.role} “${clip(p.name, 120)}”` },
        { label: "For", value: p.intent },
        ...(p.reason ? [{ label: "Why it asks", value: p.reason }] : []),
      ],
      labels: { allow: "Allow", block: "Block" },
      ...(p.cropFileId ? { image: { file: p.cropFileId, alt: `The page at ${hostOf(p.url)} with the ${p.role} “${clip(p.name, 60)}” outlined` } } : {}),
    }),
    texts: {
      filed: ASKED_NOTE,
      already: BROWSER_ALREADY,
      full: (open) => `${open} browser actions are already with the user, waiting for their answers. Do not ask for more: finish what you can without them and say in your report what is left.`,
      notAsked: (reason) => `The user could not be asked just now${reason ? ` (${reason})` : ""}. Do not do it; say in your report what you wanted to do.`,
    },

    async onAnswer(ask, answer, io) {
      const p = ask.payload;
      if (answer.action === "block") {
        await io.close("declined", `The user blocked ${what(p)}; it was not done. Do not try it again unless the user asks.`, `Blocked: ${what(p)}.`);
        return;
      }
      if (answer.action !== "allow" || !io.setBusy()) return;
      const refused = d.denied?.(ask.clot, [p.url, p.pageKey]);
      if (refused !== undefined) {
        await io.close("failed", `The user allowed ${what(p)}, but it was not done. ${refused}`, `Not done: ${refused}`);
        return;
      }
      const held = d.pending.get(askKey(p));
      if (!held) {
        await io.close("withdrawn", `The ask for ${what(p)} was withdrawn: it could not be carried out any more. Nothing was done; look at the page and ask again if it still makes sense.`, `Withdrawn: ${what(p)} could not be carried out any more.`);
        return;
      }
      let again: Awaited<ReturnType<PendingAction["again"]>>;
      try {
        again = await held.again();
      } catch (error) {
        again = { ok: false, reason: `the page could not be checked (${explain(error)})` };
      }
      if (!again.ok) {
        await io.close("withdrawn", `The user allowed ${what(p)}, but ${again.reason}, so nothing was done. Look at the page again and ask again if it still makes sense.`, `Withdrawn: ${again.reason}.`);
        return;
      }
      try {
        const done = await held.perform(again.locator);
        d.say(ask.clot, activityOf(p));
        await io.close("approved", `The user allowed ${what(p)}, and it was done: ${done}\nTake a fresh snapshot before acting.`, `Allowed: ${what(p)}.`);
      } catch (error) {
        if (error instanceof Withdrawn) {
          await io.close("withdrawn", `The user allowed ${what(p)}, but ${error.message}, so nothing was done. Look at the page again and ask again if it still makes sense.`, `Withdrawn: ${error.message}.`);
          return;
        }
        const why = explain(error);
        await io.close("failed", `The user allowed ${what(p)}, but it did not work: ${why}`, `Allowed, but it did not work: ${why}`);
      }
    },

    async onFeedback(ask, text, io) {
      const p = ask.payload;
      const message = `[The user's reply to worker ${p.worker.slice(0, 8)}'s ask for ${what(p)} on ${hostOf(p.url)}. It was not done, and the ask is closed. Pass the reply on with message_worker if the worker should act on it:]\n${text}`;
      await io.close("feedback", null, `Your reply about ${what(p)} was passed on; it was not done.`, { inbox: { id: `browser-feedback:${ask.id}`, text: message, kind: "message", outsider: false } }, "You answered in chat.");
    },

    async onDeadline(ask, io) {
      const p = ask.payload;
      await io.close("timed_out", `The user did not answer within ${minutes(waitedMinutes(ask))}, so ${what(p)} was blocked and not done. Do not ask again unless the user asks.`, blockedLine(ask));
    },

    async interrupted(ask, io) {
      const p = ask.payload;
      await io.close("failed", `The daemon stopped while ${what(p)} was being carried out, so whether it happened is not known. Take a fresh snapshot to see.`, `Clots stopped while carrying out ${what(p)}; whether it happened is not known.`);
    },

    // Stored rows only, and no live tab: this runs at startup before any browser connection. A held action lives in memory, so a restart ends the ask.
    stale(ask) {
      const p = ask.payload;
      if (!d.store.hasTab(p.clot, p.tabId)) return "the tab was closed";
      if (d.store.running(p.clot) === false) return "the browser stopped";
      if (!d.pending.has(askKey(p))) return "Clots restarted since it was asked";
      return undefined;
    },

    async closed(ask, how) {
      const p = ask.payload;
      d.pending.delete(askKey(p));
      d.release(ask.clot, askKey(p));
      const text = how.result === "feedback" ? `The user replied in the chat instead of answering, so ${what(p)} was not done. The main session has their message.` : (how.told ?? `The ask ended: ${how.outcome}`);
      await d.resume(ask.clot, p.worker, text);
    },
  };
}

const activityOf = (p: BrowserAskPayload): ActivityLine => ACTIONS[p.action].done(clip(p.target, 80));

export interface AskBrowserDeps {
  asks: Pick<Asks, "open">;
  kind: AskKind<BrowserAskPayload>;
  files: Pick<FileStore, "put">;
  pending: Map<string, PendingAction>;
  /** The worker is about to end its turn waiting on the user; undone when the question could not be put. */
  workers: { wait(id: string): void; stopWaiting(id: string): void };
  /** The browser stays up while the ask is open. */
  hold(clot: string, key: string): void;
  release(clot: string, key: string): void;
  /** How many browser asks one Clot may have open. */
  max?: number;
}

/**
 * Puts a checked action to the user, from the tool call. Returns what the tool tells the worker: to end its turn when the question is
 * with the user, or why it could not be asked.
 */
export async function askBrowserAction(d: AskBrowserDeps, a: ActionContext): Promise<string> {
  if (a.caller.kind !== "worker") return d.kind.texts.notAsked("only a worker acts in the browser");
  const worker = a.caller.id;
  const reason = "ask" in a.decision ? a.decision.reason : undefined;
  let cropFileId: string | null = null;
  try {
    const shot = await a.shot();
    if (shot) cropFileId = d.files.put(a.clot, "browser-check.png", await cropAround(shot)).id;
  } catch (error) {
    console.error(`[${a.clot}] the browser ask's picture failed:`, error instanceof Error ? error.message : error);
  }
  const payload: BrowserAskPayload = {
    clot: a.clot,
    tabId: a.tabId,
    url: a.info.url || a.page.url(),
    pageKey: a.pageKey,
    action: a.action,
    role: a.info.role,
    name: a.info.name,
    target: a.target,
    intent: a.intent,
    ...(reason ? { reason } : {}),
    ...(a.ref ? { ref: a.ref } : {}),
    cropFileId,
    worker,
  };
  const key = askKey(payload);
  // A card for this action may be open already: its callback stays, the duplicate's is not kept.
  const owned = !d.pending.has(key);
  if (owned) d.pending.set(key, { again: a.again, perform: a.perform });
  d.workers.wait(worker);
  d.hold(a.clot, key);
  const text = await d.asks.open(d.kind, a.clot, payload, { summary: `${what(payload)} on ${hostOf(payload.url)}`, dedupe: key, max: d.max ?? 5 }).catch(() => d.kind.texts.notAsked());
  if (text !== d.kind.texts.filed && text !== d.kind.texts.already) {
    if (owned) d.pending.delete(key);
    d.workers.stopWaiting(worker);
    d.release(a.clot, key);
  }
  return text;
}

// ---- the picture on the card --------------------------------------------------------------------------------------------

export const CROP_WIDTH = 600;
export const CROP_HEIGHT = 400;
const OUTLINE = "#e5484d";

/**
 * A 600×400 piece of the page around the element, with the element's box outlined. When there is no box, or it is outside the page,
 * the top of the page. The box is in page pixels; the picture may be at another scale.
 */
export async function cropAround(shot: { png: Buffer; box?: Box; viewport: { width: number; height: number } }): Promise<Buffer> {
  const meta = await sharp(shot.png).metadata();
  const width = meta.width ?? CROP_WIDTH;
  const height = meta.height ?? CROP_HEIGHT;
  const scale = shot.viewport.width > 0 ? width / shot.viewport.width : 1;
  const cw = Math.min(CROP_WIDTH, width);
  const ch = Math.min(CROP_HEIGHT, height);
  const box = shot.box ? { x: shot.box.x * scale, y: shot.box.y * scale, width: shot.box.width * scale, height: shot.box.height * scale } : undefined;
  const inside = box !== undefined && box.x < width && box.y < height && box.x + box.width > 0 && box.y + box.height > 0;
  const centre = inside ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : { x: width / 2, y: ch / 2 };
  const left = Math.round(Math.max(0, Math.min(width - cw, centre.x - cw / 2)));
  const top = Math.round(Math.max(0, Math.min(height - ch, centre.y - ch / 2)));
  const base = sharp(shot.png).extract({ left, top, width: cw, height: ch });
  if (!inside) return base.png().toBuffer();
  const pad = 3;
  const rect = `<svg xmlns="http://www.w3.org/2000/svg" width="${cw}" height="${ch}"><rect x="${box.x - left - pad}" y="${box.y - top - pad}" width="${box.width + 2 * pad}" height="${box.height + 2 * pad}" rx="4" fill="none" stroke="${OUTLINE}" stroke-width="3"/></svg>`;
  return base.composite([{ input: Buffer.from(rect) }]).png().toBuffer();
}

// ---- withdrawing from what the browser does -----------------------------------------------------------------------------

/** An open ask ends when its tab closes, its tab moves to another page, or the browser stops. */
export function withdrawOnBrowserEvents(browser: Pick<BrowserManager, "on">, asks: Pick<Asks, "withdrawWhere">): void {
  const kind: AskKindName = "browser";
  const log = (error: unknown) => console.error("[browser] withdrawing asks failed:", error);
  browser.on("tabClosed", ({ clot, tabId }) => void asks.withdrawWhere<BrowserAskPayload>(kind, (p) => p.clot === clot && p.tabId === tabId, "the tab was closed").catch(log));
  browser.on("navigated", ({ clot, tabId, url }) => void asks.withdrawWhere<BrowserAskPayload>(kind, (p) => p.clot === clot && p.tabId === tabId && pathKey(url) !== p.pageKey, "the page changed").catch(log));
  browser.on("stopped", ({ clot }) => void asks.withdrawWhere<BrowserAskPayload>(kind, (p) => p.clot === clot, "the browser stopped").catch(log));
}

/** The message that holds a tab while an ask about it is open: for `BrowserToolsDeps.tabBusy`. */
export function tabBusyFrom(openAsks: (clot: string) => AskRow[]): (clot: string, tabId: string) => string | undefined {
  return (clot, tabId) => (openAsks(clot).some((ask) => ask.kind === "browser" && (ask.payload as BrowserAskPayload).tabId === tabId) ? `This tab is waiting for the user's answer. ${endTurn()}` : undefined);
}

