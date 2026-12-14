import { beforeEach, describe, expect, it, vi } from "vitest";
import { Clot } from "../src/clot.js";
import { Store } from "../src/store.js";
import { FakeConversation } from "./helpers/conversation.js";
import type { AgentRunner, TurnHandle, TurnRequest, TurnResult } from "../src/agent/runner.js";
import { asRead } from "./helpers/as-read.js";
import type { Router } from "../src/router.js";
import type { UserMessage } from "../src/clot.js";

interface Step {
  /** The turn waits here until it is stopped or released. */
  hold?: boolean;
  say?: string[];
  /** Text streamed under one key, with no final text: what a turn that is cut off leaves. */
  partial?: string[];
}

/** A runner whose turns can be held open and stopped, like the real one: stopping ends a turn without success. */
class StoppableRunner implements AgentRunner {
  calls: TurnRequest[] = [];
  stops = 0;
  script: Step[] = [];
  release?: () => void;
  stop?: () => void;

  startTurn(req: TurnRequest): TurnHandle {
    this.calls.push(asRead(req));
    const step = this.script.shift() ?? {};
    let end!: (ok: boolean) => void;
    const ended = new Promise<boolean>((resolve) => (end = resolve));
    const done = (async (): Promise<TurnResult> => {
      for (const part of step.partial ?? []) req.onTextDelta?.("k1", part);
      for (const line of step.say ?? []) req.onText(line);
      let ok = true;
      if (step.hold) {
        this.release = () => end(true);
        ok = await ended;
      }
      return { sessionId: req.resume ?? req.newSessionId ?? "", contextPercent: 10, ok, responded: true };
    })();
    return {
      push: () => true,
      stop: () => {
        this.stops += 1;
        end(false);
      },
      done,
    };
  }
}

const router: Router = { decide: async () => ({ effort: "medium" }) } as unknown as Router;

let store: Store;
let conv: FakeConversation;
let runner: StoppableRunner;
let clot: Clot;
let seq: number;
let ids: number;

const msg = (text: string): UserMessage => ({ id: `m${(seq += 1)}`, text, at: new Date("2026-10-10T12:00:00Z") });
const started = () => vi.waitFor(() => expect(runner.release).toBeDefined());

beforeEach(async () => {
  store = new Store(":memory:");
  conv = new FakeConversation();
  runner = new StoppableRunner();
  seq = 0;
  ids = 0;
  clot = new Clot({ name: "graphite", store, conv, router, runner, timeZone: "UTC", rolloverPercent: 65, now: () => new Date("2026-10-10T12:00:00Z"), newId: () => `sess-${++ids}`, schedule: () => undefined });
  await clot.init();
});

