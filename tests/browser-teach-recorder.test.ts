import { EventEmitter } from "node:events";
import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { BINDING, RECORDER_SOURCE, WORLD } from "../src/browser/teach/recorder-script.js";
import { TeachRecorder } from "../src/browser/teach/recorder.js";

class FakeSession extends EventEmitter {
  sent: { method: string; params: Record<string, unknown> }[] = [];
  detached = false;
  async send(method: string, params: Record<string, unknown> = {}) {
    this.sent.push({ method, params });
    if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "script-1" };
    if (method === "Page.captureScreenshot") return { data: Buffer.from("png").toString("base64") };
    return {};
  }
  async detach() {
    this.detached = true;
  }
}

const fakePage = (session: FakeSession, opened: { n: number }) =>
  ({ context: () => ({ newCDPSession: async () => (opened.n++, session) }), title: async () => "Title" }) as unknown as Page;

/** A manager with the three calls the recorder uses. */
function fakeManager(owners: Record<string, string>, pages: Record<string, Page>) {
  const emitter = new EventEmitter();
  return {
    emitter,
    manager: {
      on: (event: string, fn: (...a: unknown[]) => void) => (emitter.on(event, fn), () => emitter.off(event, fn)),
      pages: () => Object.entries(pages).map(([id, page]) => ({ id, owner: owners[id]!, ownerLabel: "x", page })),
      tabOwner: (_c: string, id: string) => owners[id],
    } as never,
  };
}

const click = JSON.stringify({ t: "click", role: "button", name: "Go", text: "Go", url: "https://a.test/", title: "A", pageX: 300, pageY: 40, editable: false });

describe("the Teach recorder", () => {
  it("injects the script into an isolated world of the user's tab, with the binding in that world only", async () => {
    const session = new FakeSession();
    const opened = { n: 0 };
    const { manager } = fakeManager({ t1: "main" }, { t1: fakePage(session, opened) });
    await new TeachRecorder({ manager, clot: "graphite" }).start();
    const add = session.sent.find((s) => s.method === "Page.addScriptToEvaluateOnNewDocument")!;
    expect(add.params).toMatchObject({ worldName: WORLD, source: RECORDER_SOURCE });
    expect(session.sent.find((s) => s.method === "Runtime.addBinding")!.params).toEqual({ name: BINDING, executionContextName: WORLD });
  });

  it("ignores workers' tabs, the ones that exist and the ones that open while recording", async () => {
    const sessions = [new FakeSession(), new FakeSession()];
    const opened = { n: 0 };
    const { manager, emitter } = fakeManager({ w: "worker-1", late: "worker-1" }, { w: fakePage(sessions[0]!, opened) });
    await new TeachRecorder({ manager, clot: "graphite" }).start();
    emitter.emit("tabOpened", { clot: "graphite", tabId: "late", page: fakePage(sessions[1]!, opened) });
    await new Promise((r) => setTimeout(r, 10));
    expect(opened.n).toBe(0);
  });

  it("records the pages the user opens (a tab owned by main that appears later)", async () => {
    const session = new FakeSession();
    const opened = { n: 0 };
    const owners: Record<string, string> = {};
    const { manager, emitter } = fakeManager(owners, {});
    await new TeachRecorder({ manager, clot: "graphite" }).start();
    owners.pop = "main";
    emitter.emit("tabOpened", { clot: "graphite", tabId: "pop", page: fakePage(session, opened) });
    await new Promise((r) => setTimeout(r, 10));
    expect(opened.n).toBe(1);
  });

  it("keeps the events the page reports, takes a crop around a click, and stops listening on stop", async () => {
    const session = new FakeSession();
    const { manager } = fakeManager({ t1: "main" }, { t1: fakePage(session, { n: 0 }) });
    const rec = new TeachRecorder({ manager, clot: "graphite", now: () => 7 });
    await rec.start();
    session.emit("Runtime.bindingCalled", { name: BINDING, payload: click });
    session.emit("Runtime.bindingCalled", { name: "other", payload: click });
    session.emit("Runtime.bindingCalled", { name: BINDING, payload: "garbage" });
    const result = await rec.stop();
    expect(result.events).toEqual([expect.objectContaining({ t: "click", name: "Go", at: 7 })]);
    expect(result.crops.get(0)?.toString()).toBe("png");
    const shot = session.sent.find((s) => s.method === "Page.captureScreenshot")!;
    expect(shot.params).toMatchObject({ clip: { x: 100, y: 0, width: 400, height: 300 } });
    expect(session.sent.map((s) => s.method)).toContain("Runtime.removeBinding");
    expect(session.sent.map((s) => s.method)).toContain("Page.removeScriptToEvaluateOnNewDocument");
    expect(session.detached).toBe(true);
    session.emit("Runtime.bindingCalled", { name: BINDING, payload: click });
    expect(rec.count()).toBe(1);
  });

  it("records a top-frame navigation as an event, and not a sub-frame's or a non-web page's", async () => {
    const session = new FakeSession();
    const { manager } = fakeManager({ t1: "main" }, { t1: fakePage(session, { n: 0 }) });
    const rec = new TeachRecorder({ manager, clot: "graphite", now: () => 9 });
    await rec.start();
    session.emit("Page.frameNavigated", { frame: { url: "https://b.test/x", id: "1" } });
    session.emit("Page.frameNavigated", { frame: { url: "https://ads.test/", id: "2", parentId: "1" } });
    session.emit("Page.frameNavigated", { frame: { url: "about:blank", id: "1" } });
    const result = await rec.stop();
    expect(result.events).toEqual([{ t: "navigate", url: "https://b.test/x", title: "", at: 9 }]);
  });

  it("the injected source is one self-contained expression that calls the binding, redacts in the page, and keeps no reference to the page's world", () => {
    expect(RECORDER_SOURCE).toContain(JSON.stringify(BINDING));
    expect(RECORDER_SOURCE).toContain("<secret>");
    expect(RECORDER_SOURCE).toMatch(/one-time-code/);
    expect(() => new Function(RECORDER_SOURCE)).not.toThrow();
  });
});
