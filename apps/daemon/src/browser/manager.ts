import { EventEmitter } from "node:events";
import type { Page } from "playwright-core";
import type { BrowserState, ControlView } from "@clots/ui-api-schemas";
import { IDLE_STOP_MS, LOST_WINDOW_MS, MAX_TABS_PER_OWNER, SLOT_WAIT_MS, START_BACKOFF_MS, STATE_DEBOUNCE_MS } from "./limits.js";
import type { BrowserStore } from "./store.js";
import { type Caller, latestActionTab, ownerKey, ownerLabel, ownerOfNewPage } from "./tabs.js";

export type { Caller };

/** One open tab. `url`, `title` and `favicon` are kept current by the connection, which reports each change. */
export interface Tab {
  /** Chromium's target id: stable for the life of the tab, and what the stored tab map is keyed by. */
  id: string;
  page: Page;
  url: string;
  title: string;
  favicon?: string;
  front(): Promise<void>;
  close(): Promise<void>;
}

export interface DownloadEvent {
  guid: string;
  state: "begin" | "completed" | "canceled";
  name?: string;
}

/** The manager's view of a CDP connection to one Chromium: Playwright's, in production. */
export interface Conn {
  tabs(): Tab[];
  newTab(): Promise<Tab>;
  /** `openerId` is the opener's tab id when the page is a popup of a known tab. */
  on(handlers: {
    page(tab: Tab, openerId: string | undefined): void;
    closed(id: string): void;
    changed(tab: Tab): void;
    /** A main frame went to another origin or path. */
    navigated(tab: Tab, url: string): void;
    disconnected(): void;
    /** A download began, finished or was cancelled (Chromium's own events; `name` is the file's name once known). */
    download?(d: DownloadEvent): void;
  }): void;
  disconnect(): Promise<void>;
}

/** The Docker side: the launcher in the container. `start` throws an Error carrying the launcher's own message. */
export interface BrowserHost {
  start(clot: string): Promise<{ cdp: number; vnc: number }>;
  stop(clot: string): Promise<void>;
  status(clot: string): Promise<"running" | "stopped">;
  /** The browser's resident memory in KB, for the log. */
  rss?(clot: string): Promise<number | undefined>;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export interface LostTab {
  title: string;
  url: string;
  owner: string;
  ownerLabel: string;
}

export interface Acquired {
  page: Page;
  tabId: string;
  /** Tabs of the caller's that died with a crashed browser since its last call; empty almost always. */
  lost: LostTab[];
  /** Tabs of the caller's that the user closed since its last call; empty almost always. */
  userClosed: LostTab[];
}

export interface ManagerDeps {
  host: BrowserHost;
  connect(cdpPort: number): Promise<Conn>;
  store: BrowserStore;
  clock?: Clock;
  /** How many browsers may run at once per host. Read at each start. */
  maxBrowsers(): number;
  /** The host a Clot's container runs on. One machine today. */
  hostOf?(clot: string): string;
  /** Who has control (Task 5); a Clot's own until then. */
  control?(clot: string): ControlView;
  recording?(clot: string): { startedAt: number } | undefined;
  log?(line: string): void;
}

type Status = BrowserState["status"];

interface TabEntry {
  tab: Tab;
  owner: string;
  ownerLabel: string;
  openedAt: number;
  lastActionAt: number;
}

interface Entry {
  clot: string;
  status: Status;
  waitingFor?: number;
  conn?: Conn;
  tabs: Map<string, TabEntry>;
  shown?: string;
  /** The tab each owner's tools act on. */
  current: Map<string, string>;
  starting?: Promise<void>;
  stopping?: Promise<void>;
  holds: Set<string>;
  inflight: number;
  idle?: unknown;
  lost: LostTab[];
  /** A worker's tabs the user closed, kept until the worker's next tool call says so. */
  userClosed: LostTab[];
  /** Tabs whose page closed on its own lately: when Chromium dies Playwright closes every page before it reports the disconnect. */
  recentlyClosed: { at: number; tab: LostTab }[];
  /** Tabs the manager is closing itself, which are not a crash's doing. */
  ownClose: Set<string>;
  failures: number;
  retryAt: number;
  lastError?: string;
  /** The owner a tab being created now belongs to, so the page event that arrives before `newTab` returns is claimed. */
  creating?: { owner: string; label: string };
  createChain: Promise<unknown>;
  progress: Set<(text: string) => void>;
  /** Whether a disconnect is the manager's own doing. */
  closing: boolean;
}

interface Waiter {
  clot: string;
  grant(): void;
}

export type ManagerEvents = {
  state: [BrowserState];
  frame: [{ clot: string; tabId: string; at: number }];
  /** A tab closed (its owner's id included) or navigated; asks withdraw on these. */
  tabClosed: [{ clot: string; tabId: string; owner: string }];
  navigated: [{ clot: string; tabId: string; url: string }];
  /** The browser stopped, or died. */
  stopped: [{ clot: string }];
  /** A tab is known to the manager (a new page, or one found again after a restart): the place to attach per-page listeners. */
  tabOpened: [{ clot: string; tabId: string; page: Page }];
  download: [{ clot: string } & DownloadEvent];
};

export class BrowserManager {
  private entries = new Map<string, Entry>();
  private slots = new Map<string, { holders: Set<string>; waiters: Waiter[] }>();
  private emitter = new EventEmitter();
  private pendingState = new Map<string, unknown>();
  private clock: Clock;

