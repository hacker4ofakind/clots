import { saidWhy } from "../permissions/gate.js";
import type { Dialog, Locator, Page } from "playwright-core";
import type { ActivityLine } from "../conversation/activity-lines.js";
import { browserActivityLine } from "../conversation/activity-lines.js";
import { emulate } from "./emulation.js";
import { FRAME_MIN_INTERVAL_MS } from "./limits.js";
import type { BrowserManager, Caller } from "./manager.js";
import { ownerKey } from "./tabs.js";
import { type ElementInfo, STALE_REF, inspectElement, inspectField, inspectForm, isStaleError, pathKey, refLocator, resolveAgain, takeSnapshot, untrusted } from "./snapshot.js";

/** What a tool gives back: text, plus at most one image the Clot looks at. */
export type BrowserOut = string | { text: string; image?: { data: string; mimeType: string } };

export const USER_HAS_CONTROL = "the user has control of the browser";
export const PASSWORD_REFUSAL = "logins are the user's: use ask_for_computer_intervention";
export const GIVE_BACK_NOTE = "the user used the browser; take a fresh snapshot before acting";
export const ASKED_NOTE = "Asked the user. End your turn now; you will be resumed with the outcome.";
export const DRY_RUN_NOTE = "dry run: not performed; describe this step and stop here";
export const ONLY_URLS = "only http, https and about:blank addresses can be opened";

/** The decision of the action checks. */
export type Decision = { go: true } | { ask: "keyword" | "reviewer" | "rule"; reason?: string } | { deny: string } | { dryRun: true };

export interface CheckInput {
  /** The address of the element's own frame. */
  url: string;
  /** The address of the tab's page, when the frame's may differ. */
  pageUrl?: string;
  /** Typing, choosing and uploading are for the permission rules alone. */
  action: "click" | "enter" | "type" | "select" | "upload";
  element: { role: string; name: string; isLink: boolean; isSubmit?: boolean };
  /** The form an Enter would submit: its submit button's name, and its fields (password values never included). */
  form?: { submitName?: string; fields: { name: string; type: string; value: string }[] };
  intent: string;
  dryRun: boolean;
  /** For the reviewer: the page title. */
  title?: string;
  /** For the reviewer's cache: who is acting. */
  worker?: string;
}

/** Thrown by an action performed after an ask when what the user was shown is gone. */
export class Withdrawn extends Error {}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What an action needs from the checks, and what it does when they say ask. */
export interface ActionContext {
  clot: string;
  caller: Caller;
  tabId: string;
  page: Page;
  /** The ref's locator, when the action has one. */
  ref?: string;
  info: ElementInfo;
  action: "click" | "enter" | "dialog" | "type" | "select" | "upload";
  target: string;
  intent: string;
  /** Origin and path of the page when it was asked about. */
  pageKey: string;
  /** Performs the action itself; the ask's Allow calls it after `again`, on the locator it gave when it gave one. */
  perform(locator?: Locator): Promise<string>;
  /** Whether the tab is still on the page that was asked about and the element is still the one the user was shown. */
  again(): Promise<{ ok: true; locator?: Locator } | { ok: false; reason: string }>;
  /** A picture of the page with the element's box in it (page pixels), for the card. */
  shot(): Promise<{ png: Buffer; box?: Box; viewport: { width: number; height: number } } | undefined>;
  decision: Decision;
}

export interface BrowserToolsDeps {
  manager: BrowserManager;
  /** Runs a command in the Clot's container; `input` goes to its stdin. Returns stdout. */
  exec(clot: string, args: string[], input?: Buffer): Promise<string>;
  /** Posts an activity row in the Clot's chat. */
  say(clot: string, line: ActivityLine): void;
  /** Control (Task 5): a message when the user has control, and the caller is remembered to be resumed. */
  refuse?(clot: string, caller: Caller): string | undefined;
  /** A message when an open ask holds the tab: the form must not change under the user's answer. */
  tabBusy?(clot: string, tabId: string): string | undefined;
  /** The action checks (Task 4). */
  decide?(clot: string, input: CheckInput): Promise<Decision>;
  /** Opens the browser ask for a checked action; returns what the tool tells the caller. */
  askAction?(a: ActionContext): Promise<string>;
  /** `ask_for_computer_intervention` (Task 5) and `share_skill` (Task 9). */
  intervene?(clot: string, caller: Caller, instruction: string, tabId: string): Promise<string>;
  shareSkill?(clot: string, name: string): Promise<string>;
  now?(): number;
}

