import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  /** What each query was started with. */
  options: [] as any[],
  /** Everything a session was given, in order: its pushes and its prompts. */
  log: [] as string[],
  push: undefined as undefined | ((settings: unknown) => Promise<void>),
  closed: 0,
  servers: [] as unknown[],
  /** Lets a turn's result through. */
  finish: undefined as undefined | (() => void),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>()),
  query: ({ prompt, options }: { prompt: AsyncIterable<any>; options: unknown }) => {
    fake.options.push(options);
    const over = new Promise<void>((resolve) => (fake.finish = resolve));
    return {
      applyFlagSettings: async (settings: unknown) => {
        fake.log.push(`push ${JSON.stringify(settings)}`);
        await fake.push?.(settings);
      },
      close: () => void fake.closed++,
      interrupt: async () => undefined,
      getContextUsage: async () => ({ percentage: 1 }),
      mcpServerStatus: async () => fake.servers,
      async *[Symbol.asyncIterator]() {
        for await (const message of prompt) {
          fake.log.push(`prompt ${message.message.content}`);
          break;
        }
        if (fake.log.some((line) => line.startsWith("prompt"))) {
          await over;
          yield { type: "result", subtype: "success", is_error: false, session_id: "s", result: "ok" };
        }
      },
    };
  },
}));

vi.mock("../src/agent/container.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/container.js")>()),
  sessionExists: () => false,
  makeSpawn: () => () => ({}),
  deleteSession: async () => undefined,
}));

import { McpStatusCache, SdkRunner, turnOptions, type CallGate, type RunnerPermissions, type TurnRequest } from "../src/agent/runner.js";
import { LiveQueries } from "../src/permissions/live.js";
import { PermissionRules } from "../src/permissions/rules.js";

let list: unknown[];
let asked: { name: string; rule: string | undefined }[];
let yes: Set<string>;
let live: LiveQueries;
let permissions: RunnerPermissions;

const rules = new PermissionRules(() => list);
const key = (call: { name: string; args: Record<string, unknown> }) => `${call.name} ${JSON.stringify(call.args)}`;
const gate: CallGate = {
  take: (call) => yes.delete(key(call)),
  ask: async () => "Put to the user.",
  askRule: async (call, rule) => (asked.push({ name: call.name, rule: rule?.rule }), `Asked about ${rule?.rule ?? "a rule"}.`),
};
const base = { prompt: "go", effort: "low" as const, model: "m", onText: () => undefined, calls: gate };
const WORKTREE = "/workspace/worktrees/w1";
const worker = (): TurnRequest => ({ ...base, role: "worker", cwd: WORKTREE, systemPrompt: "W", guard: { branch: "b", base: "main", repo: "o/r" }, workerTools: {} as never, onStep: () => undefined, newSessionId: "w1" });
const main = (): TurnRequest => ({ ...base, role: "main", newSessionId: "m1" });
const connectors = new McpStatusCache(async () => [{ name: "claude.ai Slack", scope: "claudeai", status: "connected", tools: [{ name: "send", annotations: {} }] }] as never);

/** The hook and the permission callback of a turn, called as Claude Code calls them. */
function session(req: TurnRequest) {
  const options = turnOptions(req, { clot: "graphite", env: {}, testCommand: "npm test", permissions }, { status: connectors, granted: new Set() }) as any;
  let n = 0;
  return {
    options,
    hook: async (tool: string, input: unknown, callId = `t${++n}`, cwd = req.cwd ?? "/workspace/repo") => (await options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: callId, cwd }, callId, {})).hookSpecificOutput?.permissionDecisionReason as string | undefined,
    prompt: async (tool: string, input: unknown, extra: Record<string, unknown> = {}, callId = `t${++n}`) => options.canUseTool(tool, input, { toolUseID: callId, ...extra }) as Promise<{ behavior: string; message?: string }>,
  };
}

beforeEach(() => {
  list = [];
  asked = [];
  yes = new Set();
  live = new LiveQueries();
  permissions = { rules: () => rules.forClot("graphite"), native: () => rules.native("graphite"), live };
  fake.options = [];
  fake.log = [];
  fake.push = undefined;
  fake.closed = 0;
});

