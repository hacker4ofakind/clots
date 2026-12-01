import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  /** A tool that is running and does not heed the interrupt: the session ends only when its process is killed. */
  ignoresInterrupt: false,
  interrupts: 0,
  killed: [] as string[],
  end: undefined as undefined | (() => void),
  /** Makes the session announce itself (its init message). Until then an interrupt finds no turn to end, as with the real session. */
  begin: undefined as undefined | (() => void),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => {
    let ended!: () => void;
    let begun = false;
    let started!: () => void;
    const over = new Promise<void>((resolve) => (ended = resolve));
    const init = new Promise<void>((resolve) => (started = resolve));
    fake.end = ended;
    fake.begin = () => {
      begun = true;
      started();
    };
    return {
      interrupt: async () => {
        fake.interrupts += 1;
        if (begun && !fake.ignoresInterrupt) ended();
      },
      async *[Symbol.asyncIterator]() {
        await init;
        yield { type: "system", subtype: "init" };
        await over;
      },
    };
  },
}));

vi.mock("../src/agent/container.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/container.js")>()),
  sessionExists: () => false,
  killSession: async (_container: string, id: string) => {
    fake.killed.push(id);
    fake.end?.();
  },
  makeSpawn: () => () => ({}),
}));

import { SdkRunner, type TurnRequest } from "../src/agent/runner.js";

const request = (over: Partial<TurnRequest> = {}) => ({ role: "main", prompt: "hi", newSessionId: "sess-1", onText: () => undefined, ...over }) as TurnRequest;

beforeEach(() => {
  vi.useFakeTimers();
  fake.ignoresInterrupt = false;
  fake.interrupts = 0;
  fake.killed = [];
});
afterEach(() => vi.useRealTimers());

describe("TurnHandle.stop", () => {
  it("interrupts the session and ends the turn without killing its process when the interrupt is heeded", async () => {
    const turn = new SdkRunner({ clot: "t", env: {}, stopKillMs: 1000 }).startTurn(request());
    fake.begin!();
    await vi.advanceTimersByTimeAsync(0);
    turn.stop();
    await turn.done;
    await vi.advanceTimersByTimeAsync(5000);
    expect(fake.interrupts).toBe(1);
    expect(fake.killed).toEqual([]);
  });

  it("kills the session's process when a running tool holds the interrupt back past the grace time", async () => {
    fake.ignoresInterrupt = true;
    let settled = false;
    const turn = new SdkRunner({ clot: "t", env: {}, stopKillMs: 1000 }).startTurn(request());
    void turn.done.then(() => (settled = true));
    fake.begin!();
    await vi.advanceTimersByTimeAsync(0);
    turn.stop();
    turn.stop();
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    expect(fake.killed).toEqual([]);

    await vi.advanceTimersByTimeAsync(2);
    await turn.done;
    expect(fake.killed).toEqual(["sess-1"]);
    expect(settled).toBe(true);
  });

  it("holds the interrupt of a stop asked for before the session has begun until it has, because an earlier one is lost", async () => {
    const turn = new SdkRunner({ clot: "t", env: {}, stopKillMs: 60_000 }).startTurn(request());
    let settled = false;
    void turn.done.then(() => (settled = true));
    turn.stop();
    await vi.advanceTimersByTimeAsync(1000);
    // Nothing was sent into the void, and the turn runs on.
    expect(fake.interrupts).toBe(0);
    expect(settled).toBe(false);

    fake.begin!();
    await turn.done;
    expect(fake.interrupts).toBe(1);
    expect(fake.killed).toEqual([]);
  });

  it("kills a resumed session by the id it resumed", async () => {
    fake.ignoresInterrupt = true;
    const turn = new SdkRunner({ clot: "t", env: {}, stopKillMs: 10 }).startTurn(request({ newSessionId: undefined, resume: "old-session" }));
    fake.begin!();
    await vi.advanceTimersByTimeAsync(0);
    turn.stop();
    await vi.advanceTimersByTimeAsync(20);
    await turn.done;
    expect(fake.killed).toEqual(["old-session"]);
  });
});