export interface BrowserToolSet {
  open(a: { url: string }): Promise<BrowserOut>;
  snapshot(a: { ref?: string }): Promise<BrowserOut>;
  screenshot(a: { save?: boolean; label?: string }): Promise<BrowserOut>;
  scroll(a: { direction: "up" | "down" | "left" | "right"; amount?: number; ref?: string }): Promise<BrowserOut>;
  back(): Promise<BrowserOut>;
  forward(): Promise<BrowserOut>;
  reload(): Promise<BrowserOut>;
  resize(a: { width?: number; height?: number; mobile?: boolean }): Promise<BrowserOut>;
  click(a: { ref: string; target: string; intent: string }): Promise<BrowserOut>;
  type(a: { ref: string; text: string; target: string; submit?: boolean }): Promise<BrowserOut>;
  press(a: { key: string; target: string; intent?: string }): Promise<BrowserOut>;
  select(a: { ref: string; values: string[]; target: string }): Promise<BrowserOut>;
  upload(a: { ref: string; paths: string[]; target: string }): Promise<BrowserOut>;
  dialog(a: { accept: boolean; target: string }): Promise<BrowserOut>;
  tabs(): Promise<BrowserOut>;
  tab(a: { id: string }): Promise<BrowserOut>;
  closeTab(a: { id?: string }): Promise<BrowserOut>;
  askForComputerIntervention(a: { instruction: string }): Promise<BrowserOut>;
  shareSkill(a: { name: string }): Promise<BrowserOut>;
}

/** `https://` on a bare host; only http, https and about:blank. */
export function normalizeUrl(input: string): string {
  const text = input.trim();
  if (text === "about:blank") return text;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[a-z0-9.-]+:\d+/i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`"${input}" is not an address`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(ONLY_URLS);
  return url.toString();
}

export const hostOf = (url: string): string => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};

/** Keys that submit or press: Enter in anything that takes text or a button, Space on a button or link. */
export function isCheckedKey(key: string, focus: { editable: boolean; buttonOrLink: boolean }): boolean {
  const parts = key.split("+");
  const last = parts[parts.length - 1] ?? "";
  if (last === "Enter" || last === "NumpadEnter") return focus.editable || focus.buttonOrLink;
  if (parts.length === 1 && (last === " " || last === "Space")) return focus.buttonOrLink;
  return false;
}

const slugLabel = (label: string | undefined): string => (label ?? "screenshot").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "screenshot";

const CLICK_TIMEOUT = 8_000;

interface Tracked {
  dialogs: Map<Page, Dialog>;
  crashed: Set<Page>;
  downloads: { guid: string; name: string; state: "begin" | "completed" | "canceled"; at: number }[];
  frames: Map<string, { at: number; data: Buffer }>;
}

/**
 * The browser tools of every Clot, behind one object: `for(clot, caller, turn)` gives the set a turn's tools call. Every tool
 * checks control first, runs against the caller's own tab, and posts its activity row from `target` and the URL's host only.
 */
export class BrowserTools {
  private t = new Map<string, Tracked>();

