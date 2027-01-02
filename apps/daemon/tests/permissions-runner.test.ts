import { beforeEach, describe, expect, it } from "vitest";
import type { CallGate, TurnRequest } from "../src/agent/runner.js";
import { EngineJudge, judgeCall, type LiveTurn } from "../src/engine/judge.js";
import { PermissionRules, type ResolvedRules } from "../src/permissions/rules.js";

let list: unknown[];
let asked: { name: string; rule: string | undefined }[];
let yes: Set<string>;

const rules = new PermissionRules(() => list);
const permissions = { rules: (): ResolvedRules => rules.forClot("graphite") };
const key = (call: { name: string; args: Record<string, unknown> }) => `${call.name} ${JSON.stringify(call.args)}`;
const gate: CallGate = {
  take: (call) => yes.delete(key(call)),
  askRule: async (call, rule) => (asked.push({ name: call.name, rule: rule?.rule }), `Asked about ${rule?.rule ?? "a rule"}.`),
};
const base = { prompt: "go", effort: "low" as const, model: "m", onText: () => undefined, calls: gate };
const WORKTREE = "/workspace/worktrees/w1";
const worker = (): TurnRequest => ({ ...base, role: "worker", cwd: WORKTREE, systemPrompt: "W", guard: { branch: "b", base: "main", repo: "o/r" }, workerTools: {} as never, onStep: () => undefined, newSessionId: "w1" });
const main = (): TurnRequest => ({ ...base, role: "main", newSessionId: "m1" });

/** The calls of a turn, judged by its lock: the refusal, or undefined for one that runs. */
function session(request: TurnRequest) {
  const turn: LiveTurn = { clot: "graphite", kind: request.role, cwd: request.cwd ?? "/workspace/repo", request, options: { clot: "graphite", env: {}, testCommand: "npm test", permissions }, granted: new Set() };
  let n = 0;
  return async (name: string, input: Record<string, unknown>, cwd?: string): Promise<string | undefined> => {
    const verdict = await judgeCall(turn, `t${++n}`, [{ name, input, ...(cwd ? { cwd } : {}) }]);
    return verdict.ok ? undefined : verdict.reason;
  };
}

beforeEach(() => {
  list = [];
  asked = [];
  yes = new Set();
});

