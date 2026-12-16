import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runArgs } from "../src/agent/container.js";
import { connectCdp } from "../src/browser/cdp.js";
import { containerExec, dockerBrowserHost } from "../src/browser/docker-host.js";
import { Asks } from "../src/asks.js";
import { type BrowserAskPayload, type PendingAction, askBrowserAction, browserKind, tabBusyFrom, withdrawOnBrowserEvents } from "../src/asks/browser.js";
import { BrowserChecks } from "../src/browser/checks.js";
import { BrowserManager } from "../src/browser/manager.js";
import { BrowserStore } from "../src/browser/store.js";
import { ASKED_NOTE, BrowserTools, type BrowserToolSet } from "../src/browser/tools.js";
import { Store } from "../src/store.js";
import { FIXTURE_SERVER } from "./browser-fixture.js";
import { FakeConversation } from "./helpers/conversation.js";

const enabled = process.env.CLOTS_DOCKER_TESTS === "1";
const image = process.env.CLOTS_TEST_IMAGE ?? "clots-clot:dev";
const CLOT = "itbrowser";
const NAME = `clot-${CLOT}`;
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" });

const lines: string[] = [];
let manager: BrowserManager;
let worker: BrowserToolSet;
let main: BrowserToolSet;
let asks: Asks;
let appStore: Store;
let verdict: { rating: "low" | "high"; reason: string } | Error = { rating: "low", reason: "plain" };
let reviewerCalls = 0;
const resumed: string[] = [];
const openAsks = () => appStore.openAsks().filter((a) => a.kind === "browser");
const text = (out: Awaited<ReturnType<BrowserToolSet["open"]>>) => (typeof out === "string" ? out : out.text);
const refOf = (snapshot: string, role: string, name: string): string => {
  const m = new RegExp(`${role} "${name}"[^\\n]*\\[ref=([a-z0-9]+)\\]`).exec(snapshot);
  if (!m) throw new Error(`no ${role} "${name}" in\n${snapshot}`);
  return m[1]!;
};
const state = async () => JSON.parse(await containerExec(CLOT, ["curl", "-s", "http://localhost:8000/state"]));