describe("the hook before a call", () => {
  it("refuses a native deny in the rule's own words, in a worker and a main session", async () => {
    list = [{ rule: "Bash(git status:*)", action: "deny" }];
    expect(await session(worker()).hook("Bash", { command: "git status" })).toBe("Refused by the permission rule Bash(git status:*).");
    expect(await session(main()).hook("Bash", { command: "git status" })).toBe("Refused by the permission rule Bash(git status:*).");
    expect(await session(worker()).hook("Bash", { command: "git log" })).toBeUndefined();
  });

  it("reads a change to the rules at the next call", async () => {
    const turn = session(worker());
    expect(await turn.hook("WebSearch", { query: "x" })).toBeUndefined();
    list = [{ rule: "WebSearch", action: "deny" }];
    expect(await turn.hook("WebSearch", { query: "x" })).toContain("Refused by the permission rule WebSearch.");
  });

  it("refuses a connector tool a rule denies before it is put to the user", async () => {
    list = [{ rule: "mcp__claude_ai_Slack__*", action: "deny" }];
    expect(await session(worker()).hook("mcp__claude_ai_Slack__send", {})).toBe("Refused by the permission rule mcp__claude_ai_Slack__*.");
    expect(asked).toEqual([]);
  });

  it("asks about a daemon form's call, lets the allowed repeat through once, and asks again after", async () => {
    list = [{ rule: "mcp__claude_ai_Slack__send", action: "ask" }];
    const turn = session(worker());
    expect(await turn.hook("mcp__claude_ai_Slack__send", { text: "hi" })).toBe("Asked about mcp__claude_ai_Slack__send.");
    yes.add(key({ name: "mcp__claude_ai_Slack__send", args: { text: "hi" } }));
    // The one yes covers both the rule and the connector's own check of the same call.
    expect(await turn.hook("mcp__claude_ai_Slack__send", { text: "hi" }, "again")).toBeUndefined();
    expect(await turn.hook("mcp__claude_ai_Slack__send", { text: "hi" })).toBe("Asked about mcp__claude_ai_Slack__send.");
    expect(asked).toHaveLength(2);
  });

  it("matches a daemon tool by its short name, in both kinds of session", async () => {
    list = [{ rule: "Clots(email_send)", action: "deny" }];
    expect(await session(main()).hook("mcp__clots__email_send", {})).toContain("Refused by the permission rule");
    expect(await session(worker()).hook("mcp__clots_worker__email_send", {})).toContain("Refused by the permission rule");
  });

  it("asks about a delete outside the worker's worktree, and not one inside it", async () => {
    list = [{ rule: "Delete(**)", action: "ask" }];
    const turn = session(worker());
    expect(await turn.hook("Bash", { command: "rm -rf ~/exports/x" })).toBe("Asked about Delete(**).");
    expect(await turn.hook("Bash", { command: "rm -rf node_modules" })).toBeUndefined();
    expect(await turn.hook("Bash", { command: "rm a" }, "t9", "/home/clot")).toBe("Asked about Delete(**).");
  });

  it("opens one card for a line that both a delete and a native ask cover", async () => {
    list = [{ rule: "Delete(**)", action: "ask" }, { rule: "Bash(npm publish:*)", action: "ask" }];
    const turn = session(worker());
    const input = { command: "rm ~/a && npm publish" };
    expect(await turn.hook("Bash", input)).toBe("Asked about Delete(**).");
    yes.add(key({ name: "Bash", args: input }));
    expect(await turn.hook("Bash", input, "c1")).toBeUndefined();
    expect(await turn.prompt("Bash", input, {}, "c1")).toMatchObject({ behavior: "allow" });
    expect(asked).toHaveLength(1);
  });

  it("puts Monitor's commands to the user itself", async () => {
    list = [{ rule: "Bash(npm publish:*)", action: "ask" }];
    expect(await session(worker()).hook("Monitor", { command: "npm publish" })).toBe("Asked about Bash(npm publish:*).");
  });

  it("keeps the floors first: nothing the lock or the guard refuses is put to the user", async () => {
    list = [{ rule: "Bash", action: "ask" }, { rule: "Delete(**)", action: "ask" }];
    expect(await session(main()).hook("Bash", { command: "rm ~/a" })).toContain("While locked");
    expect(await session(worker()).hook("Bash", { command: "gh pr merge 3 && rm ~/a" })).toContain("gh pr merge");
    expect(asked).toEqual([]);
  });
});

describe("the permission callback", () => {
  it("in a worker asks about the call, naming the rule, and allows it once after a yes", async () => {
    list = [{ rule: "Bash(npm *publish*)", action: "ask" }];
    const turn = session(worker());
    const input = { command: "npm publish" };
    expect(await turn.prompt("Bash", input)).toEqual({ behavior: "deny", message: "Asked about Bash(npm *publish*)." });
    yes.add(key({ name: "Bash", args: input }));
    expect(await turn.prompt("Bash", input)).toMatchObject({ behavior: "allow", updatedInput: input });
    expect(await turn.prompt("Bash", input)).toMatchObject({ behavior: "deny" });
  });

  it("in a worker asks even when the daemon cannot name the rule", async () => {
    list = [{ rule: "Skill(deploy)", action: "ask" }];
    expect(await session(worker()).prompt("Skill", { skill: "deploy" })).toMatchObject({ behavior: "deny", message: "Asked about a rule." });
  });

  it("in a main session keeps the lock's answer for an ordinary prompt", async () => {
    const turn = session(main());
    expect(await turn.prompt("Bash", { command: "ls" })).toMatchObject({ behavior: "allow" });
    expect(await turn.prompt("Bash", { command: "touch a" })).toMatchObject({ behavior: "deny", message: expect.stringContaining("While locked") });
    expect(asked).toEqual([]);
  });

  it("in a main session asks about a read-only command a rule forced, told by the reason or by the daemon's reading", async () => {
    list = [{ rule: "Bash(git log:*)", action: "ask" }];
    const turn = session(main());
    expect(await turn.prompt("Bash", { command: "git log" }, { decisionReasonType: "rule" })).toMatchObject({ behavior: "deny" });
    expect(await turn.prompt("Bash", { command: "npm test && git log" }, { decisionReasonType: "subcommandResults" })).toMatchObject({ behavior: "deny" });
    // The test command is the lock's own exception: a rule over it still asks.
    list = [{ rule: "Bash(npm test)", action: "ask" }];
    expect(await session(main()).prompt("Bash", { command: "npm test" }, { decisionReasonType: "rule" })).toMatchObject({ behavior: "deny", message: "Asked about Bash(npm test)." });
  });

  it("in a main session never lets a yes unlock a write", async () => {
    yes.add(key({ name: "Bash", args: { command: "touch a" } }));
    expect(await session(main()).prompt("Bash", { command: "touch a" }, { decisionReasonType: "rule" })).toMatchObject({ behavior: "deny", message: expect.stringContaining("While locked") });
  });
});