describe("the permission rules in a turn", () => {
  it("refuses a deny in the rule's own words, in a worker and a main session", async () => {
    list = [{ rule: "Bash(git status:*)", action: "deny" }];
    expect(await session(worker())("Bash", { command: "git status" })).toBe("Refused by the permission rule Bash(git status:*).");
    expect(await session(main())("Bash", { command: "git status" })).toBe("Refused by the permission rule Bash(git status:*).");
    expect(await session(worker())("Bash", { command: "git log" })).toBeUndefined();
  });

  it("reads a change to the rules at the next call", async () => {
    const call = session(worker());
    expect(await call("WebSearch", { query: "x" })).toBeUndefined();
    list = [{ rule: "WebSearch", action: "deny" }];
    expect(await call("WebSearch", { query: "x" })).toContain("Refused by the permission rule WebSearch.");
  });

  it("refuses a claude.ai connector's tool whatever a rule about it says, and puts nothing to the user", async () => {
    for (const action of ["ask", "deny"]) {
      list = [{ rule: "mcp__claude_ai_Slack__*", action }];
      for (const req of [worker(), main()]) expect(await session(req)("mcp__claude_ai_Slack__post", {})).toContain("claude.ai connectors are not supported");
    }
    expect(asked).toEqual([]);
  });

  it("asks about a daemon form's call, lets the allowed repeat through once, and asks again after", async () => {
    list = [{ rule: "Clots(email_send)", action: "ask" }];
    const call = session(worker());
    const name = "mcp__clots_worker__email_send";
    expect(await call(name, { text: "hi" })).toBe("Asked about Clots(email_send).");
    yes.add(key({ name, args: { text: "hi" } }));
    expect(await call(name, { text: "hi" })).toBeUndefined();
    expect(await call(name, { text: "hi" })).toBe("Asked about Clots(email_send).");
    expect(asked).toHaveLength(2);
  });

  it("matches a daemon tool by its short name, in both kinds of session", async () => {
    list = [{ rule: "Clots(email_send)", action: "deny" }];
    expect(await session(main())("mcp__clots__email_send", {})).toContain("Refused by the permission rule");
    expect(await session(worker())("mcp__clots_worker__email_send", {})).toContain("Refused by the permission rule");
  });

  it("asks about a delete outside the worker's worktree, and not one inside it", async () => {
    list = [{ rule: "Delete(**)", action: "ask" }];
    const call = session(worker());
    expect(await call("Bash", { command: "rm -rf ~/exports/x" })).toBe("Asked about Delete(**).");
    expect(await call("Bash", { command: "rm -rf node_modules" })).toBeUndefined();
    expect(await call("Bash", { command: "rm a" }, "/home/clot")).toBe("Asked about Delete(**).");
  });

  it("opens one card for a line that both a delete and a command rule cover", async () => {
    list = [{ rule: "Delete(**)", action: "ask" }, { rule: "Bash(npm publish:*)", action: "ask" }];
    const call = session(worker());
    const input = { command: "rm ~/a && npm publish" };
    expect(await call("Bash", input)).toBe("Asked about Bash(npm publish:*).");
    yes.add(key({ name: "Bash", args: input }));
    expect(await call("Bash", input)).toBeUndefined();
    expect(asked).toHaveLength(1);
  });

  it("puts Monitor's commands to the user as Bash's", async () => {
    list = [{ rule: "Bash(npm publish:*)", action: "ask" }];
    expect(await session(worker())("Monitor", { command: "npm publish" })).toBe("Asked about Bash(npm publish:*).");
  });

  it("keeps the floors first: nothing the lock or the guard refuses is put to the user", async () => {
    list = [{ rule: "Bash", action: "ask" }, { rule: "Delete(**)", action: "ask" }];
    expect(await session(main())("Bash", { command: "rm ~/a" })).toContain("While locked");
    expect(await session(worker())("Bash", { command: "gh pr merge 3 && rm ~/a" })).toContain("gh pr merge");
    expect(asked).toEqual([]);
  });

  it("in a worker asks about a command a pattern covers, naming the rule, and allows it once after a yes", async () => {
    list = [{ rule: "Bash(npm *publish*)", action: "ask" }];
    const call = session(worker());
    const input = { command: "npm publish" };
    expect(await call("Bash", input)).toBe("Asked about Bash(npm *publish*).");
    yes.add(key({ name: "Bash", args: input }));
    expect(await call("Bash", input)).toBeUndefined();
    expect(await call("Bash", input)).toBe("Asked about Bash(npm *publish*).");
  });

  it("in a main session runs an ordinary read without asking, and keeps the lock's refusal", async () => {
    const call = session(main());
    expect(await call("Bash", { command: "ls" })).toBeUndefined();
    expect(await call("Bash", { command: "touch a" })).toContain("While locked");
    expect(asked).toEqual([]);
  });

  it("in a main session asks about a read-only command a rule covers, the test command too", async () => {
    list = [{ rule: "Bash(git log:*)", action: "ask" }];
    const call = session(main());
    expect(await call("Bash", { command: "git log" })).toBe("Asked about Bash(git log:*).");
    expect(await call("Bash", { command: "npm test && git log" })).toBeDefined();
    // The test command is the lock's own exception: a rule over it still asks.
    list = [{ rule: "Bash(npm test)", action: "ask" }];
    expect(await session(main())("Bash", { command: "npm test" })).toBe("Asked about Bash(npm test).");
  });

  it("in a main session never lets a yes unlock a write", async () => {
    list = [{ rule: "Bash(touch:*)", action: "ask" }];
    yes.add(key({ name: "Bash", args: { command: "touch a" } }));
    expect(await session(main())("Bash", { command: "touch a" })).toContain("While locked");
    expect(yes.size).toBe(1);
  });
});

