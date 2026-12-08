import { EventEmitter } from "node:events";
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Asks, type AskRow } from "../src/asks.js";
import { BROWSER_ALREADY, askBrowserAction, askKey, browserKind, cropAround, tabBusyFrom, withdrawOnBrowserEvents, type BrowserAskPayload, type PendingAction } from "../src/asks/browser.js";
import { ASKED_NOTE, type ActionContext } from "../src/browser/tools.js";
import type { FileStore } from "../src/files/store.js";
import { Store } from "../src/store.js";
import { FakeConversation } from "./helpers/conversation.js";

let store: Store;
let conv: FakeConversation;
let asks: Asks;
let now = 1_000_000;
let pending: Map<string, PendingAction>;
let resumed: { clot: string; worker: string; text: string }[];
let released: string[];
let held: string[];
let waiting: Set<string>;
let rows: { clot: string; icon: string; text: string }[];
let tab: { present: boolean; running: boolean | undefined };
let kind: ReturnType<typeof browserKind>;
let files: FileStore;
let performed: string[];
let againResult: Awaited<ReturnType<ActionContext["again"]>>;
let performError: Error | undefined;
let kicked: string[];

const WORKER = "w1-0000";

/** What the tools hand the ask component for a click on "Send message". */
function action(o: Partial<ActionContext> = {}): ActionContext {
  return {
    clot: "graphite",
    caller: { kind: "worker", id: WORKER, title: "Check it" },
    tabId: "tab1",
    page: { url: () => "https://shop.example/cart?x=1" } as never,
    ref: "e5",
    info: { role: "button", name: "Send message", isLink: false, url: "https://shop.example/cart", tag: "button" },
    action: "click",
    target: "the Send message button",
    intent: "send the test message",
    pageKey: "https://shop.example/cart",
    perform: async () => {
      if (performError) throw performError;
      performed.push("click");
      return "Clicked the Send message button.";
    },
    again: async () => againResult,
    shot: async () => ({ png: await sharp({ create: { width: 1280, height: 800, channels: 3, background: "#ffffff" } }).png().toBuffer(), box: { x: 900, y: 700, width: 120, height: 40 }, viewport: { width: 1280, height: 800 } }),
    decision: { ask: "keyword", reason: 'Its name has the word "send".' },
    ...o,
  };
}

const open = (o: Partial<ActionContext> = {}) =>
  askBrowserAction(
    {
      asks,
      kind,
      files,
      pending,
      workers: { wait: (id) => void waiting.add(id), stopWaiting: (id) => void waiting.delete(id) },
      hold: (_clot, key) => void held.push(key),
      release: (_clot, key) => void released.push(key),
    },
    action(o),
  );
const rowsOf = () => store.openAsks().filter((r) => r.kind === "browser") as AskRow<BrowserAskPayload>[];
const snapshot = () => asks.snapshot(rowsOf()[0]!)!;

beforeEach(() => {
  store = new Store(":memory:");
  conv = new FakeConversation();
  files = store.files;
  pending = new Map();
  resumed = [];
  released = [];
  held = [];
  waiting = new Set();
  rows = [];
  performed = [];
  kicked = [];
  performError = undefined;
  againResult = { ok: true };
  tab = { present: true, running: true };
  for (const name of ["graphite", "home"]) {
    store.upsertClot(name);
    store.createSession({ id: `s-${name}`, clot: name, seed: null });
  }
  kind = browserKind({
    store: { hasTab: () => tab.present, running: () => tab.running },
    pending,
    resume: (clot, worker, text) => void resumed.push({ clot, worker, text }),
    release: (_clot, key) => void released.push(`kind:${key}`),
    say: (clot, line) => void rows.push({ clot, icon: line.icon, text: line.text }),
  });
  asks = new Asks({ store, conv, now: () => now, kick: (clot) => void kicked.push(clot), after: () => () => undefined, emit: () => undefined, timeoutMs: () => 10 * 60_000, kinds: [kind] });
});

