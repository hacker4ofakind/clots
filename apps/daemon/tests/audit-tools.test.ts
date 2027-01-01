import type { McpServerStatus, Options } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { McpStatusCache, turnOptions, type Confinement } from "../src/agent/runner.js";
import { parseRule, type ParsedRule } from "@clots/ui-api-schemas";
import { AUDIT_CAP, CHAIN, chainOf, estimateTokens, planBudget, TurnGuard } from "../src/audit/budget.js";
import { Inventory } from "../src/audit/inventory.js";
import { confinedTools, inspect, permitted, type ConfinedContext, type ConfinedDeps, type Snapshot } from "../src/audit/tools.js";
import type { ResolvedRules } from "../src/permissions/rules.js";
import { Store } from "../src/store.js";
import { harness } from "./helpers/improvements.js";

const start = (input: number) => ({ type: "message_start", message: { usage: { input_tokens: 1, cache_creation_input_tokens: 9, cache_read_input_tokens: input - 10 } } });
const block = (type: string) => ({ type: "content_block_start", content_block: { type } });
const delta = (stop: string, output = 100) => ({ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: output } });

/** A guard over a session of 100,000 tokens in a 200,000 window, after its first request has gone. */
function running(o: { tokens?: number; window?: number; input?: number } = {}) {
  const tokens = o.tokens ?? 100_000;
  const plan = planBudget({ tokens, window: o.window ?? 200_000, summary: true })!;
  const guard = new TurnGuard(plan);
  guard.observe(start(o.input ?? tokens + 2000));
  guard.observe(block("tool_use"));
  return { plan, guard };
}