  constructor(private d: ManagerDeps) {
    this.clock = d.clock ?? realClock;
  }

  on<K extends keyof ManagerEvents>(event: K, fn: (...args: ManagerEvents[K]) => void): () => void {
    this.emitter.on(event, fn as (...a: unknown[]) => void);
    return () => this.emitter.off(event, fn as (...a: unknown[]) => void);
  }

  private emit<K extends keyof ManagerEvents>(event: K, ...args: ManagerEvents[K]): void {
    this.emitter.emit(event, ...args);
  }

  private log(line: string): void {
    (this.d.log ?? ((l) => console.log(l)))(`[browser] ${line}`);
  }

  private entry(clot: string): Entry {
    let e = this.entries.get(clot);
    if (!e) {
      e = {
        clot,
        status: "stopped",
        tabs: new Map(),
        current: new Map(),
        holds: new Set(),
        inflight: 0,
        lost: [],
        userClosed: [],
        recentlyClosed: [],
        ownClose: new Set(),
        failures: 0,
        retryAt: 0,
        createChain: Promise.resolve(),
        progress: new Set(),
        closing: false,
      };
      this.entries.set(clot, e);
    }
    return e;
  }

  private hostKey(clot: string): string {
    return this.d.hostOf?.(clot) ?? "local";
  }

  private slot(clot: string) {
    const key = this.hostKey(clot);
    let s = this.slots.get(key);
    if (!s) this.slots.set(key, (s = { holders: new Set(), waiters: [] }));
    return s;
  }

  /** How many browsers run (or are starting) on this Clot's host. */
  running(clot: string): number {
    return this.slot(clot).holders.size;
  }

  // ---- state ---------------------------------------------------------------------------------------------------------

  state(clot: string): BrowserState {
    const e = this.entry(clot);
    const tabs = [...e.tabs.entries()]
      .sort((a, b) => a[1].openedAt - b[1].openedAt)
      .map(([id, t]) => ({
        id,
        title: t.tab.title,
        url: t.tab.url,
        ...(t.tab.favicon ? { favicon: t.tab.favicon } : {}),
        owner: t.owner,
        ownerLabel: t.ownerLabel,
      }));
    const recording = this.d.recording?.(clot);
    return {
      clot,
      status: e.status,
      ...(e.status === "waiting" && e.waitingFor !== undefined ? { waitingFor: e.waitingFor } : {}),
      tabs,
      ...(e.shown !== undefined ? { shownTabId: e.shown } : {}),
      control: this.d.control?.(clot) ?? { mode: "clot" },
      ...(recording ? { recording } : {}),
    };
  }

  /** Emits `state` for the Clot, once per 100 ms window. */
  notify(clot: string): void {
    if (this.pendingState.has(clot)) return;
    this.pendingState.set(
      clot,
      this.clock.setTimeout(() => {
        this.pendingState.delete(clot);
        this.emit("state", this.state(clot));
      }, STATE_DEBOUNCE_MS),
    );
  }