describe("opening a browser ask", () => {
  it("opens the ask, tells the worker to end its turn, holds the browser and marks the worker waiting", async () => {
    expect(await open()).toBe(ASKED_NOTE);
    expect(ASKED_NOTE).toContain("End your turn now");
    const [row] = rowsOf();
    expect(row.payload).toMatchObject({ clot: "graphite", tabId: "tab1", url: "https://shop.example/cart", action: "click", role: "button", name: "Send message", target: "the Send message button", intent: "send the test message", reason: 'Its name has the word "send".', worker: WORKER, ref: "e5" });
    expect(row.dedupe).toBe(askKey(row.payload as BrowserAskPayload));
    expect(row.deadline).toBe(now + 10 * 60_000);
    expect(waiting.has(WORKER)).toBe(true);
    expect(held).toEqual([row.dedupe]);
    expect(pending.has(row.dedupe)).toBe(true);
    expect(conv.asksPosted).toEqual([{ clot: "graphite", askId: row.id }]);
    expect(performed).toEqual([]);
  });

  it("shows the crop, the host, the daemon's role and name (not the model's words), the intent and the reason", async () => {
    await open();
    const view = snapshot().view;
    expect(view.heading).toBe("Allow graphite to click “Send message”?");
    expect(view.shortHeading).toBe("Allow a click?");
    expect(view.rows).toEqual([
      { label: "Site", value: "shop.example" },
      { label: "Element", value: 'button “Send message”' },
      { label: "For", value: "send the test message" },
      { label: "Why it asks", value: 'Its name has the word "send".' },
    ]);
    expect(view.labels).toEqual({ allow: "Allow", block: "Block" });
    expect(view.image?.file).toBe((rowsOf()[0]!.payload as BrowserAskPayload).cropFileId);
    expect(view.image?.alt).toContain("shop.example");
    const stored = files.get(view.image!.file)!;
    const meta = await sharp(files.read(stored)!).metadata();
    expect([meta.width, meta.height]).toEqual([600, 400]);
  });

  it("still asks, without a picture, when the picture cannot be taken", async () => {
    expect(await open({ shot: async () => undefined })).toBe(ASKED_NOTE);
    expect(snapshot().view.image).toBeUndefined();
  });

  it("is one ask for the same thing on the same tab and page, and a different page or element is another", async () => {
    await open();
    expect(await open()).toBe(BROWSER_ALREADY);
    expect(rowsOf()).toHaveLength(1);
    await open({ pageKey: "https://shop.example/other" });
    await open({ info: { role: "button", name: "Share", isLink: false, url: "https://shop.example/cart", tag: "button" } });
    expect(rowsOf()).toHaveLength(3);
  });

  it("keeps the first card's callback when the same action is asked again", async () => {
    await open();
    const [row] = rowsOf();
    const first = pending.get(row.dedupe!);
    expect(await open({ perform: async () => "second" })).toBe(BROWSER_ALREADY);
    expect(pending.get(row.dedupe!)).toBe(first);
  });

  it("does not wait for the user when it could not be asked: too many open", async () => {
    for (let i = 0; i < 5; i++) await open({ info: { role: "button", name: `Send ${i}`, isLink: false, url: "https://shop.example/cart", tag: "button" } });
    held = [];
    released = [];
    waiting.clear();
    const text = await open({ info: { role: "button", name: "Send six", isLink: false, url: "https://shop.example/cart", tag: "button" } });
    expect(text).toContain("already with the user");
    expect(text).not.toContain("End your turn");
    expect(waiting.size).toBe(0);
    expect(rowsOf()).toHaveLength(5);
    expect(pending.size).toBe(5);
    expect(released).toHaveLength(1);
  });
});