describe("the audit's budget", () => {
  it("keeps 10% for a recap and 2% spare, caps what an audit adds, and needs 12,288 tokens to run", () => {
    expect(planBudget({ tokens: 100_000, window: 200_000, summary: true })).toMatchObject({ limit: 100_000 + AUDIT_CAP, usable: AUDIT_CAP });
    expect(planBudget({ tokens: 163_000, window: 200_000, summary: true })).toMatchObject({ limit: 176_000, usable: 13_000 });
    expect(planBudget({ tokens: 183_000, window: 200_000, summary: false })).toMatchObject({ usable: 13_000 });
    expect(planBudget({ tokens: 164_000, window: 200_000, summary: true })).toBeUndefined();
  });

  it("cannot be set from a measurement that is missing, which is not the same as none", () => {
    expect(planBudget({ tokens: null, window: 200_000, summary: true })).toBeUndefined();
    expect(planBudget({ tokens: 100, window: null, summary: true })).toBeUndefined();
    expect(planBudget({ tokens: 0, window: 200_000, summary: true })).toBeDefined();
  });

  it("dispatches only when the first request fits with everything it may set off", () => {
    const guard = new TurnGuard(planBudget({ tokens: 163_000, window: 200_000, summary: true })!);
    expect(guard.admits(6000)).toBe(true);
    expect(guard.admits(8000)).toBe(false);
  });

  it("lets a next request go only when what it would hold fits", () => {
    const { guard } = running();
    guard.observe(delta("tool_use"));
    expect(guard.afterBatch()).toBe(true);
    const full = running({ input: 100_000 + 24_000 });
    full.guard.observe(delta("tool_use", 500));
    expect(full.guard.afterBatch()).toBe(false);
    expect(full.guard.exhausted).toBe(true);
  });

  it("expects of a request it is told of late what came before it, the prompt and what was given back", async () => {
    const plan = planBudget({ tokens: 100_000, window: 200_000, summary: true })!;
    const guard = new TurnGuard(plan, 0);
    guard.admits(2000);
    expect(guard.expect()).toBe(102_000);
    const begin = () => guard.observe({ type: "message_start", message: { usage: { input_tokens: guard.expect() } } });
    for (let request = 1; request <= 4; request += 1) {
      begin();
      guard.observe(block("tool_use"));
      guard.observe(delta("tool_use", plan.maxOutput));
      await guard.fit("x".repeat(1000));
      guard.measured(101_000 + request * 500, 100);
      expect(guard.afterBatch(), `request ${request}`).toBe(true);
      expect(guard.expect()).toBe(101_000 + request * 500 + 100 + 500 + 200);
    }
  });

  it("counts what a turn adds from its first request, however much smaller that is than the session was", () => {
    const guard = new TurnGuard(planBudget({ tokens: 100_000, window: 200_000, summary: true })!);
    expect(guard.admits(2000)).toBe(true);
    guard.observe(start(40_000));
    guard.observe(block("tool_use"));
    guard.observe(delta("tool_use"));
    expect(guard.afterBatch()).toBe(true);
    guard.observe(start(38_000 + 24_000));
    guard.observe(block("tool_use"));
    guard.observe(delta("tool_use", 500));
    expect(guard.afterBatch()).toBe(false);
  });

  it("stops at the last request it may make, counting the CLI's own, and when a request's size is not reported", () => {
    const { guard } = running();
    for (let i = 0; i < 7; i += 1) {
      guard.observe(delta("tool_use", 1));
      expect(guard.afterBatch(), `request ${i + 1}`).toBe(true);
      guard.observe(start(102_000));
      guard.observe(block("tool_use"));
    }
    guard.observe(delta("tool_use", 1));
    expect(guard.afterBatch()).toBe(false);

    const blind = new TurnGuard(planBudget({ tokens: 100_000, window: 200_000, summary: true })!);
    expect(blind.observe({ type: "message_start", message: { usage: {} } })).toBe("stop");
    expect(blind.afterBatch()).toBe(false);
  });

  it("ends a turn at a reply nothing should follow: cut off, empty or only thinking", () => {
    for (const [type, stop, expected] of [["thinking", "max_tokens", "stop"], ["text", "max_tokens", "stop"], ["text", "refusal", "stop"], ["thinking", "end_turn", "stop"], ["text", "end_turn", undefined]] as const) {
      const plan = planBudget({ tokens: 100_000, window: 200_000, summary: true })!;
      const guard = new TurnGuard(plan);
      guard.observe(start(101_000));
      guard.observe(block(type));
      expect(guard.observe(delta(stop)), `${type} ${stop}`).toBe(expected);
    }
    // A call cut at the limit still returns through the check after its batch.
    const { guard } = running();
    expect(guard.observe(delta("max_tokens"))).toBeUndefined();
  });

  it("bounds what concurrent tool calls return, together", async () => {
    const { plan, guard } = running({ tokens: 163_000, input: 163_000 + 1500 });
    guard.observe(delta("tool_use", 100));
    const big = "x".repeat(plan.usable);
    const [one, two] = await Promise.all([guard.fit(big), guard.fit(big)]);
    expect(Buffer.byteLength(one!) + Buffer.byteLength(two!)).toBeLessThan(2 * (plan.limit - 164_600 - 2 * plan.maxOutput));
    expect(one).toContain("[cut short");
    expect(two).toContain("no room left");
    expect(guard.afterBatch()).toBe(true);
  });

  it("has room for a proposal in a reply, with what Claude thinks first, after reading for several rounds", async () => {
    // 512 tokens, which a reply once had, went on thinking alone.
    const plan = planBudget({ tokens: 57_000, window: 432_000, summary: true })!;
    expect(plan.maxOutput).toBe(2048);
    const guard = new TurnGuard(plan);
    // The prompt and the tools of a real review.
    expect(guard.admits(5000)).toBe(true);
    let input = 62_000;
    for (let round = 1; round <= 4; round += 1) {
      guard.observe(start(input));
      guard.observe(block("tool_use"));
      guard.observe(delta("tool_use", 700));
      expect(await guard.fit("a memory\n".repeat(330)), `round ${round}`).not.toContain("cut short");
      expect(guard.afterBatch(), `round ${round}`).toBe(true);
      input += 700 + 1000;
    }
  });

  it("keeps room for requests of Claude Code's own wherever Claude runs, and for none of another model's", () => {
    expect([chainOf("claude"), chainOf("chatgpt")]).toEqual([CHAIN, 0]);
  });

  it("estimates text it has not been told the size of generously", () => {
    expect(estimateTokens("a".repeat(300))).toBe(100);
    expect(estimateTokens("é".repeat(10))).toBe(20);
  });
});

const M = "/var/lib/clots/memory";

