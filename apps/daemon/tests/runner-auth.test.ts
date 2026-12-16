import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  /** What the next session yields. */
  script: [] as unknown[],
  spawnEnvs: [] as Record<string, string>[],
  /** The MCP servers the session reports: a run on a login waits until there is one. */
  servers: [] as unknown[],
  /** What the session throws after its messages, as the SDK does for an error result. */
  throws: undefined as string | undefined,
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => ({
    interrupt: async () => undefined,
    getContextUsage: async () => ({ percentage: 1 }),
    mcpServerStatus: async () => fake.servers,
    async *[Symbol.asyncIterator]() {
      yield { type: "system", subtype: "init" };
      for (const m of fake.script) yield m;
      if (fake.throws !== undefined) throw new Error(fake.throws);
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

vi.mock("../src/agent/tool-server.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/tool-server.js")>()),
  workerToolServer: () => ({}),
}));

import { isAuthError, SdkRunner, type TurnRequest } from "../src/agent/runner.js";

const lines = (name: string) =>
  readFileSync(new URL(`./fixtures/claude-login/${name}`, import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
const request = (over: Partial<TurnRequest> = {}) => ({ role: "main", prompt: "hi", newSessionId: "sess-1", onText: () => undefined, ...over }) as TurnRequest;
const oneOff = { prompt: "p", systemPrompt: "s", model: "m", effort: "low", schema: {}, timeoutMs: 5000 } as never;
/** A connector that reads: a one-off run sends its prompt only when there is one. */
const CONNECTOR = { name: "claude.ai Docs", status: "connected", scope: "claudeai", tools: [{ name: "search", annotations: { readOnly: true } }] };
const okResult = { type: "result", subtype: "success", is_error: false, session_id: "s", result: "fine" };

beforeEach(() => {
  fake.script = [];
  fake.spawnEnvs = [];
  fake.servers = [];
  fake.throws = undefined;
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
    const runner = new SdkRunner({ clot: "t", env: {}, onAuthError });
    // A run on a login waits for its connectors.
    fake.servers = [CONNECTOR];
    fake.script = lines("auth-error-not-logged-in.jsonl");
    const result = await runner.runOneOff(oneOff);
    expect(result.ok).toBe(false);
    expect(onAuthError).toHaveBeenCalledTimes(1);
  });

  it("does not fire for a session on the token: there is no login of its own to fall back from", async () => {
    const onAuthError = vi.fn();
    const runner = new SdkRunner({ clot: "t", env: { CLAUDE_CODE_OAUTH_TOKEN: "tok" }, onAuthError });
    fake.servers = [CONNECTOR];
    fake.script = lines("auth-error-expired.jsonl");
    await runner.startTurn(request()).done;
    await runner.runOneOff(oneOff);
    expect(onAuthError).not.toHaveBeenCalled();
  });
});

describe("a session that outlives a new sign-in", () => {
  it.each(["turn", "one-off"])("does not count its failure against the new login (%s)", async (kind) => {
    const onAuthError = vi.fn();
    const runner = new SdkRunner({ clot: "t", env: {}, onAuthError });
    fake.servers = [CONNECTOR];
    fake.script = lines("auth-error-expired.jsonl");
    const running = kind === "turn" ? runner.startTurn(request()).done : runner.runOneOff(oneOff);
    runner.setEnv({});
    await running;
    expect(onAuthError).not.toHaveBeenCalled();
    // A session started on the new login still counts.
    await runner.startTurn(request()).done;
    expect(onAuthError).toHaveBeenCalledTimes(1);
  });
});

describe("the CLI's auth error text", () => {
  const said = { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Looking." }] }, parent_tool_use_id: null };
  /** A turn of one session over a fixture, as the CLI sends it; returns what would be posted as the Clot's reply. */
  async function replies(env: Record<string, string>, file: string, role: "main" | "worker" = "main") {
    const posted: string[] = [];
    const runner: SdkRunner = new SdkRunner({ clot: "t", env, onAuthError: () => runner.setEnv({ CLAUDE_CODE_OAUTH_TOKEN: "tok" }) });
    const [assistant, result] = lines(file);
    fake.script = [said, { ...assistant, parent_tool_use_id: null }, result];
    const turn = await runner.startTurn(request({ role, onText: (text: string) => void posted.push(text), ...(role === "worker" ? { workerTools: {} as never, guard: { branch: null, base: "main", repo: null } as never } : {}) })).done;
    expect(turn.ok).toBe(false);
    return posted;
  }

  it.each(["auth-error-not-logged-in.jsonl", "auth-error-expired.jsonl"])("is not a reply of a session on the Claude sign-in (%s)", async (file) => {
    // The fallback switches the env as soon as the error is seen: what counts is what the session started with.
    expect(await replies({}, file)).toEqual(["Looking."]);
  });

  it("is not a worker's text either", async () => {
    expect(await replies({}, "auth-error-expired.jsonl", "worker")).toEqual(["Looking."]);
  });

  const DEAD_TOKEN = "The server's Claude token isn't working. Sign in under Settings › General, or replace the token in the server's `.env` file.";

  it.each(["auth-error-not-logged-in.jsonl", "auth-error-expired.jsonl"])("is replaced by what the user can do, in a session on the server's token (%s)", async (file) => {
    expect(await replies({ CLAUDE_CODE_OAUTH_TOKEN: "tok" }, file)).toEqual(["Looking.", DEAD_TOKEN]);
  });

  it("is replaced once when only the result reports the failure", async () => {
    const posted: string[] = [];
    const runner = new SdkRunner({ clot: "t", env: { CLAUDE_CODE_OAUTH_TOKEN: "tok" } });
    fake.script = [lines("auth-error-expired.jsonl")[1]];
    await runner.startTurn(request({ onText: (text: string) => void posted.push(text) })).done;
    expect(posted).toEqual([DEAD_TOKEN]);
  });

  it("is replaced the same way in a worker on the server's token", async () => {
    expect(await replies({ CLAUDE_CODE_OAUTH_TOKEN: "tok" }, "auth-error-expired.jsonl", "worker")).toEqual(["Looking.", DEAD_TOKEN]);
  });

  it("is not the error of a one-off run on the server's token either", async () => {
    const runner = new SdkRunner({ clot: "t", env: { CLAUDE_CODE_OAUTH_TOKEN: "tok" } });
    fake.servers = [CONNECTOR];
    fake.script = lines("auth-error-expired.jsonl");
    fake.throws = "Claude Code returned an error result: Failed to authenticate";
    const result = await runner.runOneOff(oneOff);
    expect(result).toMatchObject({ ok: false, error: "the server's Claude token isn't working" });
  });

  it("is not the error of a one-off run on the Claude sign-in, which can be posted after repeated failures", async () => {
    const runner = new SdkRunner({ clot: "t", env: {} });
    fake.servers = [CONNECTOR];
    fake.script = lines("auth-error-not-logged-in.jsonl");
    fake.throws = "Claude Code returned an error result: Not logged in · Please run /login";
    const result = await runner.runOneOff(oneOff);
    expect(result).toMatchObject({ ok: false, error: "the Claude sign-in stopped working" });
  });
});