  /** A new phone frame of a tab is available. */
  frameAvailable(clot: string, tabId: string): void {
    this.emit("frame", { clot, tabId, at: this.clock.now() });
  }

  pages(clot: string): { id: string; owner: string; ownerLabel: string; page: Page }[] {
    return [...this.entry(clot).tabs.entries()].map(([id, t]) => ({ id, owner: t.owner, ownerLabel: t.ownerLabel, page: t.tab.page }));
  }

  /** The tabs one owner has, oldest first. */
  ownerTabs(clot: string, owner: string): string[] {
    return [...this.entry(clot).tabs.entries()].filter(([, t]) => t.owner === owner).map(([id]) => id);
  }

  tabOwner(clot: string, tabId: string): string | undefined {
    return this.entry(clot).tabs.get(tabId)?.owner;
  }

  /** The page behind a tab id, whoever owns it. For the live view and Teach, never for a worker's tool. */
  pageOf(clot: string, tabId: string): Page | undefined {
    return this.entry(clot).tabs.get(tabId)?.tab.page;
  }

  // ---- lifecycle -----------------------------------------------------------------------------------------------------

  /** Starts the browser if it is not running, waiting for a slot when the machine is at its limit. `progress` gets the activity row's text. */
  async start(clot: string, progress?: (text: string) => void): Promise<void> {
    const e = this.entry(clot);
    if (progress) e.progress.add(progress);
    try {
      await e.stopping;
      if (e.status === "running" && e.conn) return;
      e.starting ??= this.startNow(e).finally(() => {
        e.starting = undefined;
      });
      await e.starting;
    } finally {
      if (progress) e.progress.delete(progress);
    }
  }

  private say(e: Entry, text: string): void {
    for (const fn of e.progress) fn(text);
  }

  private async startNow(e: Entry): Promise<void> {
    const now = this.clock.now();
    if (now < e.retryAt) {
      throw new Error(`${e.lastError ?? "the browser did not start"} (it failed to start a moment ago; trying again in ${Math.ceil((e.retryAt - now) / 1000)} s)`);
    }
    const hadSlot = this.slot(e.clot).holders.has(e.clot);
    let hostStarted = false;
    let stoppedClean = false;
    try {
      await this.acquireSlot(e);
      e.status = "starting";
      e.waitingFor = undefined;
      this.say(e, "Starting the browser");
      this.notify(e.clot);
      hostStarted = true;
      const ports = await this.d.host.start(e.clot);
      const conn = await this.d.connect(ports.cdp);
      e.conn = conn;
      e.closing = false;
      conn.on({
        page: (tab, openerId) => this.onPage(e, tab, openerId),
        closed: (id) => this.onClosedByPage(e, id),
        changed: () => this.notify(e.clot),
        navigated: (tab, url) => this.emit("navigated", { clot: e.clot, tabId: tab.id, url }),
        disconnected: () => this.onDisconnected(e, conn),
        download: (d) => this.emit("download", { clot: e.clot, ...d }),
      });
      await this.reconcile(e, conn);
      e.status = "running";
      e.failures = 0;
      e.retryAt = 0;
      e.lastError = undefined;
      this.d.store.setRunning(e.clot, true);
      this.rearmIdle(e);
      this.notify(e.clot);
      void this.d.host.rss?.(e.clot).then((kb) => this.log(`${e.clot}: started, ${kb === undefined ? "?" : Math.round(kb / 1024)} MB (PSS)`));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Chromium and the X server may be up with no connection to them: stopped before the slot is given away.
      if (hostStarted) {
        const conn = e.conn;
        e.conn = undefined;
        e.closing = true;
        await this.d.host.stop(e.clot).then(() => (stoppedClean = true)).catch((stopError) => this.log(`${e.clot}: stop after a failed start failed: ${stopError instanceof Error ? stopError.message : String(stopError)}`));
        await conn?.disconnect().catch(() => undefined);
      }
      e.lastError = message;
      e.failures += 1;
      e.retryAt = this.clock.now() + (START_BACKOFF_MS[Math.min(e.failures, START_BACKOFF_MS.length) - 1] ?? 0);
      e.conn = undefined;
      e.status = "stopped";
      e.waitingFor = undefined;
      // A browser adopted after a restart that could not be reached and was stopped is not running any more: its place goes too.
      if (stoppedClean) this.d.store.setRunning(e.clot, false);
      if (!hadSlot || stoppedClean) this.releaseSlot(e.clot);
      this.notify(e.clot);
      throw error instanceof Error ? error : new Error(message);
    }
  }