  constructor(private d: BrowserToolsDeps) {
    d.manager.on("tabOpened", ({ clot, page }) => this.watch(clot, page));
    d.manager.on("tabClosed", ({ clot, tabId }) => this.tracked(clot).frames.delete(tabId));
    d.manager.on("download", ({ clot, guid, state, name }) => {
      const dl = this.tracked(clot).downloads;
      const known = dl.find((x) => x.guid === guid);
      if (known) known.state = state;
      else dl.push({ guid, name: name ?? "", state, at: this.now() });
      if (dl.length > 50) dl.shift();
    });
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private tracked(clot: string): Tracked {
    let s = this.t.get(clot);
    if (!s) this.t.set(clot, (s = { dialogs: new Map(), crashed: new Set(), downloads: [], frames: new Map() }));
    return s;
  }

  /** Listens on every page: a dialog stays held until a tool or the user answers it; a crash is noted. */
  private watch(clot: string, page: Page): void {
    const s = this.tracked(clot);
    page.on("dialog", (dialog) => void s.dialogs.set(page, dialog));
    page.on("crash", () => void s.crashed.add(page));
    page.on("close", () => {
      s.dialogs.delete(page);
      s.crashed.delete(page);
    });
  }

  /** The held dialog of a page, if any. */
  heldDialog(clot: string, page: Page): Dialog | undefined {
    return this.tracked(clot).dialogs.get(page);
  }

  /** A JPEG of a tab for the phone: at most one capture per 2 s per tab; a background tab is captured from the surface. */
  async frame(clot: string, tabId: string): Promise<Buffer | undefined> {
    const s = this.tracked(clot);
    const cached = s.frames.get(tabId);
    if (cached && this.now() - cached.at < FRAME_MIN_INTERVAL_MS) return cached.data;
    const page = this.d.manager.pageOf(clot, tabId);
    if (!page) return undefined;
    const data = await capture(page, "jpeg", 60).catch(() => undefined);
    if (data) s.frames.set(tabId, { at: this.now(), data });
    return data ?? cached?.data;
  }

  for(clot: string, caller: Caller, turn: { dryRun?: boolean } = {}): BrowserToolSet {
    const worker = caller.kind === "worker" ? caller : undefined;
    const say = (tool: string, input: Record<string, unknown>) => {
      // The main session's rows come from its own tool calls; a worker's come from here.
      if (worker) this.d.say(clot, browserActivityLine(tool, input));
    };
    const run = (tool: string, input: Record<string, unknown>, fn: (a: Ctx) => Promise<BrowserOut>): Promise<BrowserOut> => this.run(clot, caller, tool, input, say, fn);
    const resolve = (a: Ctx, ref: string): Locator => refLocator(a.page, ref);

    /** Goes through the checks, then performs or asks. */
    const checked = async (
      a: Ctx,
      c: {
        action: ActionContext["action"];
        ref?: string;
        locator?: Locator;
        info: ElementInfo;
        target: string;
        intent: string;
        /** The action itself, as the user's Allow carries it out. */
        perform: (locator?: Locator) => Promise<string>;
        /** What runs when the checks let it go, when that differs: typing whose Enter is still to be checked. */
        go?: () => Promise<string>;
        same?: () => Promise<boolean>;
      },
    ): Promise<string> => {
      const form = c.action === "enter" && c.locator ? await inspectForm(c.locator) : undefined;
      const input: CheckInput = {
        url: c.info.url || a.page.url(),
        pageUrl: a.page.url(),
        action: c.action === "dialog" ? "click" : c.action,
        // Accepting a dialog sends something on, as a submit button does, whatever its message says.
        element: { role: c.info.role, name: c.info.name, isLink: c.info.isLink, ...(c.info.isSubmit || c.action === "dialog" ? { isSubmit: true } : {}) },
        ...(form ? { form } : {}),
        intent: c.intent,
        dryRun: turn.dryRun === true,
        title: a.title,
        ...(worker ? { worker: worker.id } : {}),
      };
      const decision = this.d.decide ? await this.d.decide(clot, input) : ({ go: true } as const);
      if ("go" in decision) return (c.go ?? c.perform)();
      if ("deny" in decision) return decision.deny;
      if ("dryRun" in decision) return DRY_RUN_NOTE;
      if (!this.d.askAction) return ASKED_NOTE;
      const pageKey = pathKey(a.page.url());
      const again = async (): Promise<{ ok: true; locator?: Locator } | { ok: false; reason: string }> => {
        if (a.page.isClosed() || this.d.manager.pageOf(clot, a.tabId) !== a.page) return { ok: false, reason: "the tab was closed" };
        if (pathKey(a.page.url()) !== pageKey) return { ok: false, reason: "the page changed" };
        if (c.same) return (await c.same()) ? { ok: true } : { ok: false, reason: "what was asked about is gone" };
        if (c.ref === undefined) return { ok: true };
        const locator = await resolveAgain(a.page, { ref: c.ref, role: c.info.role, name: c.info.name });
        if (!locator) return { ok: false, reason: "the element is gone or has changed" };
        // The element may now sit in another frame, which the rules and the card did not see.
        if (pathKey((await inspectElement(a.page, locator, c.ref)).url) !== pathKey(c.info.url)) return { ok: false, reason: "the frame it is in changed" };
        if (c.action === "type") {
          const field = await inspectField(locator);
          if (!field.editable || field.secret) return { ok: false, reason: "the field no longer takes this text" };
        }
        return { ok: true, locator };
      };
      const shot = async () => {
        try {
          const shown = this.d.manager.shownTab(clot) === a.tabId;
          // A tab that is not painting yet (just loaded, or in the background) can fail once: try again before giving the card no picture.
          const png = await capture(a.page, "png", undefined, shown).catch(async () => {
            await new Promise((r) => setTimeout(r, 700));
            return capture(a.page, "png", undefined, shown);
          });
          const box = c.locator ? await c.locator.boundingBox({ timeout: 2_000 }).catch(() => null) : null;
          const viewport = await a.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => ({ width: 0, height: 0 }));
          return { png, ...(box ? { box } : {}), viewport };
        } catch (error) {
          console.error(`[${clot}] the page picture for an ask failed:`, error instanceof Error ? error.message : error);
          return undefined;
        }
      };
      const reply = await this.d.askAction({ clot, caller, tabId: a.tabId, page: a.page, ...(c.ref ? { ref: c.ref } : {}), info: c.info, action: c.action, target: c.target, intent: c.intent, pageKey, perform: c.perform, again, shot, decision });
      return decision.ask === "rule" && decision.reason ? saidWhy(decision.reason, reply) : reply;
    };

    return {
      open: ({ url }) =>
        run("open", { url }, async (a) => {
          const to = normalizeUrl(url);
          await a.page.goto(to, { waitUntil: "domcontentloaded", timeout: 30_000 });
          return `Opened ${hostOf(to)}.\n${untrusted(`url: ${a.page.url()}\ntitle: ${await a.page.title()}`)}`;
        }),
      snapshot: ({ ref }) =>
        run("snapshot", { ref }, async (a) => {
          const snap = await takeSnapshot(a.page, ref);
          return untrusted(`url: ${a.page.url()}\ntitle: ${await a.page.title()}\n\n${snap.text}`);
        }),
      screenshot: ({ save, label }) =>
        run("screenshot", { save, label }, async (a) => {
          if (save && !worker) return "Saving screenshots is for workers: take one without save, or have a worker check it.";
          const shown = this.d.manager.shownTab(clot) === a.tabId;
          const png = await capture(a.page, "png", undefined, shown);
          let saved = "";
          if (save && worker) {
            const path = (await this.d.exec(clot, ["sh", "-c", SAVE_SCRIPT, "sh", worker.id, slugLabel(label)], png)).trim();
            saved = ` Saved to ${path.replace(/^\/home\/clot/, "~")}.`;
          }
          const jpeg = await capture(a.page, "jpeg", 80, shown).catch(() => png);
          return { text: `Screenshot of ${hostOf(a.page.url())}.${saved}`, image: { data: jpeg.toString("base64"), mimeType: jpeg === png ? "image/png" : "image/jpeg" } };
        }),
      scroll: ({ direction, amount, ref }) =>
        run("scroll", { direction }, async (a) => {
          const px = amount ?? 600;
          const [dx, dy] = direction === "down" ? [0, px] : direction === "up" ? [0, -px] : direction === "right" ? [px, 0] : [-px, 0];
          if (ref) await resolve(a, ref).evaluate((el, d) => el.scrollBy(d[0]!, d[1]!), [dx, dy]);
          else await a.page.evaluate((d) => window.scrollBy(d[0]!, d[1]!), [dx, dy]);
          return `Scrolled ${direction}.`;
        }),
      back: () =>
        run("back", {}, async (a) => {
          const r = await a.page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
          return r ? `Went back to ${hostOf(a.page.url())}.` : "There is no earlier page.";
        }),
      forward: () =>
        run("forward", {}, async (a) => {
          const r = await a.page.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 });
          return r ? `Went forward to ${hostOf(a.page.url())}.` : "There is no later page.";
        }),
      resize: ({ width, height, mobile }) =>
        run("resize", { width, height, mobile }, async (a) => {
          if ((width === undefined) !== (height === undefined)) return "Give both a width and a height, or neither to go back to the full screen.";
          if (width === undefined || height === undefined) {
            await emulate(a.page, undefined);
            return "The page is back at the full screen (1280×800), as a desktop browser.";
          }
          const phone = mobile === true;
          await emulate(a.page, { width, height, mobile: phone });
          return phone
            ? `The page now lays out at ${width}×${height} as a phone: touch only, with no hover (hover: none, pointer: coarse), a phone user agent and a mobile viewport (a page with no viewport meta lays out at 980 wide, as on a phone). @media (hover: hover) rules do not apply, but the mouse still moves, so a plain :hover rule can show after a click, as on a real phone after a tap. The live view still shows the whole screen, with the page in its top left corner.`
            : `The page now lays out at ${width}×${height}, still as a desktop browser (mouse, hover, desktop user agent). Pass mobile: true for a phone. The live view still shows the whole screen, with the page in its top left corner.`;
        }),
      reload: () =>
        run("reload", {}, async (a) => {
          await a.page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
          return `Reloaded ${hostOf(a.page.url())}.`;
        }),
      click: ({ ref, target, intent }) =>
        run("click", { target }, async (a) => {
          const loc = resolve(a, ref);
          const info = await inspectElement(a.page, loc, ref);
          return checked(a, { action: "click", ref, locator: loc, info, target, intent, perform: (l) => this.doClick(a, l ?? loc, target) });
        }),
      type: ({ ref, text, target, submit }) =>
        run("type", { target }, async (a) => {
          const loc = resolve(a, ref);
          const field = await inspectField(loc);
          if (field.secret) return PASSWORD_REFUSAL;
          if (!field.editable) return "That element does not take text: use browser_click, browser_select or another ref.";
          const lines = text.split("\n");
          const submits = lines.length > 1 || submit === true;
          const info = await inspectElement(a.page, loc, ref);
          const fill = async (l: Locator) => {
            await l.fill(lines[0] ?? "", { timeout: CLICK_TIMEOUT });
            return `Typed in ${target}.`;
          };
          const enter = (l?: Locator) => this.pressEnter(a, l ?? loc, lines.slice(1), target);
          const typed = text.replace(/\n/g, " ⏎ ");
          return checked(a, {
            action: "type",
            ref,
            locator: loc,
            info,
            target,
            intent: `type "${typed.length > 200 ? `${typed.slice(0, 199)}…` : typed}" in ${target}${submits ? " and press Enter" : ""}`,
            perform: async (l) => `${await fill(l ?? loc)}${submits ? ` ${await enter(l)}` : ""}`,
            // A newline is Enter, and Enter is checked: the typing before it is done, the rest waits for the outcome.
            go: async () => `${await fill(loc)}${submits ? ` ${await checked(a, { action: "enter", ref, locator: loc, info, target, intent: `submit after typing in ${target}`, perform: enter })}` : ""}`,
          });
        }),
      press: ({ key, target, intent }) =>
        run("press", { key, target }, async (a) => {
          const focus = await this.focus(a.page);
          const perform = async () => {
            await a.page.keyboard.press(key);
            return `Pressed ${key}.`;
          };
          if (!isCheckedKey(key, { editable: focus.editable, buttonOrLink: focus.buttonOrLink })) return perform();
          const focused = a.page.locator(":focus");
          const same = async () => {
            const now = await this.focus(a.page);
            return now.info.role === focus.info.role && now.info.name === focus.info.name && pathKey(now.info.url) === pathKey(focus.info.url);
          };
          return checked(a, { action: "enter", locator: focused, info: focus.info, target, intent: intent ?? `press ${key} in ${target}`, perform, same });
        }),
      select: ({ ref, values, target }) =>
        run("select", { target }, async (a) => {
          const loc = resolve(a, ref);
          const info = await inspectElement(a.page, loc, ref);
          const choose = async (l?: Locator) => {
            await (l ?? loc).selectOption(values, { timeout: CLICK_TIMEOUT });
            return `Chose an option in ${target}.`;
          };
          return checked(a, { action: "select", ref, locator: loc, info, target, intent: `choose ${values.join(", ")} in ${target}`, perform: choose });
        }),
      upload: ({ ref, paths, target }) =>
        run("upload", { target }, async (a) => {
          // Each path is resolved in the container first (symlinks followed), and the policy applies to where it really points.
          const real: string[] = [];
          for (const p of paths) {
            if (isRefusedUploadPath(p)) return `That file cannot be uploaded: ${p}`;
            const target = (await this.d.exec(clot, ["readlink", "-f", "--", p]).catch(() => "")).replace(/\n$/, "");
            if (target === "") throw new Error(`${p} is not a file in the container`);
            if (isRefusedUploadPath(target)) return `That file cannot be uploaded: ${p}`;
            await this.d.exec(clot, ["test", "-f", target]).catch(() => {
              throw new Error(`${p} is not a file in the container`);
            });
            real.push(target);
          }
          const loc = resolve(a, ref);
          const info = await inspectElement(a.page, loc, ref);
          const put = async (l?: Locator) => {
            await setFiles(a.page, l ?? loc, real);
            return `Chose ${paths.length} file${paths.length === 1 ? "" : "s"} to upload in ${target}.`;
          };
          return checked(a, { action: "upload", ref, locator: loc, info, target, intent: `upload ${paths.join(", ")} in ${target}`, perform: put });
        }),
      dialog: ({ accept, target }) =>
        run("dialog", { target }, async (a) => {
          const held = this.heldDialog(clot, a.page);
          if (!held) return "No dialog is open.";
          const perform = async () => {
            // Performed later, after an ask: the dialog the user was shown must still be the one that is open.
            if (this.tracked(clot).dialogs.get(a.page) !== held) throw new Withdrawn("the dialog is gone");
            const type = held.type();
            if (accept) await held.accept();
            else await held.dismiss();
            this.tracked(clot).dialogs.delete(a.page);
            return `${accept ? "Accepted" : "Dismissed"} the ${type}.`;
          };
          if (!accept) return perform();
          const info: ElementInfo = { role: "button", name: held.message(), isLink: false, url: a.page.url(), tag: "dialog" };
          const same = async () => this.tracked(clot).dialogs.get(a.page) === held;
          return checked(a, { action: "dialog", info, target, intent: `accept a dialog saying: ${held.message().slice(0, 200)}`, perform, same });
        }),
      tabs: () =>
        run("tabs", {}, async (a) => {
          const mine = this.d.manager.pages(clot).filter((p) => p.owner === ownerKey(caller));
          const rows = mine.map((p) => `${p.id === a.tabId ? "*" : " "} ${p.id}  ${p.page.url()}`);
          return `Your tabs (* is the one your tools act on):\n${untrusted(rows.join("\n"))}`;
        }),
      tab: ({ id }) =>
        run("tab", {}, async () => {
          return this.d.manager.switchTab(clot, caller, id) ? `Switched to tab ${id}.` : "That is not one of your tabs.";
        }),
      closeTab: ({ id }) =>
        run("close_tab", {}, async (a) => {
          const target = id ?? a.tabId;
          if (!this.d.manager.ownerTabs(clot, ownerKey(caller)).includes(target)) return "That is not one of your tabs.";
          const busy = this.d.tabBusy?.(clot, target);
          if (busy) return busy;
          if (!(await this.d.manager.closeTab(clot, target, caller))) return "That tab is already closed.";
          const left = this.d.manager.ownerTabs(clot, ownerKey(caller)).length;
          return left === 0 ? `Closed tab ${target}. You have no tabs now: the next browser tool opens a new one.` : `Closed tab ${target}. You have ${left} tab${left === 1 ? "" : "s"} left.`;
        }),
      askForComputerIntervention: async ({ instruction }) => {
        if (!this.d.intervene) return "Interventions are not available.";
        return run("intervene", { instruction }, async (a) => this.d.intervene!(clot, caller, instruction, a.tabId));
      },
      shareSkill: async ({ name }) => (this.d.shareSkill ? this.d.shareSkill(clot, name) : "Taught skills are not available."),
    };
  }

  /** The common frame of a tool: control, the browser started, the caller's tab, errors in plain words. */
  private async run(clot: string, caller: Caller, tool: string, input: Record<string, unknown>, say: (tool: string, input: Record<string, unknown>) => void, fn: (a: Ctx) => Promise<BrowserOut>): Promise<BrowserOut> {
    const refused = this.d.refuse?.(clot, caller);
    if (refused) return refused;
    say(tool, input);
    try {
      return await this.d.manager.use(
        clot,
        caller,
        async (acquired) => {
          // The control check runs again after any wait for a slot or a start, right before the action.
          const again = this.d.refuse?.(clot, caller);
          if (again) return again;
          // An open ask holds its tab: nothing changes under the user's answer. Choosing another of the caller's own tabs stays possible.
          if (tool !== "tabs" && tool !== "tab" && tool !== "close_tab") {
            const busy = this.d.tabBusy?.(clot, acquired.tabId);
            if (busy) return busy;
          }
          const s = this.tracked(clot);
          let note = "";
          if (acquired.lost.length > 0) note += `The browser had stopped and was started again: these tabs were lost: ${acquired.lost.map((l) => l.url || l.title || "a blank tab").join(", ")}.\n`;
          if (acquired.userClosed.length > 0) note += `The user closed these tabs of yours: ${acquired.userClosed.map((l) => l.url || l.title || "a blank tab").join(", ")}.
`;
          if (s.crashed.has(acquired.page)) {
            s.crashed.delete(acquired.page);
            await acquired.page.reload({ timeout: 20_000 }).catch(() => undefined);
            note += "The tab had crashed and was reloaded.\n";
          }
          const held = s.dialogs.get(acquired.page);
          if (held && tool !== "dialog" && tool !== "screenshot" && tool !== "tabs" && tool !== "tab" && tool !== "close_tab") {
            return `${note}A ${held.type()} dialog is open on this tab, saying: ${untrusted(held.message())}\nAnswer it with browser_dialog.`;
          }
          const title = await acquired.page.title().catch(() => "");
          const out = await fn({ clot, page: acquired.page, tabId: acquired.tabId, title, startedAt: this.now() });
          if (tool !== "snapshot" && tool !== "tabs" && tool !== "tab" && tool !== "close_tab") this.d.manager.frameAvailable(clot, acquired.tabId);
          if (note === "") return out;
          return typeof out === "string" ? note + out : { ...out, text: note + out.text };
        },
        (text) => this.d.say(clot, { icon: "Browser", text }),
      );
    } catch (error) {
      return explain(error);
    }
  }

  private async doClick(a: Ctx, loc: Locator, target: string): Promise<string> {
    await loc.click({ timeout: CLICK_TIMEOUT, noWaitAfter: true });
    await settle(a.page);
    return `Clicked ${target}.${await this.reportEffects(a)}`;
  }

  private async pressEnter(a: Ctx, loc: Locator, rest: string[], target: string): Promise<string> {
    await loc.press("Enter", { timeout: CLICK_TIMEOUT, noWaitAfter: true });
    for (const [i, line] of rest.entries()) {
      await a.page.keyboard.type(line);
      if (i < rest.length - 1) await a.page.keyboard.press("Enter");
    }
    await settle(a.page);
    return `Pressed Enter in ${target}.${await this.reportEffects(a)}`;
  }

  /** The held dialog an action raised, and the page it ended on. */
  private async reportEffects(a: Ctx): Promise<string> {
    const parts: string[] = [];
    {
      const held = this.tracked(a.clot).dialogs.get(a.page);
      if (held) parts.push(` A ${held.type()} dialog appeared, saying: ${untrusted(held.message())}\nAnswer it with browser_dialog.`);
    }
    parts.push(await this.downloadsSince(a));
    return parts.join("");
  }

  private async downloadsSince(a: Ctx): Promise<string> {
    const since = a.startedAt ?? this.now() - 5_000;
    {
      const s = this.tracked(a.clot);
      const started = s.downloads.filter((d) => d.at >= since);
      if (started.length === 0) return "";
      const deadline = this.now() + 15_000;
      while (started.some((d) => d.state === "begin") && this.now() < deadline) await new Promise((r) => setTimeout(r, 150));
      const done = started.filter((d) => d.state === "completed");
      if (done.length > 0) return ` Downloaded ${done.map((d) => `~/Downloads/${d.name}`).join(", ")}.`;
    }
    return "";
  }

  private async focus(page: Page): Promise<{ editable: boolean; buttonOrLink: boolean; info: ElementInfo }> {
    const active = page.locator(":focus");
    const facts = await active
      .evaluate((el) => {
        const tag = el.tagName.toLowerCase();
        const type = ((el as HTMLInputElement).type ?? "").toLowerCase();
        const editable = tag === "textarea" || (tag === "input" && !["button", "submit", "checkbox", "radio", "image", "reset", "file"].includes(type)) || (el as HTMLElement).isContentEditable;
        const buttonOrLink = tag === "button" || (tag === "a" && el.hasAttribute("href")) || ["button", "link", "menuitem"].includes(el.getAttribute("role") ?? "") || (tag === "input" && ["submit", "button", "image", "reset"].includes(type));
        return { editable, buttonOrLink };
      })
      .catch(() => ({ editable: false, buttonOrLink: false }));
    const info = facts.editable || facts.buttonOrLink ? await inspectElement(page, active) : { role: "generic", name: "", isLink: false, url: page.url(), tag: "" };
    return { ...facts, info };
  }
}

