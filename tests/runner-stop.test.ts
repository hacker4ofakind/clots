import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  /** A tool that is running and does not heed the interrupt: the session ends only when its process is killed. */
  ignoresInterrupt: false,
  interrupts: 0,
  killed: [] as string[],
  end: undefined as undefined | (() => void),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => {
    let ended!: () => void;
    const over = new Promise<void>((resolve) => (ended = resolve));
    fake.end = ended;
    return {
      interrupt: async () => {
        fake.interrupts += 1;
        if (!fake.ignoresInterrupt) ended();
      },
      async *[Symbol.asyncIterator]() {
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

  it("kills a resumed session by the id it resumed", async () => {
    fake.ignoresInterrupt = true;
    const turn = new SdkRunner({ clot: "t", env: {}, stopKillMs: 10 }).startTurn(request({ newSessionId: undefined, resume: "old-session" }));
    turn.stop();
    await vi.advanceTimersByTimeAsync(20);
    await turn.done;
    expect(fake.killed).toEqual(["old-session"]);
  });
});