  private acquireSlot(e: Entry): Promise<void> {
    const s = this.slot(e.clot);
    if (s.holders.has(e.clot)) return Promise.resolve();
    // Those already waiting come first.
    if (s.holders.size < this.d.maxBrowsers() && s.waiters.length === 0) {
      s.holders.add(e.clot);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        clot: e.clot,
        grant: () => {
          this.clock.clearTimeout(timer);
          s.holders.add(e.clot);
          resolve();
        },
      };
      const timer = this.clock.setTimeout(() => {
        s.waiters = s.waiters.filter((w) => w !== waiter);
        reject(new Error(`Waiting for a browser (${s.holders.size} running)`));
      }, SLOT_WAIT_MS);
      s.waiters.push(waiter);
      e.status = "waiting";
      e.waitingFor = s.holders.size;
      this.say(e, `Waiting for a browser (${s.holders.size} running)`);
      this.notify(e.clot);
    });
  }

  /** The `maxBrowsers` setting went up: Clots waiting for a browser get the new places, first come first served. */
  limitChanged(): void {
    for (const s of this.slots.values()) this.grantWaiting(s);
  }

  private releaseSlot(clot: string): void {
    const s = this.slot(clot);
    s.holders.delete(clot);
    this.grantWaiting(s);
  }

  private grantWaiting(s: { holders: Set<string>; waiters: Waiter[] }): void {
    while (s.waiters.length > 0 && s.holders.size < this.d.maxBrowsers()) s.waiters.shift()!.grant();
  }

  /** Matches the browser's real tabs with the stored tab map: stored tabs whose page is gone drop, pages nobody knows close. */
  private async reconcile(e: Entry, conn: Conn): Promise<void> {
    const stored = new Map(this.d.store.tabs(e.clot).map((t) => [t.tabId, t]));
    const live = conn.tabs();
    e.tabs.clear();
    e.current.clear();
    const unknown: Tab[] = [];
    for (const tab of live) {
      const row = stored.get(tab.id);
      if (row) e.tabs.set(tab.id, { tab, owner: row.owner, ownerLabel: row.ownerLabel, openedAt: row.openedAt, lastActionAt: row.lastActionAt });
      else unknown.push(tab);
    }
    for (const row of stored.values()) if (!live.some((t) => t.id === row.tabId)) this.d.store.deleteTab(e.clot, row.tabId);
    // Chromium exits when its last window closes: when nothing is known, one unknown page stays, as the main session's.
    if (e.tabs.size === 0 && unknown.length > 0) {
      const keep = unknown.shift()!;
      this.register(e, keep, "main", "Main");
    }
    for (const tab of unknown) await tab.close().catch(() => undefined);
    e.shown = latestActionTab([...e.tabs.entries()].map(([id, t]) => ({ id, owner: t.owner, lastActionAt: t.lastActionAt })));
    for (const [id, t] of e.tabs) this.emit("tabOpened", { clot: e.clot, tabId: id, page: t.tab.page });
  }

  private register(e: Entry, tab: Tab, owner: string, label: string): TabEntry {
    const at = this.clock.now();
    const entry: TabEntry = { tab, owner, ownerLabel: label, openedAt: at, lastActionAt: at };
    e.tabs.set(tab.id, entry);
    this.d.store.putTab({ clot: e.clot, tabId: tab.id, owner, ownerLabel: label, openedAt: at, lastActionAt: at });
    this.emit("tabOpened", { clot: e.clot, tabId: tab.id, page: tab.page });
    return entry;
  }

  private onPage(e: Entry, tab: Tab, openerId: string | undefined): void {
    if (e.tabs.has(tab.id) || !e.conn) return;
    const creating = e.creating;
    let owner: string;
    let label: string;
    if (creating && openerId === undefined) {
      owner = creating.owner;
      label = creating.label;
      e.creating = undefined;
    } else {
      const opener = openerId === undefined ? undefined : e.tabs.get(openerId);
      const shown = e.shown === undefined ? undefined : e.tabs.get(e.shown);
      owner = ownerOfNewPage({ openerOwner: opener?.owner, shownOwner: shown?.owner });
      label = opener?.ownerLabel ?? shown?.ownerLabel ?? "Main";
      if (owner === "main") label = "Main";
    }
    // A page opener that already has the most tabs it may: the new page closes at once.
    if (this.ownerTabs(e.clot, owner).length >= MAX_TABS_PER_OWNER) {
      void tab.close().catch(() => undefined);
      return;
    }
    this.register(e, tab, owner, label);
    if (e.shown === undefined) e.shown = tab.id;
    this.refront(e);
    this.notify(e.clot);
  }

  /** A page that appears is brought to the front by Chromium: put the shown tab back. */
  private refront(e: Entry): void {
    const shown = e.shown === undefined ? undefined : e.tabs.get(e.shown);
    if (shown) void shown.tab.front().catch(() => undefined);
  }

  /** A page closed by itself (or because Chromium died): remember it for a moment in case a disconnect follows. */
  private onClosedByPage(e: Entry, id: string): void {
    const gone = e.tabs.get(id);
    if (gone && !e.ownClose.has(id) && !e.closing) {
      const now = this.clock.now();
      e.recentlyClosed = e.recentlyClosed.filter((r) => now - r.at < LOST_WINDOW_MS);
      e.recentlyClosed.push({ at: now, tab: { title: gone.tab.title, url: gone.tab.url, owner: gone.owner, ownerLabel: gone.ownerLabel } });
    }
    this.onClosed(e, id);
  }

  private onClosed(e: Entry, id: string): void {
    const gone = e.tabs.get(id);
    if (!gone) {
      // A late close for a tab that is no longer tracked must not leave its stored row behind.
      this.d.store.deleteTab(e.clot, id);
      return;
    }
    e.tabs.delete(id);
    this.d.store.deleteTab(e.clot, id);
    for (const [owner, tabId] of [...e.current]) if (tabId === id) e.current.delete(owner);
    if (e.shown === id) {
      e.shown = latestActionTab([...e.tabs.entries()].map(([tid, t]) => ({ id: tid, owner: t.owner, lastActionAt: t.lastActionAt })));
      this.refront(e);
    }
    this.emit("tabClosed", { clot: e.clot, tabId: id, owner: gone.owner });
    this.notify(e.clot);
  }

  private onDisconnected(e: Entry, conn: Conn): void {
    if (e.conn !== conn) return;
    e.conn = undefined;
    if (!e.closing) {
      // Chromium or the X server died: the next call starts the browser again and says which tabs were lost.
      for (const t of e.tabs.values()) e.lost.push({ title: t.tab.title, url: t.tab.url, owner: t.owner, ownerLabel: t.ownerLabel });
      const now = this.clock.now();
      for (const r of e.recentlyClosed) if (now - r.at < LOST_WINDOW_MS) e.lost.push(r.tab);
      this.log(`${e.clot}: the browser disconnected`);
      this.finishStopped(e);
    }
  }

  private finishStopped(e: Entry): void {
    if (e.idle !== undefined) this.clock.clearTimeout(e.idle);
    e.idle = undefined;
    e.status = "stopped";
    e.recentlyClosed = [];
    e.tabs.clear();
    e.current.clear();
    e.userClosed = [];
    e.shown = undefined;
    e.conn = undefined;
    e.creating = undefined;
    this.d.store.clearTabs(e.clot);
    this.d.store.setRunning(e.clot, false);
    this.releaseSlot(e.clot);
    this.emit("stopped", { clot: e.clot });
    this.notify(e.clot);
  }

  /** Stops the browser: the launcher stops Chromium and the X server, and the connection is dropped. */
  async stop(clot: string): Promise<void> {
    const e = this.entry(clot);
    await e.starting?.catch(() => undefined);
    e.stopping ??= this.stopNow(e).finally(() => {
      e.stopping = undefined;
    });
    await e.stopping;
  }

  private async stopNow(e: Entry): Promise<void> {
    if (e.status === "stopped" && !e.conn && !this.slot(e.clot).holders.has(e.clot)) return;
    e.closing = true;
    void this.d.host.rss?.(e.clot).then((kb) => this.log(`${e.clot}: stopping, ${kb === undefined ? "?" : Math.round(kb / 1024)} MB (PSS)`));
    const conn = e.conn;
    e.conn = undefined;
    // Chromium is stopped first: over CDP, dropping the connection only disconnects, and a dead browser has nothing left to close.
    await this.d.host.stop(e.clot).catch((error) => this.log(`${e.clot}: stop failed: ${error instanceof Error ? error.message : String(error)}`));
    await conn?.disconnect().catch(() => undefined);
    this.finishStopped(e);
  }

  /** Adopts the browsers still running after a daemon restart: they count against the limit and get an idle timer. The connection is made at the next call. */
  async adopt(clots: string[]): Promise<void> {
    for (const clot of clots) {
      const e = this.entry(clot);
      const status = await this.d.host.status(clot).catch(() => "stopped" as const);
      if (status === "running") {
        this.slot(clot).holders.add(clot);
        e.status = "running";
        this.d.store.setRunning(clot, true);
        this.rearmIdle(e);
      } else {
        this.d.store.setRunning(clot, false);
        this.d.store.clearTabs(clot);
      }
    }
  }

  // ---- idle and holds ------------------------------------------------------------------------------------------------

  /** Every tool call, and anything else that shows the browser is in use, restarts the idle window. */
  touch(clot: string): void {
    const e = this.entry(clot);
    if (e.status === "running") this.rearmIdle(e);
  }

  /** Something keeps the browser up (a live stream, a takeover, an open ask, a recording) until it is released. */
  hold(clot: string, reason: string): void {
    this.entry(clot).holds.add(reason);
  }

  release(clot: string, reason: string): void {
    const e = this.entry(clot);
    if (e.holds.delete(reason)) this.touch(clot);
  }

  private rearmIdle(e: Entry): void {
    if (e.idle !== undefined) this.clock.clearTimeout(e.idle);
    e.idle = this.clock.setTimeout(() => void this.onIdle(e), IDLE_STOP_MS);
  }

  private async onIdle(e: Entry): Promise<void> {
    e.idle = undefined;
    if (e.status !== "running") return;
    if (e.holds.size > 0 || e.inflight > 0 || this.d.control?.(e.clot).mode === "user") {
      this.rearmIdle(e);
      return;
    }
    this.log(`${e.clot}: idle, stopping`);
    await this.stop(e.clot);
  }

  // ---- tabs ----------------------------------------------------------------------------------------------------------

  /** The caller's current tab (starting the browser, and making the tab, when needed), with the tabs a crash took. */
  async acquire(clot: string, caller: Caller, progress?: (text: string) => void): Promise<Acquired> {
    await this.start(clot, progress);
    const e = this.entry(clot);
    this.touch(clot);
    const key = ownerKey(caller);
    let tabId = e.current.get(key);
    if (tabId === undefined || !e.tabs.has(tabId)) tabId = this.ownerTabs(clot, key)[0];
    if (tabId === undefined) tabId = await this.createTab(e, key, ownerLabel(caller));
    e.current.set(key, tabId);
    const entry = e.tabs.get(tabId)!;
    entry.lastActionAt = this.clock.now();
    this.d.store.touchTab(clot, tabId, entry.lastActionAt);
    const lost = e.lost.filter((l) => l.owner === key);
    e.lost = e.lost.filter((l) => l.owner !== key);
    const userClosed = e.userClosed.filter((l) => l.owner === key);
    e.userClosed = e.userClosed.filter((l) => l.owner !== key);
    return { page: entry.tab.page, tabId, lost, userClosed };
  }

  async page(clot: string, caller: Caller): Promise<Page> {
    return (await this.acquire(clot, caller)).page;
  }

  /** Runs a tool against the caller's tab: the browser cannot idle-stop while it runs. */
  async use<T>(clot: string, caller: Caller, fn: (a: Acquired) => Promise<T>, progress?: (text: string) => void): Promise<T> {
    const e = this.entry(clot);
    e.inflight += 1;
    try {
      return await fn(await this.acquire(clot, caller, progress));
    } finally {
      e.inflight -= 1;
      this.touch(clot);
    }
  }

  private createTab(e: Entry, owner: string, label: string): Promise<string> {
    const run = async (): Promise<string> => {
      if (this.ownerTabs(e.clot, owner).length >= MAX_TABS_PER_OWNER) throw new Error(`${MAX_TABS_PER_OWNER} tabs are already open: close one first`);
      const conn = e.conn;
      if (!conn) throw new Error("the browser is not connected");
      e.creating = { owner, label };
      let tab: Tab;
      try {
        tab = await conn.newTab();
      } finally {
        e.creating = undefined;
      }
      // The browser went away while the tab was opening: nothing may be stored for a tab that is gone with it.
      if (e.conn !== conn) throw new Error("the browser stopped while the tab was opening");
      if (!e.tabs.has(tab.id)) this.register(e, tab, owner, label);
      if (e.shown === undefined) e.shown = tab.id;
      else this.refront(e);
      this.notify(e.clot);
      return tab.id;
    };
    const next = e.createChain.then(run, run);
    e.createChain = next.catch(() => undefined);
    return next;
  }

  /** The caller's own tabs, and switching which one its tools act on. A caller can only reach its own. */
  switchTab(clot: string, caller: Caller, tabId: string): boolean {
    const e = this.entry(clot);
    const key = ownerKey(caller);
    if (e.tabs.get(tabId)?.owner !== key) return false;
    e.current.set(key, tabId);
    return true;
  }

  /** Shows a tab: the only way the shown tab changes besides the shown tab closing. */
  async show(clot: string, tabId: string): Promise<boolean> {
    const e = this.entry(clot);
    const t = e.tabs.get(tabId);
    if (!t) return false;
    await t.tab.front();
    e.shown = tabId;
    this.notify(clot);
    return true;
  }

  /** A blank tab the user opens by hand: the main session's, and the one shown. Undefined while the browser is not running. */
  async openTab(clot: string): Promise<string | undefined> {
    const e = this.entry(clot);
    if (e.status !== "running" || !e.conn) return undefined;
    const id = await this.createTab(e, "main", "Main");
    await this.show(clot, id);
    return id;
  }

  /**
   * Closes a tab, by the user's hand (any owner's; a worker's next tool call says so) or by its own owner (a caller closes only its own).
   * The browser always keeps one tab. False when the tab is gone, or is not the caller's.
   */
  async closeTab(clot: string, tabId: string, by: "user" | Caller): Promise<boolean> {
    const e = this.entry(clot);
    const t = e.tabs.get(tabId);
    if (!t) return false;
    if (by !== "user" && t.owner !== ownerKey(by)) return false;
    if (by === "user" && t.owner !== "main") e.userClosed.push({ title: t.tab.title, url: t.tab.url, owner: t.owner, ownerLabel: t.ownerLabel });
    await this.closeTabs(e, [tabId]);
    return true;
  }

  /** Takes the tabs a closed pane or a stopped worker leaves: closes exactly the owner's. */
  async closeOwner(clot: string, owner: string): Promise<void> {
    const e = this.entry(clot);
    await this.closeTabs(e, this.ownerTabs(clot, owner));
    e.current.delete(owner);
    e.userClosed = e.userClosed.filter((l) => l.owner !== owner);
  }

  private async closeTabs(e: Entry, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    // Chromium exits when its last window closes: the main session gets a fresh tab first.
    if (ids.length >= e.tabs.size && e.conn) await this.createTab(e, "main", "Main").catch(() => undefined);
    for (const id of ids) {
      const t = e.tabs.get(id);
      if (!t) continue;
      e.ownClose.add(id);
      await t.tab.close().catch(() => undefined);
      this.onClosed(e, id);
      e.ownClose.delete(id);
    }
  }

  /** For tests and the control module: how many tool calls are running. */
  busy(clot: string): number {
    return this.entry(clot).inflight;
  }

  /** The tab with the latest action (what the live view shows when it opens). */
  shownTab(clot: string): string | undefined {
    return this.entry(clot).shown;
  }

  status(clot: string): Status {
    return this.entry(clot).status;
  }

  /** A worker's label, kept as the tab's `ownerLabel`, may be refreshed when its title changes: not needed today. */
  isRunning(clot: string): boolean {
    return this.entry(clot).status === "running";
  }
}