describe("answering", () => {
  it("performs the click on Allow when the page is unchanged, posts a row, and resumes the worker once with the outcome", async () => {
    await open();
    const [row] = rowsOf();
    const result = await asks.answer(row.id, { action: "allow" });
    expect(result).toMatchObject({ status: "answered", result: "approved" });
    expect(performed).toEqual(["click"]);
    expect(rows).toEqual([{ clot: "graphite", icon: "CursorClick", text: "Clicked the Send message button (allowed)" }]);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ clot: "graphite", worker: WORKER });
    expect(resumed[0]!.text).toContain("allowed");
    expect(resumed[0]!.text).toContain("Clicked the Send message button.");
    expect(resumed[0]!.text).toContain("fresh snapshot");
    expect(released).toEqual([`kind:${row.dedupe}`]);
    expect(pending.size).toBe(0);
    expect(store.notes("graphite")).toEqual([]);
  });

  it("performs on the locator the check found again", async () => {
    const loc = { found: true } as never;
    const perform = vi.fn(async (l?: unknown) => (l === loc ? "on the found one" : "on the first one"));
    againResult = { ok: true, locator: loc };
    await open({ perform });
    await asks.answer(rowsOf()[0]!.id, { action: "allow" });
    expect(perform).toHaveBeenCalledWith(loc);
  });

  it("withdraws on Allow when the page changed, clicks nothing, and resumes the worker once", async () => {
    await open();
    againResult = { ok: false, reason: "the page changed" };
    const result = await asks.answer(rowsOf()[0]!.id, { action: "allow" });
    expect(result).toMatchObject({ status: "answered", result: "withdrawn" });
    expect(performed).toEqual([]);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.text).toContain("the page changed");
    expect(resumed[0]!.text).toContain("nothing was done");
  });

  it("withdraws when the element cannot be checked at all", async () => {
    await open({
      again: async () => {
        throw new Error("Target closed");
      },
    });
    expect(await asks.answer(rowsOf()[0]!.id, { action: "allow" })).toMatchObject({ result: "withdrawn" });
    expect(performed).toEqual([]);
    expect(resumed).toHaveLength(1);
  });

  it("closes as failed when the click does not work, and tells the worker", async () => {
    await open();
    performError = new Error("Timeout 8000ms exceeded");
    expect(await asks.answer(rowsOf()[0]!.id, { action: "allow" })).toMatchObject({ result: "failed" });
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.text).toContain("did not work");
  });

  it("does nothing on Block, says so to the worker once, and leaves the main session without a note", async () => {
    await open();
    expect(await asks.answer(rowsOf()[0]!.id, { action: "block" })).toMatchObject({ result: "declined" });
    expect(performed).toEqual([]);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.text).toContain("blocked");
    expect(store.notes("graphite")).toEqual([]);
  });

  it("closes only once when Allow is pressed twice", async () => {
    await open();
    const id = rowsOf()[0]!.id;
    await Promise.all([asks.answer(id, { action: "allow" }), asks.answer(id, { action: "allow" })]);
    expect(performed).toEqual(["click"]);
    expect(resumed).toHaveLength(1);
  });

  it("hands a typed reply to the main session as the user's feedback, closes the ask, and resumes the worker once", async () => {
    await open();
    expect(await asks.onUserMessage("graphite", "No, do not send it; use the other form")).toBe(true);
    expect(rowsOf()).toEqual([]);
    expect(performed).toEqual([]);
    const next = store.nextPending("graphite");
    expect(next?.text).toContain("No, do not send it; use the other form");
    expect(next?.text).toContain("message_worker");
    expect(kicked).toContain("graphite");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.text).toContain("replied in the chat");
    expect(resumed[0]!.text).toContain("not done");
  });

  it("blocks at the deadline, tells the worker once, and leaves the main session without a note", async () => {
    await open();
    now += 11 * 60_000;
    await asks.sweep(false);
    expect(rowsOf()).toEqual([]);
    expect(performed).toEqual([]);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.text).toContain("did not answer within 10 minutes");
    expect(resumed[0]!.text).toContain("blocked");
    expect(conv.posts.some((p) => p.text.startsWith("Blocked: no answer within 10 minutes"))).toBe(true);
    expect(store.notes("graphite")).toEqual([]);
  });

  it("closes an ask a stop caught half-way as unknown, and resumes the worker once", async () => {
    await open();
    store.moveAsk(rowsOf()[0]!.id, "open", "busy");
    await asks.sweep(true);
    expect(rowsOf()).toEqual([]);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.text).toContain("not known");
  });
});

