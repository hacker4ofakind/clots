import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Clot } from "../src/clot.js";
import { Store } from "../src/store.js";
import { clotHarness } from "./helpers/audit.js";

const RESET = () => Math.floor(Date.parse("2026-12-16T13:00:00Z") / 1000);

let window: number | undefined;
let h: ReturnType<typeof clotHarness>;
let clot: Clot;

const active = () => h.store.activeSession("graphite")!;
const notes = () => h.conv.posts.filter((p) => p.kind === "note").map((p) => p.text);
const recaps = () => h.kinds().filter((k) => k === "recap").length;
const intros = () => notes().filter((n) => n.startsWith("New session"));

beforeEach(async () => {
  window = undefined;
  h = clotHarness({ deps: () => ({ usageRollover: () => window }) });
  clot = h.build();
  await clot.init();
});

describe("the handoff record", () => {
  const begin = (o: Partial<Parameters<Store["audit"]["begin"]>[0]> = {}) =>
    h.store.audit.begin({ clot: "graphite", cause: "user", summary: true, outsider: false, successorId: "next-1", now: h.clock.now, ...o });

  it("is kept for the active session only, moves on only from the phase it is in, and keeps the first one begun", () => {
    const first = begin();
    expect(first).toMatchObject({ sessionId: active().id, clot: "graphite", cause: "user", summary: true, phase: "ready", parked: false, audit: null, deadline: null, recap: null, successorId: "next-1" });
    expect(begin({ cause: "context", successorId: "next-2" })).toMatchObject({ cause: "user", successorId: "next-1" });
    expect(h.store.audit.current("graphite")).toMatchObject({ sessionId: first.sessionId });

    expect(h.store.audit.advance(first.sessionId, "recap", { recap: "x" })).toBe(false);
    expect(h.store.audit.advance(first.sessionId, "ready", { phase: "recap" })).toBe(true);
    expect(h.store.audit.current("graphite")).toMatchObject({ phase: "recap" });
  });

  it("commits the successor, the close row, the usage marker and completion together, once", () => {
    h.store.enqueue({ id: "close-1", clot: "graphite", text: "/close", receivedAt: h.clock.now });
    const first = begin({ cause: "usage", closeRowId: "close-1", usageReset: 5000 });
    expect(h.store.inboxStatus("close-1")).toBe("closing");

    expect(h.store.audit.finish(first.sessionId, { seed: "RECAP" })).toBe(true);

    expect(active()).toMatchObject({ id: "next-1", seed: "RECAP", seedReason: "usage", started: false });
    expect(h.store.inboxStatus("close-1")).toBe("done");
    expect(h.store.getState("usage-rollover:graphite")).toBe("5000");
    expect(h.store.audit.current("graphite")).toBeUndefined();
    expect(h.store.audit.finish(first.sessionId, { seed: "AGAIN" })).toBe(false);
    expect(active().seed).toBe("RECAP");
  });

  it("does not rotate a session that is no longer the active one", () => {
    const first = begin();
    h.store.createSession({ id: "moved", clot: "graphite", seed: null });
    expect(h.store.audit.current("graphite")).toBeUndefined();
    expect(h.store.audit.finish(first.sessionId, { seed: "late" })).toBe(false);
    expect(active().id).toBe("moved");
  });
});