describe("inspection", () => {
  const snapshot: Snapshot = new Map([
    [`${M}/MEMORY.md`, "- [gh](gh.md)\n"],
    [`${M}/gh.md`, "Use gh.\nNot the web.\n"],
    [`${M}/secret.md`, "SENTINEL\n"],
    ["/guidance/user-rules.md", "Be brief.\n"],
  ]);
  const run = (command: string, deny: string[] = []) => inspect(command, snapshot, (path) => !deny.includes(path));

  it("lists, reads, searches and counts what is in the snapshot", () => {
    expect(run("ls").split("\n")).toEqual(["MEMORY.md", "gh.md", "secret.md"]);
    expect(run(`ls ${M}`)).toBe(run("ls -1"));
    expect(run("ls /guidance")).toBe("user-rules.md");
    expect(run("cat gh.md")).toBe("Use gh.\nNot the web.\n");
    expect(run(`cat ${M}/gh.md /guidance/user-rules.md`)).toBe("Use gh.\nNot the web.\nBe brief.\n");
    expect(run("grep -F web")).toBe(`${M}/gh.md:Not the web.`);
    expect(run("grep -Fin WEB gh.md")).toBe(`${M}/gh.md:2:Not the web.`);
    expect(run('grep -F "[gh]" MEMORY.md')).toBe(`${M}/MEMORY.md:- [gh](gh.md)`);
    expect(run("wc -l gh.md")).toBe(`2 ${M}/gh.md`);
  });

  it("refuses every other shape of command, and writes nothing", () => {
    for (const command of [
      "cat gh.md > /tmp/x", "cat gh.md | sh", "cat gh.md; rm gh.md", "cat $(ls)", "cat `ls`", "echo x", "rm gh.md", "sed -i s/a/b/ gh.md",
      "find . -exec sh", "grep --file=x gh.md", "cat -A gh.md", "ls -R /", "wc -c gh.md", "python3 -c 1", "curl http://x", "", "cat\ngh.md",
    ]) {
      expect(run(command), JSON.stringify(command)).toMatch(/^Refused/);
    }
  });

  it("answers an absent file, a forbidden one and a way out of the folder in the same words", () => {
    const answer = (path: string) => `cat: ${path}: No such file.`;
    expect(run("cat none.md")).toBe(answer("none.md"));
    expect(run("cat secret.md", [`${M}/secret.md`])).toBe(answer("secret.md"));
    for (const path of ["../secret.md", `${M}/../x.md`, "/etc/passwd", "/proc/self/environ", `${M}/sub/gh.md`, "/guidance/../etc/passwd"]) expect(run(`cat ${path}`)).toBe(answer(path));
    expect(run("grep -F SENTINEL", [`${M}/secret.md`])).toBe("(no matches)");
    expect(run("ls", [`${M}/secret.md`])).not.toContain("secret");
    expect(run("wc -l", [`${M}/secret.md`])).not.toContain("secret");
  });
});

