import { CONNECTOR_RULE, isConnectorTool, normaliseRule, type PermissionAction, type PermissionEntry } from "@clots/ui-api-schemas";
import type { ConfigStore } from "../config-store.js";
import type { Store } from "../store.js";
import { PermissionRules, versionOf } from "./rules.js";

/** One rule of one scope as it should become: undefined for no rule. */
export type Wanted = { action: PermissionAction; note?: string } | undefined;

export type EditResult = { ok: true; text: string } | { ok: false; error: string; conflict?: true };

export const CHANGED_MEANWHILE = "The rules changed meanwhile. Reload to see them.";

interface Undo {
  clot?: string;
  rule: string;
  before: PermissionEntry | null;
  after: PermissionEntry | null;
}

const undoKey = (clot: string) => `permissions:undo:${clot}`;

/** Whether an entry of the file is this rule in this scope. */
const is = (raw: unknown, clot: string | undefined, rule: string): raw is PermissionEntry => {
  const e = raw as { rule?: unknown; clot?: unknown } | null;
  return typeof e?.rule === "string" && normaliseRule(e.rule) === rule && e.clot === clot;
};

/** The entry in force where the file holds a rule twice: its deny, else the first. */
const effective = (list: unknown[], clot: string | undefined, rule: string): PermissionEntry | undefined => {
  const same = list.filter((e) => is(e, clot, rule)) as PermissionEntry[];
  return same.find((e) => e.action === "deny") ?? same[0];
};

const listOf = (raw: Record<string, unknown>): unknown[] => (Array.isArray(raw.permissions) ? raw.permissions : []);

const entryOf = (clot: string | undefined, rule: string, wanted: Wanted): PermissionEntry | null =>
  wanted ? { rule, action: wanted.action, ...(clot === undefined ? {} : { clot }), ...(wanted.note ? { note: wanted.note } : {}) } : null;

const where = (clot: string | undefined) => (clot === undefined ? "all Clots" : clot);

/** Every write of the rules, one at a time through the config store, each planned against the list as it then stands. */
export class PermissionEdits {
  /** Why one rule is not changed back on its own just now: a change across formats holds it or made it with other things. */
  coupled?: (clot: string | undefined, rule: string, now: PermissionAction | undefined) => string | undefined;

  constructor(private d: { config: Pick<ConfigStore, "update" | "current">; store: Pick<Store, "getState" | "setState" | "deleteState"> }) {}

  /**
   * Makes one rule what is wanted, but only if it is still as `from` says (undefined: not there). `to` with no note keeps the one the
   * rule has. `noted` also requires the note to be the same. Returns the entry as it was and as it is, or why nothing was written.
   */
  async swap(clot: string | undefined, rule: string, from: PermissionAction | undefined, to: Wanted, noted?: { note?: string }): Promise<{ ok: true; before: PermissionEntry | null; after: PermissionEntry | null } | { ok: false; error: string; stale?: true }> {
    let before: PermissionEntry | null = null;
    let after: PermissionEntry | null = null;
    const done = await this.d.config.update<"stale">((raw) => {
      const list = listOf(raw);
      const at = list.findIndex((e) => is(e, clot, rule));
      const found = effective(list, clot, rule);
      if (found?.action !== from || (noted && found?.note !== noted.note)) return { refuse: "stale" };
      before = found ?? null;
      after = entryOf(clot, rule, to && { action: to.action, note: to.note ?? found?.note });
      const rest = list.filter((e) => !is(e, clot, rule));
      if (after) rest.splice(at < 0 ? rest.length : at, 0, after);
      return { patch: { permissions: rest } };
    });
    if ("refused" in done) return { ok: false, error: "The rule changed meanwhile; nothing was changed.", stale: true };
    if (!done.saved.ok) return { ok: false, error: Object.values(done.saved.errors)[0] ?? "The rules could not be saved." };
    return { ok: true, before, after };
  }

  /** Keeps a Clot's own change so that `/permissions undo` can take it back. */
  keepUndo(by: string, change: Undo): void {
    this.d.store.setState(undoKey(by), JSON.stringify(change));
  }

  /** Takes back the Clot's last change, if the rule is still as that change left it. */
  async undo(clot: string): Promise<EditResult> {
    const kept = this.d.store.getState(undoKey(clot));
    if (kept === undefined) return { ok: false, error: "There is no permission change to undo." };
    const u = JSON.parse(kept) as Undo;
    const held = this.coupled?.(u.clot, u.rule, u.after?.action);
    if (held !== undefined) return { ok: false, error: held };
    const done = await this.swap(u.clot, u.rule, u.after?.action, u.before ? { action: u.before.action, note: u.before.note ?? "" } : undefined, u.after ? { note: u.after.note } : undefined);
    if (!done.ok) return { ok: false, error: done.stale ? "That rule has changed since; nothing was undone." : done.error };
    this.d.store.deleteState(undoKey(clot));
    const now = u.before === null ? "removed" : `back to ${u.before.action}`;
    return { ok: true, text: `Undone: \`${u.rule}\` for ${where(u.clot)} is ${now}.` };
  }

  /** A name for the list as it stands, which a save of the whole list is made against. */
  version(): string {
    return versionOf(this.d.config.current.permissions);
  }

  /** The user's own save of the whole list, from the page. Entries of the file that could not be applied were not shown there, and stay. */
  async setAll(rules: PermissionEntry[], version: string): Promise<EditResult> {
    const added = rules.find((r) => isConnectorTool(r.rule) && !this.d.config.current.permissions.some((e) => is(e, r.clot, normaliseRule(r.rule))));
    if (added) return { ok: false, error: CONNECTOR_RULE };
    const done = await this.d.config.update<"stale">((raw) => {
      const list = listOf(raw);
      if (versionOf(this.d.config.current.permissions) !== version) return { refuse: "stale" };
      const skipped = list.filter((e) => new PermissionRules(() => [e]).skipped().length > 0);
      return { patch: { permissions: [...rules, ...skipped] } };
    });
    if ("refused" in done) return { ok: false, conflict: true, error: CHANGED_MEANWHILE };
    if (!done.saved.ok) return { ok: false, error: Object.values(done.saved.errors)[0] ?? "The rules could not be saved." };
    return { ok: true, text: "Saved." };
  }
}
