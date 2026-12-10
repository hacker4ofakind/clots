import { describe, expect, it, vi } from "vitest";
import { turnOptions, type CallGate, type TurnRequest } from "../src/agent/runner.js";
import { BrowserChecks } from "../src/browser/checks.js";
import { ComposioActions } from "../src/composio/actions.js";
import { Composio } from "../src/composio/component.js";
import { Supervisor } from "../src/listeners.js";
import { McpCalls } from "../src/mcp/calls.js";
import { LiveQueries } from "../src/permissions/live.js";
import { PermissionRules } from "../src/permissions/rules.js";
import { Store } from "../src/store.js";
import { FakeComposioApi, tool } from "./fake-composio.js";

/**
 * One order for every kind of call: the fixed floors, then deny, then ask, and only then the ratings and reviewers. Each row is one path a
 * call takes; "free" means it got past the rules to whatever the path does with no rule.
 */
type Outcome = "refused by a floor" | "denied" | "asked" | "free";

const reviewer = vi.fn(async () => ({ verdict: "run" as const, rating: "low" as const, reason: "fine" }));

/** A worker's or a main session's hook and permission callback, as Claude Code calls them. */
async function inSession(role: "main" | "worker", rules: PermissionRules, name: string, input: Record<string, unknown>): Promise<Outcome> {
  let asked = false;
  const gate: CallGate = { take: () => false, ask: async () => "CONNECTOR", askRule: async () => ((asked = true), "ASKED") };
  const base = { prompt: "p", effort: "low" as const, model: "m", onText: () => undefined, calls: gate };
  const req: TurnRequest = role === "main" ? { ...base, role } : { ...base, role, cwd: "/workspace/worktrees/w", systemPrompt: "W", guard: { branch: "b", base: "main", repo: "o/r" }, workerTools: {} as never, onStep: () => undefined };
  const permissions = { rules: () => rules.forClot("graphite"), native: () => rules.native("graphite"), live: new LiveQueries() };
  const options = turnOptions(req, { clot: "graphite", env: {}, permissions }, { status: { get: async () => [{ name: "claude.ai Slack", scope: "claudeai", status: "connected", tools: [{ name: "read", annotations: { readOnly: true } }] }, { name: "clots", scope: "dynamic" }, { name: "clots_worker", scope: "dynamic" }] } as never, granted: new Set() }) as any;
  const hook = await options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: "t", cwd: req.cwd ?? "/workspace/repo" }, "t", {});
  const refused: string | undefined = hook.hookSpecificOutput?.permissionDecisionReason;
  if (refused !== undefined) return refused === "ASKED" ? "asked" : refused.startsWith("Refused by the permission rule") ? "denied" : "refused by a floor";
  // What Claude Code does next with one of its own ask rules.
  if (rules.native("graphite").ask.length > 0) await options.canUseTool(name, input, { toolUseID: "t", decisionReasonType: "rule" });
  return asked ? "asked" : "free";
}

async function composio(rules: PermissionRules, slug: string): Promise<Outcome> {
  const api = new FakeComposioApi();
  const store = new Store(":memory:");
  api.tools.set(slug, tool(slug, ["updateHint"]));
  api.answers.set(slug, { ok: true, data: {} });
  const connected = new Composio({ api, store, accounts: [{ toolkit: "linear", account: "a", clot: "graphite", shared: false, audience: "team", apiKey: "k", apiKeyName: "K", triggers: [], selfIsUser: false }], publicUrl: "https://x.example", tell: async () => {}, tellFirst: async () => {}, now: () => 0, schedule: () => () => {}, supervisor: new Supervisor({ schedule: () => () => {} }), log: () => {} });
  const actions = new ComposioActions({ composio: connected, store, reviewer: { review: reviewer }, ask: async () => "ASKED", say: async () => {}, now: () => 0, log: () => {}, rules: (clot) => rules.forClot(clot) });
  // An outsider's turn: with no rule the write goes to the reviewer.
  const out = await actions.run({ clot: "graphite", kind: "event", outsider: true }, { account: "linear:a", tool: slug, args: {} });
  if (out.endsWith("ASKED")) return "asked";
  if (out.startsWith("Refused by the permission rule")) return "denied";
  return out.startsWith("Refused") ? "refused by a floor" : "free";
}

