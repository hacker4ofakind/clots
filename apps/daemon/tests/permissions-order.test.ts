import { describe, expect, it, vi } from "vitest";
import { BrowserChecks } from "../src/browser/checks.js";
import { ComposioActions } from "../src/composio/actions.js";
import { Composio } from "../src/composio/component.js";
import { Supervisor } from "../src/listeners.js";
import { McpCalls } from "../src/mcp/calls.js";
import { PermissionRules } from "../src/permissions/rules.js";
import { Store } from "../src/store.js";
import { FakeComposioApi, tool } from "./fake-composio.js";
import { inSession, type Outcome } from "./helpers/session.js";

/**
 * One order for every kind of call: the fixed floors, then deny, then ask, and only then the ratings and reviewers. Each row is one path a
 * call takes; "free" means it got past the rules to whatever the path does with no rule.
 */
const reviewer = vi.fn(async () => ({ verdict: "run" as const, rating: "low" as const, reason: "fine" }));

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
  { path: "a tool by its full name", rule: "mcp__clots_worker__email_draft", run: (r) => inSession("worker", r, "mcp__clots_worker__email_draft", {}) },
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
