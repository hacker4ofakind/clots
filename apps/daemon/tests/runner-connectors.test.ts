import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  /** The MCP servers the session reports, by how long the session has been running. */
  servers: (_ms: number): unknown[] => [],
  /** How long each turn's first message was held back. */
  waits: [] as number[],
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const started = Date.now();
    return {
      getContextUsage: async () => ({ percentage: 1 }),
      mcpServerStatus: async () => fake.servers(Date.now() - started),
      async *[Symbol.asyncIterator]() {
        for await (const _message of prompt) {
          fake.waits.push(Date.now() - started);
          break;
        }
        yield { type: "result", subtype: "success", is_error: false, session_id: "s", result: "ok" };
      },
    };
  },
}));

vi.mock("../src/agent/container.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/container.js")>()),
  sessionExists: () => false,
  makeSpawn: () => () => ({}),
}));

import { SdkRunner, type TurnRequest } from "../src/agent/runner.js";

const connector = (name: string, status: string) => ({ name, status, scope: "claudeai" });
const turn = async (runner: SdkRunner) => {
  const handle = runner.startTurn({ role: "main", prompt: "hi", newSessionId: "sess-1", onText: () => undefined } as unknown as TurnRequest);
  await vi.advanceTimersByTimeAsync(20_000);
  await handle.done;
  return fake.waits.at(-1);
};

beforeEach(() => {
  vi.useFakeTimers();
  fake.waits = [];
});
afterEach(() => void vi.useRealTimers());

describe("a turn's wait for a connector stuck connecting", () => {
  it("is the full 10 seconds once, then 3, and normal again after the connector works", async () => {
    const runner = new SdkRunner({ clot: "home", env: {} });
    fake.servers = (ms) => [connector("claude.ai Docs", "pending"), connector("claude.ai Gmail", ms < 2000 ? "pending" : "connected")];
    expect(await turn(runner)).toBe(10_000);
    expect(await turn(runner)).toBe(3000);
    expect(await turn(runner)).toBe(3000);
    fake.servers = (ms) => [connector("claude.ai Docs", ms < 2000 ? "pending" : "connected")];
    expect(await turn(runner)).toBe(2000);
    // It is no longer taken for stuck, so a slow start is waited out again.
    fake.servers = (ms) => [connector("claude.ai Docs", ms < 6000 ? "pending" : "connected")];
    expect(await turn(runner)).toBe(6000);
  });
});