interface Ctx {
  clot: string;
  page: Page;
  tabId: string;
  title: string;
  startedAt?: number;
}

/** A short wait for what a click starts (a navigation, a dialog) to show. */
async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded", { timeout: 3_000 }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 350));
}

/**
 * A screenshot of a tab from the compositor surface. `page.screenshot` stalls in a background tab, and so does a plain capture: Chromium
 * paints no frames for a hidden tab until its lifecycle state is set to active (probed), so that comes first.
 */
export async function capture(page: Page, format: "png" | "jpeg", quality?: number, shown = false): Promise<Buffer> {
  if (shown && format === "png") {
    const direct = await page.screenshot({ type: "png", timeout: 5_000 }).catch(() => undefined);
    if (direct) return direct;
  }
  const session = await page.context().newCDPSession(page);
  try {
    if (!shown) await session.send("Page.setWebLifecycleState", { state: "active" }).catch(() => undefined);
    const shot = session.send("Page.captureScreenshot", { format, ...(quality === undefined ? {} : { quality }), fromSurface: true }) as Promise<{ data: string }>;
    const r = await Promise.race([shot, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("The tab could not be captured: it is not painting.")), 10_000))]);
    return Buffer.from(r.data, "base64");
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/** Files go into an `<input type=file>` through CDP with paths in the container: Playwright's own `setInputFiles` would look for them on the daemon's host. */
async function setFiles(page: Page, loc: Locator, paths: string[]): Promise<void> {
  const token = `clots-${Math.random().toString(36).slice(2)}`;
  const isFile = await loc.evaluate((el, t) => {
    if (!(el instanceof HTMLInputElement) || el.type !== "file") return false;
    el.setAttribute("data-clots-upload", t);
    return true;
  }, token);
  if (!isFile) throw new Error("That element is not a file input: take a fresh snapshot and use the file input's ref.");
  const session = await page.context().newCDPSession(page);
  try {
    const { root } = (await session.send("DOM.getDocument", { depth: 0 })) as { root: { nodeId: number } };
    const { nodeId } = (await session.send("DOM.querySelector", { nodeId: root.nodeId, selector: `[data-clots-upload="${token}"]` })) as { nodeId: number };
    if (!nodeId) throw new Error("That file input is inside a frame; the upload cannot reach it.");
    await session.send("DOM.setFileInputFiles", { nodeId, files: paths });
  } finally {
    await loc.evaluate((el) => el.removeAttribute("data-clots-upload")).catch(() => undefined);
    await session.detach().catch(() => undefined);
  }
}