async function mcp(rules: PermissionRules, server: string): Promise<Outcome> {
  const calls = new McpCalls({
    servers: () => ({ docs: { kind: "http", url: "https://d.example", headers: {}, oauth: false, callable: true }, watched: { kind: "http", url: "https://w.example", headers: {}, oauth: false, callable: false } }),
    hub: { listTools: async () => [{ name: "search", description: "", readOnly: true, destructive: false }], callTool: async () => ({ text: "ran", isError: false }) },
    store: new Store(":memory:"),
    ask: async () => "ASKED",
    now: () => 0,
    rules: (clot) => rules.forClot(clot),
  });
  const out = await calls.call({ clot: "graphite", kind: "chat", outsider: false }, { server, tool: "search", args: {} });
  if (out.endsWith("ASKED")) return "asked";
  if (out.startsWith("Refused by the permission rule")) return "denied";
  return out.startsWith("Refused") ? "refused by a floor" : "free";
}

async function browser(rules: PermissionRules, name: string): Promise<Outcome> {
  const checks = new BrowserChecks({ reviewer: { review: reviewer as never }, rules: (clot) => rules.forClot(clot) });
  const decision = await checks.decide("graphite", { url: "https://shop.example/", action: "click", element: { role: "button", name, isLink: false }, intent: "x", dryRun: false });
  if ("deny" in decision) return "denied";
  if ("ask" in decision) return decision.ask === "rule" ? "asked" : "refused by a floor";
  return "free";
}

const ROWS: { path: string; rule: string; run: (rules: PermissionRules) => Promise<Outcome>; floor?: (rules: PermissionRules) => Promise<Outcome> }[] = [
  { path: "a worker's shell command", rule: "Bash(npm publish:*)", run: (r) => inSession("worker", r, "Bash", { command: "npm publish" }), floor: (r) => inSession("worker", r, "Bash", { command: "gh pr merge 1 && npm publish" }) },
  { path: "a main session's read-only command", rule: "Bash(git log:*)", run: (r) => inSession("main", r, "Bash", { command: "git log" }), floor: (r) => inSession("main", r, "Bash", { command: "git log && touch a" }) },
  { path: "a worker's delete", rule: "Delete(**)", run: (r) => inSession("worker", r, "Bash", { command: "rm ~/a" }), floor: (r) => inSession("worker", r, "Bash", { command: "rm ~/.claude/.credentials.json" }) },
  { path: "a daemon tool", rule: "Clots(email_draft)", run: (r) => inSession("main", r, "mcp__clots__email_draft", {}) },
  { path: "a connector tool", rule: "mcp__claude_ai_Slack__read", run: (r) => inSession("worker", r, "mcp__claude_ai_Slack__read", {}) },
  { path: "composio_run", rule: "Composio(LINEAR_UPDATE_*)", run: (r) => composio(r, "LINEAR_UPDATE_ISSUE") },
  { path: "mcp_call", rule: "Mcp(*:search)", run: (r) => mcp(r, "docs"), floor: (r) => mcp(r, "watched") },
  { path: "a browser press", rule: "Browser(shop.example)", run: (r) => browser(r, "Confirm order") },
];

describe("the order every call is decided in", () => {
  const rules = (...list: { rule: string; action: "ask" | "deny" }[]) => new PermissionRules(() => list);

  it.each(ROWS)("$path: deny beats ask, a rule beats the ratings and reviewers, and nothing passes a floor", async ({ rule, run, floor }) => {
    const both = rules({ rule, action: "ask" }, { rule, action: "deny" });
    reviewer.mockClear();
    expect(await run(both)).toBe("denied");
    expect(await run(rules({ rule, action: "ask" }))).toBe("asked");
    expect(reviewer).not.toHaveBeenCalled();
    expect(await run(rules())).toBe("free");
    if (floor) {
      expect(await floor(rules({ rule, action: "ask" }))).toBe("refused by a floor");
    }
  });
});
