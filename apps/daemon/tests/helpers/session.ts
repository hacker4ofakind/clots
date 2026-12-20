import { turnOptions, type CallGate, type TurnRequest } from "../../src/agent/runner.js";
import { LiveQueries } from "../../src/permissions/live.js";
import { askRuleFor } from "../../src/permissions/gate.js";
import type { PermissionRules } from "../../src/permissions/rules.js";

export type Outcome = "refused by a floor" | "denied" | "asked" | "free";

/** A call through a worker's or a main session's own hook and permission callback, as Claude Code makes them. */
export async function inSession(role: "main" | "worker", rules: PermissionRules, name: string, input: Record<string, unknown>, clot = "graphite"): Promise<Outcome> {
  let asked = false;
  const gate: CallGate = { take: () => false, ask: async () => "CONNECTOR", askRule: async () => ((asked = true), "ASKED") };
  const base = { prompt: "p", effort: "low" as const, model: "m", onText: () => undefined, calls: gate };
  const req: TurnRequest = role === "main" ? { ...base, role } : { ...base, role, cwd: "/workspace/worktrees/w", systemPrompt: "W", guard: { branch: "b", base: "main", repo: "o/r" }, workerTools: {} as never, onStep: () => undefined };
  const cwd = req.cwd ?? "/workspace/repo";
  const permissions = { rules: () => rules.forClot(clot), native: () => rules.native(clot), live: new LiveQueries() };
  const options = turnOptions(req, { clot, env: {}, permissions }, { status: { get: async () => [{ name: "claude.ai Slack", scope: "claudeai", status: "connected", tools: [{ name: "read", annotations: { readOnly: true } }] }, { name: "clots", scope: "dynamic" }, { name: "clots_worker", scope: "dynamic" }] } as never, granted: new Set() }) as any;
  const hook = await options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: "t", cwd }, "t", {});
  const refused: string | undefined = hook.hookSpecificOutput?.permissionDecisionReason;
  if (refused !== undefined) return refused === "ASKED" ? "asked" : refused.startsWith("Refused by the permission rule") ? "denied" : "refused by a floor";
  // What Claude Code does next with a call one of its own ask rules covers.
  if (askRuleFor(rules.forClot(clot), name, input, cwd)) await options.canUseTool(name, input, { toolUseID: "t", decisionReasonType: "rule" });
  return asked ? "asked" : "free";
}
