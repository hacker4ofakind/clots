import type { CDPSession, Page } from "playwright-core";
import type { BrowserManager } from "../manager.js";
import { BINDING, RECORDER_SOURCE, WORLD } from "./recorder-script.js";
import { type RawEvent, parseEvent } from "./recording.js";

/** The crop around a click. */
export const CROP_WIDTH = 400;
export const CROP_HEIGHT = 300;
/** Crops kept per recording, and how long one may take. */
export const MAX_CROPS = 200;
const CROP_TIMEOUT_MS = 3_000;
/** Events kept per recording: a runaway page cannot fill the daemon's memory. */
export const MAX_EVENTS = 5_000;

export type RecorderManager = Pick<BrowserManager, "on" | "pages" | "tabOwner">;

export interface RecorderDeps {
  manager: RecorderManager;
  clot: string;
  now?: () => number;
  log?: (line: string) => void;
}

interface Attached {
  session: CDPSession;
  scriptId: string;
}

export interface RecordingResult {
  events: RawEvent[];
  /** A PNG per click event, by the event's index in `events`. */
  crops: Map<number, Buffer>;
}

/**
 * Records what the user does in a Clot's browser while they have control: a script injected into an isolated world of every page of
 * the Clot's own tabs (the main session's, and the pages they open), reporting through a CDP binding that page scripts cannot see or
 * call. Workers' tabs are never instrumented: the Teach worker's own dry run must not end up in the recording.
 */
export class TeachRecorder {
  private events: RawEvent[] = [];
  private crops = new Map<number, Buffer>();
  private attached = new Map<string, Attached | "pending">();
  private pending = new Set<Promise<unknown>>();
  private off: (() => void)[] = [];
  private stopped = false;
  private now: () => number;

  constructor(private d: RecorderDeps) {
    this.now = d.now ?? Date.now;
  }

  /** How many events were recorded so far. */
  count(): number {
    return this.events.length;
  }

  async start(): Promise<void> {
    const { manager, clot } = this.d;
    this.off.push(manager.on("tabOpened", (e) => void (e.clot === clot && this.consider(e.tabId, e.page))));
    this.off.push(manager.on("tabClosed", (e) => void (e.clot === clot && this.forget(e.tabId))));
    await Promise.all(manager.pages(clot).map((p) => this.consider(p.id, p.page)));
  }

  private forget(tabId: string): void {
    const a = this.attached.get(tabId);
    this.attached.delete(tabId);
    if (a && a !== "pending") void a.session.detach().catch(() => undefined);
  }

  private async consider(tabId: string, page: Page): Promise<void> {
    if (this.stopped || this.attached.has(tabId)) return;
    // The main session's tabs and the pages the user opens from them; a worker's tab is never recorded.
    if (this.d.manager.tabOwner(this.d.clot, tabId) !== "main") return;
    this.attached.set(tabId, "pending");
    try {
      const session = await page.context().newCDPSession(page);
      session.on("Runtime.bindingCalled", (e) => {
        if (e.name === BINDING) this.onBinding(session, e.payload);
      });
      session.on("Page.frameNavigated", (e) => {
        const f = e.frame;
        if (f.parentId !== undefined || !/^https?:/.test(f.url)) return;
        this.push({ t: "navigate", url: f.url.slice(0, 2000), title: "", at: this.now() });
      });
      session.on("Page.domContentEventFired", () => {
        const last = [...this.events].reverse().find((x) => x.t === "navigate");
        if (last?.t === "navigate" && last.title === "") void page.title().then((title) => void (last.title = title.slice(0, 200)), () => undefined);
      });
      await session.send("Page.enable");
      // bindingCalled reaches this session only while its Runtime domain is enabled.
      await session.send("Runtime.enable");
      await session.send("Runtime.addBinding", { name: BINDING, executionContextName: WORLD });
      const { identifier } = await session.send("Page.addScriptToEvaluateOnNewDocument", { source: RECORDER_SOURCE, worldName: WORLD, runImmediately: true });
      if (this.stopped || !this.attached.has(tabId)) {
        await this.release(session, identifier);
        return;
      }
      this.attached.set(tabId, { session, scriptId: identifier });
    } catch (error) {
      this.attached.delete(tabId);
      this.d.log?.(`[teach] could not record tab ${tabId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private push(e: RawEvent): number {
    if (this.stopped || this.events.length >= MAX_EVENTS) return -1;
    this.events.push(e);
    return this.events.length - 1;
  }

  private onBinding(session: CDPSession, payload: string): void {
    const e = parseEvent(payload, this.now());
    if (!e) return;
    const index = this.push(e);
    if (index < 0 || e.t !== "click" || this.crops.size >= MAX_CROPS) return;
    // The crop is taken at once: the page may be about to navigate. A page that has gone by then leaves no crop.
    const job = this.crop(session, e.pageX, e.pageY).then(
      (png) => void (png && this.crops.set(index, png)),
      () => undefined,
    );
    this.pending.add(job);
    void job.finally(() => this.pending.delete(job));
  }

  private async crop(session: CDPSession, pageX: number, pageY: number): Promise<Buffer | undefined> {
    const shot = session.send("Page.captureScreenshot", {
      format: "png",
      clip: { x: Math.max(0, pageX - CROP_WIDTH / 2), y: Math.max(0, pageY - CROP_HEIGHT / 2), width: CROP_WIDTH, height: CROP_HEIGHT, scale: 1 },
    });
    const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), CROP_TIMEOUT_MS).unref?.());
    const r = await Promise.race([shot, timeout]);
    return r ? Buffer.from(r.data, "base64") : undefined;
  }

  private async release(session: CDPSession, scriptId: string): Promise<void> {
    await session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(() => undefined);
    await session.send("Runtime.removeBinding", { name: BINDING }).catch(() => undefined);
    await session.detach().catch(() => undefined);
  }

  /** Ends the recording: the script and binding come off every page, and what was recorded is returned. */
  async stop(): Promise<RecordingResult> {
    this.stopped = true;
    for (const off of this.off) off();
    this.off = [];
    await Promise.allSettled([...this.pending]);
    const attached = [...this.attached.values()];
    this.attached.clear();
    await Promise.all(attached.flatMap((a) => (a === "pending" ? [] : [this.release(a.session, a.scriptId)])));
    return { events: this.events, crops: this.crops };
  }
}
