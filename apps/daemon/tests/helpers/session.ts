import type { CallGate, TurnRequest } from "../../src/agent/runner.js";
import { judgeCall, type LiveTurn } from "../../src/engine/judge.js";
import type { PermissionRules } from "../../src/permissions/rules.js";

export type Outcome = "refused by a floor" | "denied" | "asked" | "free";

/** A call through the lock of a worker's or a main session's turn, by the names the rules know. */
export async function inSession(role: "main" | "worker", rules: PermissionRules, name: string, input: Record<string, unknown>, clot = "graphite"): Promise<Outcome> {
  let asked = false;
  const gate: CallGate = { take: () => false, askRule: async () => ((asked = true), "ASKED") };
  const base = { prompt: "p", effort: "low" as const, model: "m", onText: () => undefined, calls: gate };
  const request: TurnRequest = role === "main" ? { ...base, role } : { ...base, role, cwd: "/workspace/worktrees/w", systemPrompt: "W", guard: { branch: "b", base: "main", repo: "o/r" }, workerTools: {} as never, onStep: () => undefined };
  const turn: LiveTurn = { clot, kind: role, cwd: request.cwd ?? "/workspace/repo", request, options: { clot, env: {}, permissions: { rules: () => rules.forClot(clot) } }, granted: new Set() };
  const verdict = await judgeCall(turn, "t", [{ name, input }]);
  if (verdict.ok) return asked ? "asked" : "free";
  return verdict.reason === "ASKED" ? "asked" : verdict.reason.startsWith("Refused by the permission rule") ? "denied" : "refused by a floor";
}
