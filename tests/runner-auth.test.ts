import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  /** What the next session yields. */
  script: [] as unknown[],
  spawnEnvs: [] as Record<string, string>[],
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => ({
    interrupt: async () => undefined,
    getContextUsage: async () => ({ percentage: 1 }),
    mcpServerStatus: async () => [],
    async *[Symbol.asyncIterator]() {
      yield { type: "system", subtype: "init" };
      for (const m of fake.script) yield m;
    },
  }),
}));

vi.mock("../src/agent/container.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/container.js")>()),
  sessionExists: () => false,
  deleteSession: async () => undefined,
  killSession: async () => undefined,
  makeSpawn: (o: { env: Record<string, string> }) => {
    fake.spawnEnvs.push(o.env);
    return () => ({});
  },
}));

import { isAuthError, SdkRunner, type TurnRequest } from "../src/agent/runner.js";

const lines = (name: string) =>
  readFileSync(new URL(`./fixtures/claude-login/${name}`, import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
const request = (over: Partial<TurnRequest> = {}) => ({ role: "main", prompt: "hi", newSessionId: "sess-1", onText: () => undefined, ...over }) as TurnRequest;
const okResult = { type: "result", subtype: "success", is_error: false, session_id: "s", result: "fine" };

beforeEach(() => {
  fake.script = [];
  fake.spawnEnvs = [];
});

describe("isAuthError", () => {
  it.each(["auth-error-not-logged-in.jsonl", "auth-error-expired.jsonl"])("sees the messages of %s", (file) => {
    const [assistant, result] = lines(file);
    expect(isAuthError(assistant as never)).toBe(true);
    expect(isAuthError(result as never)).toBe(true);
  });
  it("does not take other errors, or a good turn, for a dead login", () => {
    expect(isAuthError({ type: "assistant", error: "rate_limit", message: { content: [] } } as never)).toBe(false);
    expect(isAuthError({ type: "result", subtype: "success", is_error: true, result: "Overloaded" } as never)).toBe(false);
    expect(isAuthError({ type: "result", subtype: "success", is_error: false, result: "Not logged in is what the docs call it" } as never)).toBe(false);
    expect(isAuthError(okResult as never)).toBe(false);
    expect(isAuthError({ type: "assistant", message: { content: [{ type: "text", text: "Not logged in" }] } } as never)).toBe(false);
  });
});

describe("SdkRunner.setEnv", () => {
  it("applies to the sessions started after it, not to one already started", async () => {
    const runner = new SdkRunner({ clot: "t", env: { CLAUDE_CODE_OAUTH_TOKEN: "tok", GH_TOKEN: "g" } });
    fake.script = [okResult];
    await runner.startTurn(request()).done;
    runner.setEnv({ GH_TOKEN: "g" });
    await runner.startTurn(request()).done;
    expect(fake.spawnEnvs).toEqual([{ CLAUDE_CODE_OAUTH_TOKEN: "tok", GH_TOKEN: "g" }, { GH_TOKEN: "g" }]);
  });

  it("also reaches one-off runs and usage reads", async () => {
    const runner = new SdkRunner({ clot: "t", env: { CLAUDE_CODE_OAUTH_TOKEN: "tok", GH_TOKEN: "g" } });
    runner.setEnv({ GH_TOKEN: "g" });
    await runner.readUsage();
    expect(fake.spawnEnvs.at(-1)).toEqual({ GH_TOKEN: "g" });
  });
});

describe("SdkRunner onAuthError", () => {
  it("fires once when a main turn ends in an authentication error", async () => {
    const onAuthError = vi.fn();
    const runner = new SdkRunner({ clot: "t", env: {}, onAuthError });
    fake.script = lines("auth-error-expired.jsonl");
    const result = await runner.startTurn(request()).done;
    expect(result.ok).toBe(false);
    expect(onAuthError).toHaveBeenCalledTimes(1);
  });

  it("does not fire for a good turn or another failure", async () => {
    const onAuthError = vi.fn();
    const runner = new SdkRunner({ clot: "t", env: {}, onAuthError });
    fake.script = [okResult];
    await runner.startTurn(request()).done;
    fake.script = [{ type: "result", subtype: "error_during_execution", is_error: true, session_id: "s" }];
    await runner.startTurn(request()).done;
    expect(onAuthError).not.toHaveBeenCalled();
  });

  it("fires when a one-off run fails the same way", async () => {
    const onAuthError = vi.fn();
    // With the token in the env no connectors are expected, so the run does not wait for them.
    const runner = new SdkRunner({ clot: "t", env: { CLAUDE_CODE_OAUTH_TOKEN: "tok" }, onAuthError });
    fake.script = lines("auth-error-not-logged-in.jsonl");
    const result = await runner.runOneOff({ kind: "reground", prompt: "p", systemPrompt: "s", model: "m", effort: "low", schema: {}, timeoutMs: 5000 } as never);
    expect(result.ok).toBe(false);
    expect(onAuthError).toHaveBeenCalledTimes(1);
  });
});