describe("Clot.stopTurn", () => {
  it("ends a chat turn with the note Stopped., not a failure, and leaves the Clot idle with the session flagged interrupted", async () => {
    runner.script = [{ hold: true, say: ["Working on it."] }];
    const turn = clot.onMessage(msg("write an essay"));
    await started();
    expect(conv.stateOf("graphite").state).toBe("working");

    await clot.stopTurn();
    await turn;

    expect(runner.stops).toBe(1);
    expect(conv.posts.filter((p) => p.kind === "note").map((p) => p.text)).toEqual(["Stopped."]);
    expect(conv.postsFor("graphite")).not.toContain("Something went wrong with that. Send your message again to retry.");
    expect(conv.stateOf("graphite").state).toBe("idle");
    expect(store.activeSession("graphite")).toMatchObject({ interrupted: true });
    expect(store.pendingRows("graphite")).toEqual([]);
    // What the Clot had already said stays.
    expect(conv.postsFor("graphite")).toContain("Working on it.");
  });

  it("is not retried, and the next prompt carries the interrupted note", async () => {
    runner.script = [{ hold: true }, {}];
    const turn = clot.onMessage(msg("one"));
    await started();
    await clot.stopTurn();
    await turn;
    expect(runner.calls).toHaveLength(1);

    await clot.onMessage(msg("two"));
    expect(runner.calls[1]!.prompt).toContain("cut off");
    expect(store.activeSession("graphite")).toMatchObject({ interrupted: false });
  });

  it("goes on with what was waiting: a message queued behind runs after the stop", async () => {
    runner.script = [{ hold: true }, { say: ["second reply"] }];
    const first = clot.onMessage(msg("one"));
    await started();
    // A command stays pending while a turn is live, so it is queued behind it.
    await clot.onMessage(msg("/close"));
    const queued = store.pendingRows("graphite");
    expect(queued.map((r) => r.text)).toContain("/close");

    await clot.stopTurn();
    await first;
    await vi.waitFor(() => expect(store.pendingRows("graphite")).toEqual([]));
    expect(conv.texts()).toContain("Stopped.");
  });

  it("does nothing when no turn is live, and a second stop is a no-op", async () => {
    await clot.stopTurn();
    expect(runner.stops).toBe(0);
    expect(conv.posts).toEqual([]);
    expect(conv.states).toEqual([]);

    runner.script = [{ hold: true }];
    const turn = clot.onMessage(msg("one"));
    await started();
    await clot.stopTurn();
    await clot.stopTurn();
    await turn;
    expect(conv.posts.filter((p) => p.text === "Stopped.")).toHaveLength(1);
  });

  it("a stop asked for while the turn is being prepared ends it without starting the session", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    ids = 0;
    clot = new Clot({ name: "graphite", store, conv, router, runner, timeZone: "UTC", rolloverPercent: 65, now: () => new Date("2026-10-10T12:00:00Z"), newId: () => `sess-${++ids}`, schedule: () => undefined, beforeTurn: () => gate });
    await clot.init();
    runner.script = [{ hold: true, say: ["Working on it."] }];
    const turn = clot.onMessage(msg("write an essay"));
    await vi.waitFor(() => expect(conv.stateOf("graphite").state).toBe("working"));
    // The Clot shows "working" but the session has not started: the stop is remembered.
    await clot.stopTurn();
    expect(runner.calls).toHaveLength(0);
    open();
    await turn;

    // The session is never started (an interrupt sent as a session starts is lost), so nothing reached it and nothing is cut off.
    expect(runner.calls).toHaveLength(0);
    expect(conv.texts()).toContain("Stopped.");
    expect(conv.stateOf("graphite").state).toBe("idle");
    expect(store.pendingRows("graphite")).toEqual([]);
    expect(store.activeSession("graphite")).toMatchObject({ interrupted: false });
  });

  it("a stop asked for while the router decides does not wait for the router", async () => {
    // The routing call takes long (seconds with the real one) and never answers here: the stop must not wait for it.
    const slow: Router = { decide: () => new Promise(() => undefined) } as unknown as Router;
    clot = new Clot({ name: "graphite", store, conv, router: slow, runner, timeZone: "UTC", rolloverPercent: 65, now: () => new Date("2026-10-10T12:00:00Z"), newId: () => `sess-${++ids}`, schedule: () => undefined });
    await clot.init();
    const turn = clot.onMessage(msg("write an essay"));
    await vi.waitFor(() => expect(conv.stateOf("graphite").state).toBe("working"));
    await clot.stopTurn();
    await turn;

    expect(runner.calls).toHaveLength(0);
    expect(conv.texts()).toContain("Stopped.");
    expect(conv.stateOf("graphite").state).toBe("idle");
    expect(store.pendingRows("graphite")).toEqual([]);
  });

  it("keeps an earlier interrupted mark when the stopped turn never started", async () => {
    runner.script = [{ hold: true }];
    const first = clot.onMessage(msg("one"));
    await started();
    await clot.stopTurn();
    await first;
    expect(store.activeSession("graphite")).toMatchObject({ interrupted: true });

    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    clot = new Clot({ name: "graphite", store, conv, router, runner, timeZone: "UTC", rolloverPercent: 65, now: () => new Date("2026-10-10T12:00:00Z"), newId: () => `sess-${++ids}`, schedule: () => undefined, beforeTurn: () => gate });
    await clot.init();
    const second = clot.onMessage(msg("two"));
    await vi.waitFor(() => expect(conv.stateOf("graphite").state).toBe("working"));
    await clot.stopTurn();
    open();
    await second;
    // The "cut off" note was never delivered, so the next turn still has to carry it.
    expect(store.activeSession("graphite")).toMatchObject({ interrupted: true });
  });

  it("ends an event's turn the same way", async () => {
    const e = {
      id: "e1", source: "github", kind: "issue_opened", account: "github", place: "octo/widgets", actor: "someone", title: "Issue #7", body: "x", url: "https://github.com/octo/widgets/issues/7", ref: "7", subject: "issue:7", automated: false, outsider: false, receivedAt: 0,
    } as never;
    store.insertEvent(e);
    runner.script = [{ hold: true }];
    const turn = clot.queueEvent(e, "New issue.");
    await started();
    await clot.stopTurn();
    await turn;
    await vi.waitFor(() => expect(conv.texts()).toContain("Stopped."));
    expect(store.pendingRows("graphite")).toEqual([]);
    expect(runner.calls).toHaveLength(1);
  });

  it("leaves a keep-warm ping alone", async () => {
    store.markSessionStarted(store.activeSession("graphite")!.id);
    runner.script = [{ hold: true }];
    const ping = clot.keepWarm();
    await started();
    await clot.stopTurn();
    expect(runner.stops).toBe(0);
    runner.release!();
    await ping;
    expect(conv.texts()).not.toContain("Stopped.");
  });

  it("keeps the text that was being streamed when the turn was stopped, as far as it got", async () => {
    runner.script = [{ hold: true, partial: ["Tide ", "pools are"] }];
    const turn = clot.onMessage(msg("write an essay"));
    await started();
    await clot.stopTurn();
    await turn;
    const kept = conv.posts.find((p) => p.kind === "clot");
    expect(kept?.text).toBe("Tide pools are");
    expect(kept?.id).toBe(conv.deltas[0]!.id);
    expect(conv.texts().at(-1)).toBe("Stopped.");
  });
});