describe("the confined memory tools", () => {
  const setup = () => {
    const store = new Store(":memory:");
    const h = harness(store);
    store.upsertClot("home");
    const evidence = [h.owner("home", "Use gh for GitHub."), h.owner("home", "Again, use the gh CLI, not the web.")];
    const rules: ResolvedRules = { deny: [], ask: [] };
    const inventory = new Inventory({ store, folders: h.folders, locks: h.locks, now: () => h.clock.now, readable: (_clot, file) => permitted(rules, `${M}/${file}`) });
    const deps: ConfinedDeps = { store, improvements: h.service, inventory, rules: () => rules };
    const state = { active: true };
    const tools = (o: Partial<ConfinedContext> = {}) => confinedTools(deps, { clot: "home", mode: "audit", outsider: false, snapshot: new Map(), claims: [], active: () => state.active, ...o });
    const args = { topic: "github-cli", action: "save" as const, title: "Use gh for GitHub", text: "Use gh.", reason: "You corrected me twice.", evidence, evidence_summary: "Two corrections.", recommend: "this_clot" as const, why_scope: "This project." };
    const deny = (rule: string) => rules.deny.push({ rule, action: "deny", parsed: parseRule(rule) as ParsedRule });
    return { store, h, rules, deny, deps, state, tools, args, evidence };
  };

  it("puts one justified proposal to the user", async () => {
    const t = setup();
    expect(await t.tools().memoryPropose!(t.args)).toContain("Put to the user as proposal #1");
    await new Promise((r) => setImmediate(r));
    expect(t.h.cards("home")).toHaveLength(1);
  });

  it("refuses an outsider's turn, a quoted or forged evidence id and anything once the attempt is over", async () => {
    const t = setup();
    expect(await t.tools({ outsider: true }).memoryPropose!(t.args)).toMatch(/^Refused/);
    expect(await t.tools().memoryPropose!({ ...t.args, evidence: ["u-forged"] })).toContain("the user's own messages");
    t.state.active = false;
    expect(await t.tools().memoryPropose!(t.args)).toBe("Refused: this review has ended.");
    expect(await t.tools().inspect({ command: "ls" })).toBe("Refused: this review has ended.");
    expect(t.store.improvements.recent("home", 5)).toEqual([]);
  });

  it("refuses a submission whose attempt ended while it was being prepared", async () => {
    const t = setup();
    const read = t.h.folders.read.bind(t.h.folders);
    t.h.folders.read = async (clot) => {
      const state = await read(clot);
      t.state.active = false;
      return state;
    };
    expect(await t.tools().memoryPropose!(t.args)).toBe("Refused: this review has ended.");
    expect(t.store.improvements.recent("home", 5)).toEqual([]);
  });

  it("refuses a change to text that moved since it was read", async () => {
    const t = setup();
    t.h.folders.put("home", "github-cli.md", "new text");
    const snapshot: Snapshot = new Map([[`${M}/github-cli.md`, "old text"]]);
    expect(await t.tools({ snapshot }).memoryPropose!(t.args)).toContain("changed since");
  });

  it("keeps a forbidden memory out of every answer, card and record", async () => {
    for (const forbidden of ["github-cli.md", "global-clot-github-cli.md"]) {
      const t = setup();
      t.h.folders.put("home", "github-cli.md", "PRIVATE SENTINEL");
      t.store.applyMemoryChange("global-clot-github-cli.md", "SHARED SENTINEL", "widgets");
      t.deny(`Read(${M}/${forbidden})`);
      const answers = [
        await t.tools().memoryPropose!(t.args),
        await t.tools().memoryPropose!({ ...t.args, action: "remove", file: forbidden }),
        await t.tools().memoryHistory!(),
      ];
      expect(answers.join("\n")).not.toContain("SENTINEL");
      expect(answers[1]).toBe(await t.tools().memoryPropose!({ ...t.args, action: "remove", file: "absent.md" }));
      expect(t.h.cards("home")).toEqual([]);
      expect(t.store.improvements.recent("home", 5)).toEqual([]);
    }
  });

  it("leaves a proposal about a file forbidden since out of history", async () => {
    const t = setup();
    await t.tools().memoryPropose!(t.args);
    expect(await t.tools().memoryHistory!()).toContain("- #1 ");
    t.deny(`Bash(cat ${M}/github-cli.md)`);
    expect(await t.tools().memoryHistory!()).not.toContain("- #1 ");
  });

  it("marks reviewed only what this attempt claimed", async () => {
    const t = setup();
    t.h.folders.put("home", "a.md", "a");
    const session = t.store.activeSession("home")!;
    const handoff = t.store.audit.begin({ clot: "home", cause: "context", summary: true, outsider: false, successorId: "next", now: t.h.clock.now });
    const claims = await t.deps.inventory.claim(handoff, 6);
    const tools = t.tools({ claims });
    expect(await tools.memoryReviewed!({ item: "forged", revision: claims[0]!.revision })).toMatch(/^Refused/);
    expect(await tools.memoryReviewed!({ item: claims[0]!.claimId, revision: "other" })).toMatch(/^Refused/);
    expect(await tools.memoryReviewed!({ item: claims[0]!.claimId, revision: claims[0]!.revision })).toBe("Noted.");
    expect(session.id).toBe(handoff.sessionId);
  });

  it("refuses a discussion's revision of wording the owner did not write about", async () => {
    const t = setup();
    await t.tools().memoryPropose!(t.args);
    const message = t.h.owner("home", "Make it shorter.");
    const tools = t.tools({ mode: "discussion", discussion: { proposal: 1, revision: 0, messageId: message } });
    expect(await tools.memoryRevise!({ ...t.args, proposal: 1, text: "gh." })).toContain("not the card the user wrote about");
    expect(t.store.improvements.latest(1)!.revision).toBe(1);
  });

  it("allows a discussion only its own proposal: a revision and an explanation, never a new one or a standing instruction", async () => {
    const t = setup();
    await t.tools().memoryPropose!(t.args);
    const message = t.h.owner("home", "Make it shorter.");
    const tools = t.tools({ mode: "discussion", discussion: { proposal: 1, revision: 1, messageId: message } });
    expect(tools.memoryPropose).toBeUndefined();
    expect(tools.memoryReviewed).toBeUndefined();
    expect(await tools.memoryFeedback!({ proposal: 1, message, feedback: "stop" })).toMatch(/^Refused/);
    expect(await tools.memoryFeedback!({ proposal: 1, message: t.evidence[0]!, feedback: "explain" })).toMatch(/^Refused/);
    expect(await tools.memoryRevise!({ ...t.args, proposal: 2 })).toMatch(/^Refused/);
    expect(await tools.memoryFeedback!({ proposal: 1, message, feedback: "explain" })).toBe("Noted with the proposal.");
    expect(await tools.memoryRevise!({ ...t.args, proposal: 1, text: "gh." })).toContain("was replaced");
    expect(t.store.getState(`discussion-revised:${message}`)).toBe("1");
    expect(t.store.improvements.suppressions("home")).toEqual([]);
  });
});

