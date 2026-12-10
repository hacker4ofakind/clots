import type { SkippedAccount } from "./config.js";

/** The slice of the store this needs: the daemon's key-value state. */
export interface NoticeState {
  getState(key: string): string | undefined;
  setState(key: string, value: string): void;
}

const KEY = "skipped-entry-notices";
const RULES_KEY = "skipped-rule-notices";

/** What was told, by entry: the problem as it was told. */
function told(state: NoticeState, key: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(state.getState(key) ?? "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** The note for an entry the loader left out, in plain words. */
export function skippedEntryNote(s: { entry: string; problem: string }): string {
  const server = /^mcpServers\.(.+)$/.exec(s.entry)?.[1];
  if (server !== undefined) return `The MCP server ${server} in clots.config.json cannot be used (${s.problem}), so Clots leaves it out. Everything else keeps running. Fix or remove it in the file.`;
  const missing = [...s.problem.matchAll(/\b([A-Z][A-Z0-9_]*) is not set in \.env/g)].map((m) => m[1]!);
  const reason = missing.length > 0 ? `the key ${[...new Set(missing)].join(", ")} is missing from .env` : s.problem.replaceAll(/sources\.composio\[\d+\]\./g, "").replaceAll("(account)", "the entry");
  return `The tool ${s.entry} in clots.config.json cannot be used (${reason}), so Clots leaves it out. Everything else keeps running. Fix it or remove it under Settings, Integrations.`;
}

/**
 * Tells about the entries the loader left out, once per distinct problem: what was already told (kept in the state, so a restart does
 * not tell it again) is not repeated, a problem that changed is told again, and an entry that is fixed or gone is forgotten, so it
 * is told again if it breaks later.
 */
export function announceSkipped(state: NoticeState, skipped: SkippedAccount[], tell: (text: string) => Promise<void>): Promise<void> {
  return announce(state, KEY, skipped.map((s) => ({ entry: s.entry, problem: s.problem, note: skippedEntryNote(s) })), tell);
}

/** The same for the permission rules the file holds that cannot be applied. */
export function announceSkippedRules(state: NoticeState, skipped: { rule: string; clot?: string; error: string }[], tell: (text: string) => Promise<void>): Promise<void> {
  return announce(state, RULES_KEY, skipped.map((s) => ({ entry: `${s.clot ?? "*"} ${s.rule}`, problem: s.error, note: `The permission rule ${s.rule} is not applied: ${s.error}` })), tell);
}

async function announce(state: NoticeState, key: string, skipped: { entry: string; problem: string; note: string }[], tell: (text: string) => Promise<void>): Promise<void> {
  const before = told(state, key);
  const now: Record<string, string> = {};
  for (const s of skipped) {
    now[s.entry] = s.problem;
    if (before[s.entry] === s.problem) continue;
    try {
      await tell(s.note);
    } catch {
      // Not told: it stays out of the record, so the next start tells it.
      delete now[s.entry];
    }
  }
  if (JSON.stringify(now) !== JSON.stringify(before)) state.setState(key, JSON.stringify(now));
}