describe("causes and retries", () => {
  beforeEach(async () => {
    await clot.onMessage(h.msg("do the thing"));
  });

  it("an unconsumed usage rollover wins when it coincides with a full context", async () => {
    h.runner.script = [{ contextPercent: 80, act: () => void (window = h.clock.now + 3_600_000) }, { say: ["RECAP"] }];
    await clot.onMessage(h.msg("fill it up"));
    await h.settled(() => expect(active().seed).toBe("RECAP"));

    expect(active().seedReason).toBe("usage");
    expect(recaps()).toBe(1);
    expect(h.store.getState("usage-rollover:graphite")).toBe(String(window));
  });

  it("with the usage marker spent, a full context rolls over as a context one", async () => {
    window = h.clock.now + 3_600_000;
    h.store.setState("usage-rollover:graphite", String(window));
    h.runner.script = [{ contextPercent: 80 }, { say: ["RECAP"] }];
    await clot.onMessage(h.msg("fill it up"));
    await h.settled(() => expect(active().seed).toBe("RECAP"));
    expect(active().seedReason).toBe("context");
  });

  it("resumes the saved recap after a usage limit, without ordinary work in between, and replaces the session once", async () => {
    const reset = RESET();
    h.runner.script = [{ ok: false, say: [], limit: { resetsAt: reset } }];
    await clot.onMessage(h.msg("/close"));
    expect(h.store.audit.current("graphite")).toMatchObject({ phase: "recap", parked: false, cause: "user" });
    await clot.onMessage(h.msg("and then this"));
    expect(h.runner.calls).toHaveLength(2);

    h.runner.script = [{ say: ["RECAP"] }, {}];
    h.advance(reset * 1000 - h.clock.now);
    await h.settled(() => expect(h.runner.calls).toHaveLength(4));

    expect(h.kinds().slice(1)).toEqual(["recap", "recap", "turn"]);
    expect(h.runner.calls[3]!.prompt).toContain("and then this");
    expect(active()).toMatchObject({ id: "sess-2" });
    expect(intros()).toHaveLength(1);
  });

  it("a fresh session with an unused recap drops it for either no-summary spelling", async () => {
    for (const spelling of ["/close nosummary", "/close without summary"]) {
      h.runner.script = [{ say: ["RECAP"] }];
      await clot.onMessage(h.msg("/close"));
      await h.settled(() => expect(active().seed).toBe("RECAP"));
      await clot.onMessage(h.msg(spelling));
      expect(active().seed).toBeNull();
      await clot.onMessage(h.msg("work again"));
    }
    expect(notes().filter((n) => n === "Recap discarded. This session now starts from scratch.")).toHaveLength(2);
  });

  it("parks a failed recap, carries on with ordinary work, and retries on the next close", async () => {
    h.runner.script = [{ ok: false, say: [] }, { say: ["done"] }];
    await clot.onMessage(h.msg("/close"));
    expect(h.store.audit.current("graphite")).toMatchObject({ parked: true, phase: "recap" });
    expect(notes().at(-1)).toContain("this session stays open");

    await clot.onMessage(h.msg("carry on"));
    expect(h.runner.calls.at(-1)).toMatchObject({ resume: "sess-1" });
    expect(recaps()).toBe(1);

    h.runner.script = [{ say: ["RECAP"] }];
    await clot.onMessage(h.msg("/close"));
    await h.settled(() => expect(active().seed).toBe("RECAP"));
    expect(recaps()).toBe(2);
    expect(intros()).toHaveLength(1);
    expect(h.store.pendingRows("graphite")).toEqual([]);
  });

  it("retries a parked recap at the next full context, and a no-summary close drops the recap", async () => {
    h.runner.script = [{ contextPercent: 80 }, { ok: false, say: [] }, {}, { contextPercent: 80 }, { say: ["RECAP"] }];
    await clot.onMessage(h.msg("one"));
    await h.settled(() => expect(h.store.audit.current("graphite")?.parked).toBe(true));
    await clot.onMessage(h.msg("two"));
    expect(recaps()).toBe(1);
    await clot.onMessage(h.msg("three"));
    await h.settled(() => expect(active().seed).toBe("RECAP"));

    h.runner.script = [{}, { ok: false, say: [] }];
    await clot.onMessage(h.msg("four"));
    await clot.onMessage(h.msg("/close"));
    expect(h.store.audit.current("graphite")?.parked).toBe(true);
    const before = recaps();
    await clot.onMessage(h.msg("/close nosummary"));
    await h.settled(() => expect(h.store.audit.current("graphite")).toBeUndefined());
    expect(recaps()).toBe(before);
    expect(active().seed).toBeNull();
  });

  it("a failed usage recap is not tried again in its window", async () => {
    window = h.clock.now + 3_600_000;
    h.runner.script = [{ ok: false, say: [] }, {}, {}];
    await clot.onMessage(h.msg("carry on"));
    await clot.onMessage(h.msg("more"));
    expect(recaps()).toBe(1);
    expect(h.store.getState("usage-rollover:graphite")).toBe(String(window));
  });

  it("a move keeps its own recap and retires a parked handoff", async () => {
    h.runner.script = [{ ok: false, say: [] }, { say: ["MOVED"] }, { say: ["ok"] }];
    await clot.onMessage(h.msg("/close"));
    expect(await clot.beginMove()).toEqual({ ok: true });
    clot.endMove();
    expect(active()).toMatchObject({ seed: "MOVED", seedReason: "move" });
    expect(h.store.audit.current("graphite")).toBeUndefined();
  });

  it("refuses a rewind while the session is closing", async () => {
    h.store.conversation.add({ id: "u1", clot: "graphite", sessionId: "sess-1", kind: "user", text: "hello", createdAt: h.clock.now });
    h.runner.script = [{ hold: true, say: ["RECAP"] }];
    const closing = clot.onMessage(h.msg("/close"));
    await h.settled(() => expect(h.runner.release).toBeDefined());
    await expect(clot.rewind("u1")).rejects.toMatchObject({ status: 409 });
    h.runner.release!();
    await closing;
  });
});

