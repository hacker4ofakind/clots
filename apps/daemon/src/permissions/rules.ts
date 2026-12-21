import { createHash } from "node:crypto";
import { normaliseRule, parseRule, PERMISSION_ACTIONS, type ParsedRule, type PermissionAction, type PermissionEntry, type SkippedRule } from "@clots/ui-api-schemas";

/** A rule that can be applied. */
export type ValidRule = PermissionEntry & { parsed: ParsedRule };

/** The rules that bind one Clot. */
export interface ResolvedRules {
  deny: ValidRule[];
  ask: ValidRule[];
}

/** What Claude Code is given: the built-in tools' rules, which it matches itself. */
export type NativeRules = {
  ask: string[];
  deny: string[];
};

function readEntry(raw: unknown): { rule: ValidRule } | { skipped: SkippedRule } {
  const e = (typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const clot = typeof e.clot === "string" ? e.clot : undefined;
  const skipped = (error: string) => ({ skipped: { rule: typeof e.rule === "string" ? e.rule : (JSON.stringify(raw) ?? "?").slice(0, 200), ...(clot === undefined ? {} : { clot }), error } });
  if (typeof e.rule !== "string") return skipped("A rule is an object with rule and action.");
  // A scope that cannot be read is not guessed at: taken as shared, a Clot's own rule would bind every Clot.
  if (e.clot !== undefined && clot === undefined) return skipped("clot is a Clot's name.");
  if (!(PERMISSION_ACTIONS as readonly unknown[]).includes(e.action)) return skipped('The action is "ask" or "deny".');
  const parsed = parseRule(e.rule);
  if ("error" in parsed) return skipped(parsed.error);
  return { rule: { rule: normaliseRule(e.rule), action: e.action as PermissionAction, ...(clot === undefined ? {} : { clot }), ...(typeof e.note === "string" && e.note !== "" ? { note: e.note } : {}), parsed } };
}

/** A name for a list as it stands: a save of the whole list is refused against another. */
export const versionOf = (list: unknown[]): string => createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16);

/** The ask and deny rules in force, read from the configuration as it is at each use. */
export class PermissionRules {
  private read?: { list: unknown[]; valid: ValidRule[]; skipped: SkippedRule[] };

  /** `excluded`: the shared rules a Clot was exempted from, each with the action it had then; a changed rule binds again. */
  constructor(
    private list: () => unknown[],
    private excluded?: (clot: string) => Map<string, PermissionAction>,
  ) {}

  private current() {
    const list = this.list();
    if (this.read?.list !== list) {
      const read = list.map(readEntry);
      this.read = { list, valid: read.flatMap((r) => ("rule" in r ? [r.rule] : [])), skipped: read.flatMap((r) => ("skipped" in r ? [r.skipped] : [])) };
    }
    return this.read;
  }

  /** Every rule that can be applied, of every scope. */
  all(): ValidRule[] {
    return this.current().valid;
  }

  /** The shared rules and the Clot's own. */
  forClot(clot: string): ResolvedRules {
    const out = this.excluded?.(clot);
    const mine = this.all().filter((r) => r.clot === clot || (r.clot === undefined && out?.get(r.rule) !== r.action));
    return { deny: mine.filter((r) => r.action === "deny"), ask: mine.filter((r) => r.action === "ask") };
  }

  native(clot: string): NativeRules {
    const { ask, deny } = this.forClot(clot);
    const texts = (rules: ValidRule[]) => rules.filter((r) => r.parsed.form === "native").map((r) => r.rule);
    return { ask: texts(ask), deny: texts(deny) };
  }

  /** The entries of the file that are not applied, and why. */
  skipped(): SkippedRule[] {
    return this.current().skipped;
  }
}