describe("withdrawal", () => {
  it("is decided from stored rows, synchronously, never from a live tab", async () => {
    await open();
    const row = rowsOf()[0]!;
    expect(kind.stale!(row, now)).toBeUndefined();
    tab.present = false;
    expect(kind.stale!(row, now)).toBe("the tab was closed");
    tab = { present: true, running: false };
    expect(kind.stale!(row, now)).toBe("the browser stopped");
    tab = { present: true, running: undefined };
    expect(kind.stale!(row, now)).toBeUndefined();
    pending.clear();
    expect(kind.stale!(row, now)).toMatch(/restarted/);
  });

  it("withdraws asks at startup whose tab row is gone, whose browser stopped, or that a restart orphaned, each telling the worker once", async () => {
    await open();
    await open({ tabId: "tab2", pageKey: "https://shop.example/two" });
    await open({ tabId: "tab3", pageKey: "https://shop.example/three" });
    tab.present = false;
    await asks.sweep(true);
    expect(rowsOf()).toEqual([]);
    expect(resumed).toHaveLength(3);
    expect(performed).toEqual([]);
  });

  it("withdraws on Allow when the stored rows say it is stale, without carrying the answer out", async () => {
    await open();
    tab.present = false;
    expect(await asks.answer(rowsOf()[0]!.id, { action: "allow" })).toMatchObject({ status: "closed", result: "withdrawn" });
    expect(performed).toEqual([]);
    expect(resumed).toHaveLength(1);
  });

  describe("from the browser's events", () => {
    let browser: EventEmitter;
    beforeEach(() => {
      browser = new EventEmitter();
      withdrawOnBrowserEvents({ on: (event: string, fn: (...a: never[]) => void) => (browser.on(event, fn as never), () => undefined) } as never, asks);
    });
    const settle = () => new Promise((r) => setTimeout(r, 5));

    it("withdraws when the ask's tab closes, and not for another tab or Clot", async () => {
      await open();
      browser.emit("tabClosed", { clot: "graphite", tabId: "other", owner: "w2" });
      browser.emit("tabClosed", { clot: "home", tabId: "tab1", owner: "w1" });
      await settle();
      expect(rowsOf()).toHaveLength(1);
      browser.emit("tabClosed", { clot: "graphite", tabId: "tab1", owner: WORKER });
      await settle();
      expect(rowsOf()).toEqual([]);
      expect(resumed).toHaveLength(1);
      expect(resumed[0]!.text).toContain("the tab was closed");
    });

    it("withdraws when the tab navigates to another origin or path, not for the same page", async () => {
      await open();
      browser.emit("navigated", { clot: "graphite", tabId: "tab1", url: "https://shop.example/cart?page=2" });
      await settle();
      expect(rowsOf()).toHaveLength(1);
      browser.emit("navigated", { clot: "graphite", tabId: "tab1", url: "https://shop.example/checkout" });
      await settle();
      expect(rowsOf()).toEqual([]);
      expect(resumed).toHaveLength(1);
      expect(resumed[0]!.text).toContain("the page changed");
    });

    it("withdraws when the browser stops", async () => {
      await open();
      browser.emit("stopped", { clot: "graphite" });
      await settle();
      expect(rowsOf()).toEqual([]);
      expect(resumed).toHaveLength(1);
      expect(resumed[0]!.text).toContain("the browser stopped");
    });

    it("does not withdraw an ask being carried out: a click that navigates is its own doing", async () => {
      let release!: () => void;
      await open({
        perform: () =>
          new Promise<string>((resolve) => {
            release = () => resolve("Clicked.");
          }),
      });
      const answered = asks.answer(rowsOf()[0]!.id, { action: "allow" });
      await settle();
      browser.emit("navigated", { clot: "graphite", tabId: "tab1", url: "https://shop.example/sent" });
      await settle();
      expect(rowsOf()).toHaveLength(1);
      release();
      expect(await answered).toMatchObject({ result: "approved" });
      expect(resumed).toHaveLength(1);
    });
  });
});