describe("restarts", () => {
  beforeEach(async () => {
    await clot.onMessage(h.msg("do the thing"));
  });

  it("before dispatch: init takes the drain, returns, and drives the handoff without any waiting input", async () => {
    h.store.audit.begin({ clot: "graphite", cause: "context", summary: true, outsider: false, successorId: "next-1", now: h.clock.now });
    h.runner.script = [{ hold: true, say: ["RECAP"] }];
    const restarted = h.build();
    await restarted.init();
    expect(h.store.audit.current("graphite")).toBeDefined();

    await h.settled(() => expect(h.runner.release).toBeDefined());
    await restarted.onMessage(h.msg("queued"));
    expect(h.runner.calls).toHaveLength(2);
    h.runner.release!();
    await h.settled(() => expect(h.runner.calls).toHaveLength(3));
    expect(active().id).toBe("next-1");
    expect(h.runner.calls[2]!.prompt).toContain("queued");
  });

  it("after the recap was written but before the successor was committed: commits it, with no second recap", async () => {
    const begun = h.store.audit.begin({ clot: "graphite", cause: "user", summary: true, outsider: false, successorId: "next-1", now: h.clock.now });
    h.store.audit.advance(begun.sessionId, "ready", { phase: "recap", recap: "SAVED" });
    const restarted = h.build();
    await restarted.init();
    await h.settled(() => expect(active()).toMatchObject({ id: "next-1", seed: "SAVED" }));
    expect(recaps()).toBe(0);
    expect(intros()).toHaveLength(1);
  });

  it("after the successor was committed: nothing runs again", async () => {
    const begun = h.store.audit.begin({ clot: "graphite", cause: "user", summary: true, outsider: false, successorId: "next-1", now: h.clock.now });
    h.store.audit.finish(begun.sessionId, { seed: "SAVED" });
    const before = h.runner.calls.length;
    const restarted = h.build();
    await restarted.init();
    await restarted.onMessage(h.msg("hello"));
    expect(h.runner.calls).toHaveLength(before + 1);
    expect(recaps()).toBe(0);
    expect(active().id).toBe("next-1");
  });
});

describe("order", () => {
  it("a handoff in the middle of a multi-chunk digest runs between the chunks", async () => {
    let holds: "scarce" | null = "scarce";
    h = clotHarness({ deps: () => ({ gate: () => ({ holds }) }) });
    clot = h.build();
    await clot.init();
    for (let i = 1; i <= 12; i += 1) await clot.queueEvent(h.event(`e${i}`), `event ${i}`);
    holds = null;
    h.runner.script = [{ contextPercent: 80 }, { say: ["RECAP"] }, {}];
    clot.kick();
    await vi.waitFor(() => expect(h.runner.calls).toHaveLength(3));

    expect(h.kinds()).toEqual(["turn", "recap", "turn"]);
    expect(h.runner.calls[2]!.prompt).toContain("e11");
    expect(h.runner.calls[2]).toMatchObject({ newSessionId: active().id });
  });

  it("a pause that ran out while its notice was posted goes straight back to the recap", async () => {
    await clot.onMessage(h.msg("hello"));
    h.runner.script = [{ ok: false, say: [], limit: { resetsAt: Math.floor(h.clock.now / 1000) - 1 } }, { say: ["RECAP"] }];
    await clot.onMessage(h.msg("/close"));
    await h.settled(() => expect(active().seed).toBe("RECAP"));
    expect(h.kinds()).toEqual(["turn", "recap", "recap"]);
    expect(intros()).toHaveLength(1);
  });

  it("a held drain leaves the handoff as it is, and takes it up once let go", async () => {
    let held = false;
    h = clotHarness({ deps: () => ({ held: () => held }) });
    clot = h.build();
    await clot.init();
    await clot.onMessage(h.msg("hello"));
    held = true;
    await clot.onMessage(h.msg("/close"));
    expect(h.runner.calls).toHaveLength(1);
    held = false;
    h.runner.script = [{ say: ["RECAP"] }];
    clot.kick();
    await h.settled(() => expect(active().seed).toBe("RECAP"));
  });

  it("keep-warm stays away while a handoff is under way", async () => {
    await clot.onMessage(h.msg("hello"));
    h.store.audit.begin({ clot: "graphite", cause: "context", summary: true, outsider: false, successorId: "next-1", now: h.clock.now });
    const before = h.runner.calls.length;
    await clot.keepWarm();
    expect(h.runner.calls).toHaveLength(before);
  });
});