/** Where an upload may not come from: the same places a `File` may not be taken from. */
export function isRefusedUploadPath(path: string): boolean {
  return !path.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(path) || /^\/home\/clot\/\.(claude|config\/clot-chromium|ssh|gnupg|aws)(\/|$)/.test(path) || /^\/(proc|sys|dev|etc)(\/|$)/.test(path);
}

/** Saves a PNG from stdin to `~/checks/<worker>/NN-<label>.png`, numbered from the folder's contents; prints the path. */
const SAVE_SCRIPT = 'd="$HOME/checks/$1"; mkdir -p "$d"; n=$(ls "$d" | sed -n "s/^\\([0-9][0-9]*\\)-.*/\\1/p" | sort -n | tail -1); n=$(( ${n:-0} + 1 )); f=$(printf "%s/%02d-%s.png" "$d" "$n" "$2"); cat > "$f"; echo "$f"';

/** A Playwright error in plain words. A ref that no longer resolves says to take a fresh snapshot. */
export function explain(error: unknown): string {
  if (isStaleError(error)) return STALE_REF;
  const message = error instanceof Error ? error.message : String(error);
  const first = message.split("\n")[0] ?? message;
  console.error("[browser] tool error:", first);
  if (/Timeout \d+ms exceeded/.test(message)) return `That took too long: ${first.replace(/^.*?:\s*/, "")}`;
  if (/Target (page|closed)|has been closed|Browser has been closed|browser is not connected/i.test(message)) return "The tab or the browser closed while the tool ran. Try again.";
  return first;
}