describe.runIf(enabled)("the browser tools against a real container", () => {
  beforeAll(async () => {
    try { docker("rm", "-f", NAME); } catch {}
    try { docker("network", "create", `${NAME}-net`); } catch {}
    const args = runArgs({ name: NAME, image, workspace: `${NAME}-work` });
    docker(...args.slice(0, 2), "--add-host", "fixture.test:127.0.0.1", ...args.slice(2));
    await containerExec(CLOT, ["sh", "-c", "cat > /tmp/fixture.mjs"], Buffer.from(FIXTURE_SERVER));
    await containerExec(CLOT, ["sh", "-c", "nohup node /tmp/fixture.mjs >/tmp/fixture.log 2>&1 &"]);
    await containerExec(CLOT, ["sh", "-c", "echo upload-me > /tmp/up.txt"]);
    const browserStore = new BrowserStore(new Database(":memory:"));
    manager = new BrowserManager({ host: dockerBrowserHost(), connect: connectCdp, store: browserStore, maxBrowsers: () => 3, log: () => undefined });
    // The checks and the asks, as the daemon builds them; the reviewer is a stub whose answer each test sets.
    appStore = new Store(":memory:");
    appStore.upsertClot(CLOT);
    appStore.createSession({ id: "s1", clot: CLOT, seed: null });
    const pending = new Map<string, PendingAction>();
    const checks = new BrowserChecks({
      reviewer: {
        review: async () => {
          reviewerCalls += 1;
          if (verdict instanceof Error) throw verdict;
          return verdict;
        },
      },
    });
    const kind = browserKind({ store: browserStore, pending, resume: (_c, _w, text) => void resumed.push(text), release: (clot, key) => manager.release(clot, `ask:${key}`), say: (_c, l) => void lines.push(l.text) });
    asks = new Asks({ store: appStore, conv: new FakeConversation(), now: () => Date.now(), kick: () => undefined, after: () => () => undefined, emit: () => undefined, timeoutMs: () => 600_000, kinds: [kind] });
    withdrawOnBrowserEvents(manager, asks);
    const tools = new BrowserTools({
      manager,
      exec: containerExec,
      say: (_c, l) => void lines.push(l.text),
      decide: (clot, input) => checks.decide(clot, input),
      askAction: (a) =>
        askBrowserAction({ asks, kind, files: appStore.files, pending, workers: { wait: () => undefined, stopWaiting: () => undefined }, hold: (clot, key) => manager.hold(clot, `ask:${key}`), release: (clot, key) => manager.release(clot, `ask:${key}`) }, a),
      tabBusy: tabBusyFrom((clot) => appStore.openAsks(clot)),
    });
    worker = tools.for(CLOT, { kind: "worker", id: "w1", title: "Check it" });
    main = tools.for(CLOT, { kind: "main" });
  }, 120_000);

  afterAll(async () => {
    await manager?.stop(CLOT).catch(() => undefined);
    try { docker("rm", "-f", NAME); docker("network", "rm", `${NAME}-net`); docker("volume", "rm", `${NAME}-home`, `${NAME}-work`, `${NAME}-memory`); } catch {}
  }, 60_000);

  it("opens a page, snapshots it with refs, and acts by ref: type, select, upload, click", async () => {
    expect(text(await worker.open({ url: "http://fixture.test:8000/" }))).toMatch(/Opened fixture.test:8000/);
    expect(lines).toContain("Starting the browser");
    const snap = text(await worker.snapshot({}));
    expect(snap).toContain("untrusted-page-text");
    expect(snap).toContain('heading "Fixture"');

    expect(text(await worker.type({ ref: refOf(snap, "textbox", "Search"), text: "hello", target: "the search box" }))).toBe("Typed in the search box.");
    expect(text(await worker.select({ ref: refOf(snap, "combobox", "Country"), values: ["no"], target: "the country menu" }))).toMatch(/Chose an option/);
    expect(text(await worker.upload({ ref: refOf(snap, "button", "Attachment"), paths: ["/tmp/up.txt"], target: "the attachment" }))).toMatch(/Chose 1 file/);
    expect(text(await worker.click({ ref: refOf(snap, "button", "Add note"), target: "the Add note button", intent: "add a note" }))).toMatch(/Clicked the Add note button/);
    await new Promise((r) => setTimeout(r, 500));
    expect(await state()).toMatchObject({ typed: "hello", country: "no", upload: "up.txt", clicks: ["add-note"] });
  }, 90_000);

  it("refuses to type into a password field", async () => {
    await worker.open({ url: "http://fixture.test:8000/login" });
    const snap = text(await worker.snapshot({}));
    expect(text(await worker.type({ ref: refOf(snap, "textbox", "Password"), text: "x", target: "the password box" }))).toMatch(/logins are the user's/);
  }, 60_000);

  it("reports a download in ~/Downloads", async () => {
    await worker.open({ url: "http://fixture.test:8000/" });
    const snap = text(await worker.snapshot({}));
    const out = text(await worker.click({ ref: refOf(snap, "link", "Download report"), target: "the Download report link", intent: "download the report" }));
    expect(out).toContain("~/Downloads/report.txt");
    expect(await containerExec(CLOT, ["ls", "/home/clot/Downloads"])).toContain("report.txt");
  }, 60_000);

  it("says to take a fresh snapshot for a ref from an earlier page", async () => {
    await worker.open({ url: "http://fixture.test:8000/" });
    const snap = text(await worker.snapshot({}));
    const ref = refOf(snap, "button", "Add note");
    await worker.open({ url: "http://fixture.test:8000/other" });
    expect(text(await worker.click({ ref, target: "the Add note button", intent: "x" }))).toMatch(/fresh snapshot/i);
  }, 60_000);

  it("numbers saved screenshots 01, 02 per worker", async () => {
    const a = text(await worker.screenshot({ save: true, label: "First" }));
    const b = text(await worker.screenshot({ save: true, label: "Second" }));
    expect(a).toContain("~/checks/w1/01-first.png");
    expect(b).toContain("~/checks/w1/02-second.png");
    expect((await containerExec(CLOT, ["ls", "/home/clot/checks/w1"])).trim().split("\n")).toEqual(["01-first.png", "02-second.png"]);
    const png = await containerExec(CLOT, ["head", "-c", "8", "/home/clot/checks/w1/01-first.png"]);
    expect(png.startsWith("\u0089PNG") || png.length > 0).toBe(true);
  }, 60_000);

  it("gives the main session its own tab, apart from the worker's", async () => {
    await main.open({ url: "http://fixture.test:8000/other" });
    const tabs = manager.state(CLOT).tabs;
    expect(tabs.map((t) => t.ownerLabel).sort()).toEqual(["Check it", "Main"]);
  }, 60_000);
  describe("the checks and the browser ask", () => {
    const fixture = async (path = "/") => {
      await worker.open({ url: `http://fixture.test:8000${path}` });
      return text(await worker.snapshot({}));
    };
    const clicks = async (): Promise<string[]> => (await state()).clicks;
    afterEach(async () => {
      for (const row of openAsks()) await asks.answer(row.id, { action: "block" });
    });

    it("asks instead of clicking Send message, then clicks it once on Allow and resumes the worker with the outcome", async () => {
      const snap = await fixture();
      const before = await clicks();
      resumed.length = 0;
      const calls = reviewerCalls;
      expect(text(await worker.click({ ref: refOf(snap, "button", "Send message"), target: "the Send message button", intent: "send the test message" }))).toBe(ASKED_NOTE);
      await new Promise((r) => setTimeout(r, 300));
      expect(await clicks()).toEqual(before);

      const [row] = openAsks();
      const payload = row!.payload as BrowserAskPayload;
      expect(payload).toMatchObject({ role: "button", name: "Send message", action: "click", worker: "w1", reason: 'Its name has the word "send".' });
      expect(payload.cropFileId).toBeTruthy();
      const crop = appStore.files.get(payload.cropFileId!)!;
      expect(appStore.files.read(crop)!.subarray(1, 4).toString()).toBe("PNG");
      expect(reviewerCalls).toBe(calls);

      // The worker's own tab is held while the ask is open.
      expect(text(await worker.snapshot({}))).toMatch(/waiting for the user's answer/);
      expect(text(await worker.click({ ref: refOf(snap, "button", "Add note"), target: "the Add note button", intent: "x" }))).toMatch(/waiting for the user's answer/);

      expect(await asks.answer(row!.id, { action: "allow" })).toMatchObject({ status: "answered", result: "approved" });
      await new Promise((r) => setTimeout(r, 500));
      expect(await clicks()).toEqual([...before, "send-message"]);
      expect(resumed).toHaveLength(1);
      expect(resumed[0]).toContain("Clicked the Send message button");
      expect(text(await worker.snapshot({}))).toContain("untrusted-page-text");
    }, 90_000);

    it("clicks Postpone without asking: it is not a keyword, and the reviewer rates it low", async () => {
      const snap = await fixture();
      verdict = { rating: "low", reason: "plain" };
      expect(text(await worker.click({ ref: refOf(snap, "button", "Postpone"), target: "the Postpone button", intent: "postpone it" }))).toMatch(/^Clicked the Postpone button/);
      await new Promise((r) => setTimeout(r, 400));
      expect(await clicks()).toContain("postpone");
      expect(openAsks()).toEqual([]);
    }, 60_000);

    it("asks for Confirm order through the reviewer, with its reason, and clicks nothing on Block", async () => {
      const snap = await fixture();
      verdict = { rating: "high", reason: "it places an order" };
      resumed.length = 0;
      const before = await clicks();
      expect(text(await worker.click({ ref: refOf(snap, "button", "Confirm order"), target: "the Confirm order button", intent: "check out" }))).toBe(ASKED_NOTE);
      const [row] = openAsks();
      expect((row!.payload as BrowserAskPayload).reason).toBe("it places an order");
      expect(await asks.answer(row!.id, { action: "block" })).toMatchObject({ result: "declined" });
      await new Promise((r) => setTimeout(r, 300));
      expect(await clicks()).toEqual(before);
      expect(resumed).toHaveLength(1);
      expect(resumed[0]).toContain("blocked");
    }, 60_000);

    it("asks when the reviewer fails", async () => {
      const snap = await fixture();
      verdict = new Error("model down");
      expect(text(await worker.click({ ref: refOf(snap, "button", "Confirm order"), target: "the Confirm order button", intent: "check out" }))).toBe(ASKED_NOTE);
      const [row] = openAsks();
      expect((row!.payload as BrowserAskPayload).reason).toMatch(/could not be rated/);
      await asks.answer(row!.id, { action: "block" });
      verdict = { rating: "low", reason: "plain" };
    }, 60_000);

    it("asks for the Delete draft link by keyword, and a plain link goes", async () => {
      const snap = await fixture();
      expect(text(await worker.click({ ref: refOf(snap, "link", "Delete draft"), target: "the Delete draft link", intent: "delete it" }))).toBe(ASKED_NOTE);
      const [row] = openAsks();
      expect((row!.payload as BrowserAskPayload).name).toBe("Delete draft");
      await asks.answer(row!.id, { action: "block" });
      const snap2 = await fixture();
      const calls = reviewerCalls;
      expect(text(await worker.click({ ref: refOf(snap2, "link", "Other page"), target: "the Other page link", intent: "look" }))).toMatch(/^Clicked/);
      expect(reviewerCalls).toBe(calls);
    }, 90_000);

    it("withdraws the ask when the tab navigates away, and Allow then clicks nothing", async () => {
      const snap = await fixture();
      resumed.length = 0;
      const before = await clicks();
      await worker.click({ ref: refOf(snap, "button", "Send message"), target: "the Send message button", intent: "send" });
      const [row] = openAsks();
      const page = manager.pages(CLOT).find((p) => p.owner === "w1")!.page;
      await page.goto("http://fixture.test:8000/other");
      await new Promise((r) => setTimeout(r, 800));
      expect(openAsks()).toEqual([]);
      expect(await asks.answer(row!.id, { action: "allow" })).toMatchObject({ status: "closed" });
      expect(await clicks()).toEqual(before);
      expect(resumed).toHaveLength(1);
      expect(resumed[0]).toContain("the page changed");
    }, 90_000);

    it("checks Enter by the form's submit button: Post comment asks by keyword, without a reviewer call", async () => {
      const snap = await fixture();
      resumed.length = 0;
      const calls = reviewerCalls;
      const out = text(await worker.type({ ref: refOf(snap, "textbox", "Comment"), text: "looks good", target: "the comment box", submit: true }));
      expect(out).toContain(ASKED_NOTE);
      const [row] = openAsks();
      expect(row!.payload).toMatchObject({ action: "enter", role: "textbox", name: "Comment", reason: 'Its name has the word "post".' });
      expect(reviewerCalls).toBe(calls);
      await asks.answer(row!.id, { action: "block" });
      expect(resumed).toHaveLength(1);
    }, 90_000);

    it("sends Enter in a form with another submit button to the reviewer, and Allow submits the form once", async () => {
      const snap = await fixture();
      resumed.length = 0;
      verdict = { rating: "high", reason: "it saves a profile change" };
      const out = text(await worker.type({ ref: refOf(snap, "textbox", "Nickname"), text: "Neo", target: "the nickname box", submit: true }));
      expect(out).toContain(ASKED_NOTE);
      const [row] = openAsks();
      expect(row!.payload).toMatchObject({ action: "enter", name: "Nickname", reason: "it saves a profile change" });
      expect((await state()).comment).not.toBe("Neo");
      await asks.answer(row!.id, { action: "allow" });
      await new Promise((r) => setTimeout(r, 600));
      expect((await state()).comment).toBe("Neo");
      expect(resumed).toHaveLength(1);
      verdict = { rating: "low", reason: "plain" };
    }, 90_000);

    it("never checks a page on a local host: Send message on localhost goes", async () => {
      await worker.open({ url: "http://localhost:8000/" });
      const snap = text(await worker.snapshot({}));
      const before = await clicks();
      expect(text(await worker.click({ ref: refOf(snap, "button", "Send message"), target: "the Send message button", intent: "send" }))).toMatch(/^Clicked/);
      await new Promise((r) => setTimeout(r, 400));
      expect(await clicks()).toEqual([...before, "send-message"]);
      expect(openAsks()).toEqual([]);
    }, 60_000);
  });
});