describe("the tab holds while an ask is open", () => {
  it("refuses with the waiting message for that tab only", async () => {
    await open();
    const busy = tabBusyFrom((clot) => store.openAsks(clot));
    expect(busy("graphite", "tab1")).toContain("waiting for the user's answer");
    expect(busy("graphite", "tab2")).toBeUndefined();
    expect(busy("home", "tab1")).toBeUndefined();
    await asks.answer(rowsOf()[0]!.id, { action: "block" });
    expect(busy("graphite", "tab1")).toBeUndefined();
  });
});

describe("the dialog and Enter", () => {
  it("shows what an Enter or a dialog is", async () => {
    await open({ action: "enter", target: "the comment box", info: { role: "textbox", name: "Comment", isLink: false, url: "https://shop.example/cart", tag: "textarea" } });
    await open({ action: "dialog", target: "the dialog", info: { role: "button", name: "Delete everything?", isLink: false, url: "https://shop.example/cart", tag: "dialog" } });
    const [enter, dialog] = rowsOf().map((r) => asks.snapshot(r)!.view);
    expect(enter!.heading).toBe("Allow graphite to press Enter in a form?");
    expect(dialog!.heading).toBe("Allow graphite to accept a dialog?");
  });

  it("posts a row for a dialog it accepted", async () => {
    await open({ action: "dialog", target: "the dialog", info: { role: "button", name: "Sure?", isLink: false, url: "https://shop.example/cart", tag: "dialog" } });
    await asks.answer(rowsOf()[0]!.id, { action: "allow" });
    expect(rows).toEqual([{ clot: "graphite", icon: "ChatCircle", text: "Accepted a dialog (allowed)" }]);
  });

  it("withdraws on Allow when the dialog is gone", async () => {
    const { Withdrawn } = await import("../src/browser/tools.js");
    await open({
      action: "dialog",
      target: "the dialog",
      info: { role: "button", name: "Sure?", isLink: false, url: "https://shop.example/cart", tag: "dialog" },
      perform: async () => {
        throw new Withdrawn("the dialog is gone");
      },
    });
    expect(await asks.answer(rowsOf()[0]!.id, { action: "allow" })).toMatchObject({ result: "withdrawn" });
    expect(resumed[0]!.text).toContain("the dialog is gone");
  });
});

describe("the picture", () => {
  const white = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: "#ffffff" } }).png().toBuffer();
  const pixel = async (png: Buffer, x: number, y: number) => {
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    const i = (y * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };

  it("is 600 by 400, centred on the element, with its box outlined", async () => {
    const out = await cropAround({ png: await white(1280, 800), box: { x: 600, y: 400, width: 100, height: 40 }, viewport: { width: 1280, height: 800 } });
    const meta = await sharp(out).metadata();
    expect([meta.width, meta.height]).toEqual([600, 400]);
    // The crop's left edge is 650 - 300 = 350 and its top 420 - 200 = 220: the box's top-left is at (250, 180) in it, the outline 3px outside.
    expect(await pixel(out, 250 - 3, 200)).not.toEqual([255, 255, 255]);
    expect(await pixel(out, 10, 10)).toEqual([255, 255, 255]);
  });

  it("stays inside the page for an element at an edge", async () => {
    const out = await cropAround({ png: await white(1280, 800), box: { x: 1200, y: 760, width: 70, height: 30 }, viewport: { width: 1280, height: 800 } });
    const meta = await sharp(out).metadata();
    expect([meta.width, meta.height]).toEqual([600, 400]);
    expect(await pixel(out, 593, 375)).not.toEqual([255, 255, 255]);
  });

  it("follows the picture's scale, and gives the top of the page without a box", async () => {
    const out = await cropAround({ png: await white(2560, 1600), box: { x: 600, y: 400, width: 100, height: 40 }, viewport: { width: 1280, height: 800 } });
    expect((await sharp(out).metadata()).width).toBe(600);
    const none = await cropAround({ png: await white(1280, 800), viewport: { width: 1280, height: 800 } });
    expect(await pixel(none, 5, 5)).toEqual([255, 255, 255]);
    const off = await cropAround({ png: await white(1280, 800), box: { x: 5000, y: 5000, width: 10, height: 10 }, viewport: { width: 1280, height: 800 } });
    expect((await sharp(off).metadata()).height).toBe(400);
  });
});