describe("Claude Code's rules in a running session", () => {
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
  const runner = () => new SdkRunner({ clot: "graphite", env: { CLAUDE_CODE_OAUTH_TOKEN: "t" }, permissions });

  afterEach(() => fake.finish?.());

  it("are pushed before the first message, never put in the query's settings", async () => {
    list = [{ rule: "Bash(npm publish:*)", action: "deny" }, { rule: "WebSearch", action: "ask" }, { rule: "Composio(*)", action: "deny" }, { rule: "Delete(**)", action: "ask" }];
    const turn = runner().startTurn(worker());
    await settled();
    expect(fake.log).toEqual(['push {"permissions":{"ask":["WebSearch"],"deny":["Bash(npm publish:*)"]}}', "prompt go"]);
    expect(fake.options[0].settings.permissions).toBeUndefined();
    fake.finish!();
    expect(await turn.done).toMatchObject({ ok: true });
  });

  it("are replaced whole when they change, until the turn has ended", async () => {
    list = [{ rule: "WebSearch", action: "deny" }];
    const turn = runner().startTurn(main());
    await settled();
    list = [];
    await live.push("all", () => rules.native("graphite"));
    expect(fake.log.at(-1)).toBe('push {"permissions":{"ask":[],"deny":[]}}');
    await live.push(["other"], () => rules.native("other"));
    expect(fake.log).toHaveLength(3);
    fake.finish!();
    await turn.done;
    await settled();
    await live.push("all", () => rules.native("graphite"));
    expect(fake.log).toHaveLength(3);
  });

  it("end a session that will not take them, with nothing sent", async () => {
    list = [{ rule: "WebSearch", action: "deny" }];
    fake.push = async () => {
      throw new Error("gone");
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const turn = runner().startTurn(worker());
    expect(await turn.done).toMatchObject({ ok: false, responded: false });
    expect(fake.log.filter((line) => line.startsWith("prompt"))).toEqual([]);
    expect(fake.closed).toBe(1);
    log.mockRestore();
  });

  it("a failing later push is logged and does not throw", async () => {
    list = [{ rule: "WebSearch", action: "deny" }];
    runner().startTurn(worker());
    await settled();
    fake.push = async () => {
      throw new Error("gone");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await live.push("all", () => rules.native("graphite"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("did not take the new permission rules"));
    warn.mockRestore();
  });

  it("are the denies only in a one-off session, which also refuses what they refuse", async () => {
    list = [{ rule: "Read(~/x)", action: "deny" }, { rule: "WebSearch", action: "ask" }, { rule: "mcp__claude_ai_Docs__*", action: "deny" }];
    // A one-off session sends its prompt only when there is a connector to read.
    fake.servers = [{ name: "claude.ai Docs", status: "connected", scope: "claudeai", tools: [{ name: "search", annotations: { readOnly: true } }] }];
    const done = runner().runOneOff({ prompt: "check", systemPrompt: "s", model: "m", effort: "low", schema: { type: "object" }, timeoutMs: 60_000 });
    await vi.waitFor(() => expect(fake.log).toEqual(['push {"permissions":{"ask":[],"deny":["Read(~/x)"]}}', "prompt check"]));
    const hook = fake.options[0].hooks.PreToolUse[0].hooks[0];
    // A connector tool that reads, which the one-off session could otherwise call.
    const answer = await hook({ hook_event_name: "PreToolUse", tool_name: "mcp__claude_ai_Docs__search", tool_input: {}, tool_use_id: "a", cwd: "/workspace/repo" }, "a", {});
    expect(answer.hookSpecificOutput.permissionDecisionReason).toBe("Refused by the permission rule mcp__claude_ai_Docs__*.");
    fake.finish!();
    await done;
  });
});