describe("a bracketed rule on a tool that names no file or command", () => {
  const skill = (name: string): [string, Record<string, unknown>] => ["Skill", { skill: name }];
  const agent = (name: string): [string, Record<string, unknown>] => ["Agent", { subagent_type: name, description: "d", prompt: "p" }];
  /** The rule, the calls it covers, and those it leaves. */
  const cases: [string, [string, Record<string, unknown>][], [string, Record<string, unknown>][]][] = [
    ["Skill(deploy)", [skill("deploy"), skill("tools:deploy")], [skill("deploy-all"), skill("simplify"), agent("deploy")]],
    ["Skill(deploy *)", [skill("deploy")], [skill("deploy-all"), skill("simplify")]],
    ["Skill(deploy:*)", [skill("deploy")], [skill("simplify")]],
    ["Skill(clots:simplify)", [skill("clots:simplify")], [skill("simplify"), skill("other:simplify"), skill("clots:browser")]],
    ["Skill(simplify)", [skill("simplify"), skill("clots:simplify")], [skill("simplify-more"), skill("clots:browser")]],
    ["Agent(x)", [agent("x")], [agent("y"), agent("xx"), skill("x")]],
    ["Task(x)", [agent("x")], [agent("y"), skill("x")]],
    // One the daemon cannot read covers every use of the tool.
    ["WebSearch(x)", [["WebSearch", { query: "anything" }]], [["WebFetch", { url: "https://x.test" }]]],
    ["WebFetch(x)", [["WebFetch", { url: "https://example.com/a" }]], [["WebSearch", { query: "x" }]]],
  ];

  it.each(cases)("%s denies what it covers and no more, in a main session and a worker", async (rule, covered, left) => {
    list = [{ rule, action: "deny" }];
    for (const request of [main(), worker()]) {
      const call = session(request);
      for (const [name, input] of covered) expect(await call(name, input), `${request.role} ${JSON.stringify(input)}`).toBe(`Refused by the permission rule ${rule}.`);
      for (const [name, input] of left) expect(await call(name, input), `${request.role} ${JSON.stringify(input)}`).toBeUndefined();
    }
    expect(asked).toEqual([]);
  });

  it.each(cases)("%s asks about what it covers, once for each yes, and no more", async (rule, covered, left) => {
    list = [{ rule, action: "ask" }];
    for (const request of [main(), worker()]) {
      const call = session(request);
      for (const [name, input] of covered) {
        expect(await call(name, input), `${request.role} ${JSON.stringify(input)}`).toBe(`Asked about ${rule}.`);
        yes.add(key({ name, args: input }));
        expect(await call(name, input)).toBeUndefined();
        expect(await call(name, input)).toBe(`Asked about ${rule}.`);
      }
      for (const [name, input] of left) expect(await call(name, input), `${request.role} ${JSON.stringify(input)}`).toBeUndefined();
    }
  });
});

describe("a rule about a skill or an agent, by the engine's own names", () => {
  /** The calls as the engine makes them, so that their translation is part of what is judged. */
  function engine(request: TurnRequest) {
    const turn: LiveTurn = { clot: "graphite", kind: request.role, cwd: request.cwd ?? "/workspace/repo", request, options: { clot: "graphite", env: {}, permissions }, granted: new Set() };
    const judge = new EngineJudge({ turnOf: async () => turn });
    let n = 0;
    return async (tool: string, name: string): Promise<string | undefined> => {
      const input = tool === "skill" ? { id: name } : { agent: name, description: "d", prompt: "p" };
      const answer = await judge.judge({ sessionId: "s", callId: `c${++n}`, tool, input });
      return answer.run ? undefined : answer.reason;
    };
  }
  /** The rule, the tool, the names it covers and those it leaves. */
  const cases: [string, "subagent" | "skill", string[], string[]][] = [
    ["Agent(Explore)", "subagent", ["explore"], ["general", "plan", "tools.rev"]],
    ["Agent(general-purpose)", "subagent", ["general"], ["explore", "plan", "tools.rev"]],
    ["Agent(Plan)", "subagent", ["plan"], ["explore", "general", "tools.rev"]],
    ["Agent(tools:rev)", "subagent", ["tools.rev"], ["other.rev", "tools.review", "general"]],
    ["Agent(rev)", "subagent", ["tools.rev"], ["tools.review", "general"]],
    ["Agent(tools:*)", "subagent", ["tools.rev"], ["other.rev", "general"]],
    ["Agent(general)", "subagent", ["general"], ["explore"]],
    ["Agent(rev)", "subagent", ["my.tools.rev"], ["my.tools.review"]],
    ["Agent(my.tools:rev)", "subagent", ["my.tools.rev"], ["tools.rev"]],
    ["Skill(tools:*)", "skill", ["tools:deploy"], ["other:x"]],
  ];

  it.each(cases)("%s denies what it covers and no more, in a main session and a worker", async (rule, tool, covered, left) => {
    list = [{ rule, action: "deny" }];
    for (const request of [main(), worker()]) {
      const call = engine(request);
      for (const name of covered) expect(await call(tool, name), `${request.role} ${name}`).toBe(`Refused by the permission rule ${rule}.`);
      for (const name of left) expect(await call(tool, name), `${request.role} ${name}`).toBeUndefined();
    }
    expect(asked).toEqual([]);
  });

  it.each(cases)("%s asks about what it covers, and no more, in a main session and a worker", async (rule, tool, covered, left) => {
    list = [{ rule, action: "ask" }];
    for (const request of [main(), worker()]) {
      const call = engine(request);
      for (const name of covered) expect(await call(tool, name), `${request.role} ${name}`).toBe(`Asked about ${rule}.`);
      for (const name of left) expect(await call(tool, name), `${request.role} ${name}`).toBeUndefined();
    }
    expect(asked).toHaveLength(2 * covered.length);
  });
});