describe("a confined turn's options", () => {
  const tools = { inspect: async () => "", memoryHistory: async () => "", memoryRevise: async () => "", memoryPropose: async () => "", memoryReviewed: async () => "" };
  const rules: ResolvedRules = { deny: [{ rule: "Clots(memory_propose)", action: "deny", parsed: parseRule("Clots(memory_propose)") as ParsedRule }], ask: [] };
  const statuses = [{ name: "clots_audit", status: "connected", source: "sdk" }] as McpServerStatus[];
  const options = (confined: Confinement, seen: McpServerStatus[] = statuses) =>
    turnOptions(
      { role: "main", resume: "s", prompt: "p", effort: "medium", model: "m", onText: () => undefined, confined },
      { clot: "home", env: { CLAUDE_CODE_OAUTH_TOKEN: "t", GH_TOKEN: "g" }, pluginDirs: () => ["/opt/clots/plugins/x"], permissions: { rules: () => rules, native: () => ({ ask: [], deny: [] }), live: { register: () => () => undefined, push: async () => undefined } as never } },
      { status: new McpStatusCache(async () => seen), granted: new Set() },
    );
  const guard = () => new TurnGuard(planBudget({ tokens: 1000, window: 200_000, summary: true })!);
  const allow = async (o: Options, tool: string, input: Record<string, unknown> = {}) => (await o.canUseTool!(tool, input, { toolUseID: "c1" } as never))!.behavior;
  const hook = async (o: Options, tool: string) => JSON.stringify(await o.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: {} } as never, "c1", {} as never));

  it("gives no built-in tool, other server, setting, plugin or memory of its own", () => {
    const o = options({ tools, guard: guard() });
    expect(o).toMatchObject({ tools: [], strictMcpConfig: true, settingSources: [], plugins: [], permissionMode: "default", maxTurns: 12, includePartialMessages: true, settings: { autoMemoryEnabled: false } });
    expect(Object.keys(o.mcpServers!)).toEqual(["clots_audit"]);
    expect(Object.keys(options({}).mcpServers!)).toEqual([]);
  });

  it("fails closed before a call and at the permission callback, for unknown tools, other servers, collisions and the user's rules", async () => {
    const o = options({ tools, guard: guard() });
    for (const tool of ["Read", "Bash", "Task", "Skill", "mcp__clots__memory_propose", "mcp__clots_audit__start_session", "mcp__claude_ai_Gmail__send"]) {
      expect(await allow(o, tool), tool).toBe("deny");
      expect(await hook(o, tool)).toContain("deny");
    }
    expect(await allow(o, "mcp__clots_audit__memory_inspect")).toBe("allow");
    expect(await allow(o, "mcp__clots_audit__memory_propose")).toBe("deny");
    const collided = options({ tools }, [...statuses, { name: "clots_audit", status: "connected" } as McpServerStatus]);
    expect(await allow(collided, "mcp__clots_audit__memory_inspect")).toBe("deny");
    expect(await allow(options({}), "mcp__clots_audit__memory_inspect")).toBe("deny");
  });

  it("stops the next request when the batch check says so", async () => {
    const g = guard();
    const o = options({ tools, guard: g });
    g.observe({ type: "message_start", message: { usage: { input_tokens: 999_999 } } });
    expect(await o.hooks!.PostToolBatch![0]!.hooks[0]!({ hook_event_name: "PostToolBatch", tool_calls: [] } as never, undefined, {} as never)).toMatchObject({ continue: false });
  });
});
