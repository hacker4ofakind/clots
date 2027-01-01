import { CONNECTOR_RULE, isConnectorTool, normaliseRule, parseRule, PERMISSION_NOTE_MAX, ruleKey, type PermissionAction } from "@clots/ui-api-schemas";
import type { PermissionPayload } from "../asks/permission.js";
import { labelOf } from "../clot-name.js";
import type { PermissionEdits, Wanted } from "./edits.js";
import type { PermissionRules, ValidRule } from "./rules.js";

/** What a permission tool needs of its turn. A TurnContext fits. */
export interface PermissionContext {
  clot: string;
  /** Started by an outsider's text: a worker carries the mark of the turn that started it. */
  outsider: boolean;
}

export type RuleScopeName = "all" | "this";

const scopeName = (clot: string | undefined) => (clot === undefined ? "all Clots" : clot);

const line = (r: ValidRule) => `- ${r.action} \`${r.rule}\`${r.note ? ` (${r.note})` : ""}`;

/**
 * The Clots' permission tools. Tightening (a new rule, an ask made a deny) applies at once and is posted with its undo; loosening (a deny
 * made an ask, any removal) is put to the user. In a turn an outsider's text started, only the Clot's own rules are tightened at once.
 */
export class ClotPermissions {
  constructor(
    private d: {
      rules: PermissionRules;
      edits: PermissionEdits;
      /** Opens a `permission` ask. Returns what the tool tells the Clot. */
      ask(clot: string, payload: PermissionPayload, o: { summary: string; dedupe: string; outsider: boolean }): Promise<string>;
      say(clot: string, text: string): Promise<void>;
    },
  ) {}

  /** The rules binding a Clot, for the tool and for `/permissions`. */
  list(clot: string): string {
    const bound = this.d.rules.forClot(clot);
    const binds = new Set([...bound.ask, ...bound.deny]);
    // A shared rule this Clot was exempted from is shown as such, not as binding it.
    const all = this.d.rules.all().map((r) => (r.clot === undefined && !binds.has(r) ? { ...r, note: ["not for this Clot", r.note].filter(Boolean).join("; ") } : r));
    const section = (title: string, rules: ValidRule[]) => `${title}:\n${rules.length > 0 ? rules.map(line).join("\n") : "- none"}`;
    return [`Permission rules for ${clot}`, section("All Clots", all.filter((r) => r.clot === undefined)), section(`${clot} only`, all.filter((r) => r.clot === clot))].join("\n\n");
  }

  private find(clot: string | undefined, rule: string): ValidRule | undefined {
    const key = ruleKey({ rule, clot });
    // Where a hand-edited file lists it twice, the deny is the one in force.
    const found = this.d.rules.all().filter((r) => ruleKey(r) === key);
    return found.find((r) => r.action === "deny") ?? found[0];
  }

  async add(ctx: PermissionContext, a: { rule: string; action: PermissionAction; scope: RuleScopeName; note?: string }): Promise<string> {
    const parsed = parseRule(a.rule);
    if ("error" in parsed) return `Refused: ${parsed.error}`;
    const rule = normaliseRule(a.rule);
    const clot = a.scope === "this" ? ctx.clot : undefined;
    // The note is the Clot's words, never the daemon's, wherever it is shown.
    const said = a.note?.replace(/\s+/g, " ").trim();
    const note = said ? `Note from ${labelOf(ctx.clot)}: ${said}`.slice(0, PERMISSION_NOTE_MAX) : undefined;
    const current = this.find(clot, rule);
    if (!current && isConnectorTool(rule)) return `Refused: ${CONNECTOR_RULE}`;
    if (current) return current.action === a.action ? `That rule is already in force: ${a.action} ${rule} for ${scopeName(clot)}.` : this.set(ctx, clot, current, { action: a.action, note });
    if (ctx.outsider && clot === undefined) return this.put(ctx, { op: "add", rule, to: a.action, note });
    return this.apply(ctx, clot, rule, undefined, { action: a.action, note }, "added");
  }

  async change(ctx: PermissionContext, a: { rule: string; scope: RuleScopeName; action: PermissionAction }): Promise<string> {
    const clot = a.scope === "this" ? ctx.clot : undefined;
    const current = this.find(clot, a.rule);
    if (!current) return `Refused: there is no rule ${normaliseRule(a.rule)} for ${scopeName(clot)}. permission_list shows the rules.`;
    if (current.action === a.action) return `That rule is already in force: ${a.action} ${current.rule} for ${scopeName(clot)}.`;
    return this.set(ctx, clot, current, { action: a.action });
  }

  async remove(ctx: PermissionContext, a: { rule: string; scope: RuleScopeName }): Promise<string> {
    const clot = a.scope === "this" ? ctx.clot : undefined;
    const current = this.find(clot, a.rule);
    if (!current) return `Refused: there is no rule ${normaliseRule(a.rule)} for ${scopeName(clot)}. permission_list shows the rules.`;
    return this.put(ctx, { op: "remove", ...(clot === undefined ? {} : { clot }), rule: current.rule, from: current.action, note: current.note });
  }

  /** Changes a rule's action: at once to deny, else put to the user. */
  private set(ctx: PermissionContext, clot: string | undefined, current: ValidRule, to: { action: PermissionAction; note?: string }): Promise<string> {
    if (to.action === "ask" || (ctx.outsider && clot === undefined)) return this.put(ctx, { op: "change", ...(clot === undefined ? {} : { clot }), rule: current.rule, from: current.action, to: to.action, note: to.note ?? current.note });
    return this.apply(ctx, clot, current.rule, current.action, to, "changed");
  }

  private put(ctx: PermissionContext, change: { op: "add" | "change" | "remove"; clot?: string; rule: string; from?: PermissionAction; to?: PermissionAction; note?: string }): Promise<string> {
    const { note, ...rest } = change;
    const payload: PermissionPayload = { ...rest, ...(note ? { note } : {}), outsider: ctx.outsider };
    return this.d.ask(ctx.clot, payload, { summary: `${change.op} the permission rule ${change.rule}`, dedupe: `${change.op}:${change.clot ?? "*"}:${change.to ?? ""}:${change.rule}`, outsider: ctx.outsider });
  }

  private async apply(ctx: PermissionContext, clot: string | undefined, rule: string, from: PermissionAction | undefined, to: Wanted & object, verb: "added" | "changed"): Promise<string> {
    const done = await this.d.edits.swap(clot, rule, from, to);
    if (!done.ok) return `Not applied: ${done.error}`;
    this.d.edits.keepUndo(ctx.clot, { ...(clot === undefined ? {} : { clot }), rule, before: done.before, after: done.after });
    await this.d.say(ctx.clot, `Permission rule ${verb} for ${scopeName(clot)}: ${to.action} \`${rule}\`\n\`/permissions undo\` takes it back.`);
    return `Applied, and in force now: ${to.action} ${rule} for ${scopeName(clot)}. The user has been shown it.`;
  }
}
