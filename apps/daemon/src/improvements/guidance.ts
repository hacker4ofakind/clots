import { stringify } from "yaml";
import { CONNECTOR_RULE, isConnectorTool, normaliseRule, parseRule, type PermissionAction, type PermissionEntry } from "@clots/ui-api-schemas";
import { labelOf } from "../clot-name.js";
import { splitRule } from "../import/rules.js";
import type { PermissionEdits } from "../permissions/edits.js";
import { digest, layerOf, SHARED_LAYER, snapshot, step, type Destination, type Part, type Refusal, type ResourceAdapter } from "./resources.js";
import type { Overlay, SetupStore } from "./setup-store.js";
import type { ResourceKey, Scope, Step } from "./types.js";

/**
 * The guidance every session is given: the user's imported rules, which the importer keeps writing, the entries added here,
 * and over both the shared and private replacements and exclusions. And the permission rules that enforce some of it.
 */

export const GUIDANCE_ROOT = "/guidance";

export interface Entry {
  id: string;
  /** What the rules prompt calls it, and its virtual path under /guidance. */
  path: string;
  title: string;
  text: string;
  paths: string[];
  /** The whole file as the session reads it. */
  file: string;
  revision: string;
}

export interface GuidanceValue {
  title: string;
  text: string;
  paths: string[];
}

export interface GuidanceDeps {
  setup: SetupStore;
  /** The user's imported rules. */
  imported: () => { path: string; text: string }[];
  /** Whether the Clot's sessions may read the virtual path: what they may not is never handed to them. */
  readable: (clot: string, path: string) => boolean;
  clots: string[];
}

const withPaths = (text: string, paths: string[]) => (paths.length === 0 ? `${text.trim()}\n` : `---\n${stringify({ paths }).trimEnd()}\n---\n${text.trim()}\n`);
const revisionOf = (v: GuidanceValue) => digest([v.title, v.text.trim(), v.paths]);
export const guidancePath = (path: string) => `${GUIDANCE_ROOT}/${path}`;
const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "entry";

export class Guidance {
  constructor(private d: GuidanceDeps) {}

  private entry(id: string, path: string, v: GuidanceValue, file?: string): Entry {
    return { id, path, title: v.title, text: v.text.trim(), paths: v.paths, file: file ?? withPaths(v.text, v.paths), revision: revisionOf(v) };
  }

  /** What an imported rule says before any change to it. */
  private importedEntry(rule: { path: string; text: string }): Entry {
    const { body, paths } = splitRule(rule.text);
    return this.entry(`imported:${rule.path}`, `rules/${rule.path}`, { title: rule.path, text: body, paths }, rule.text);
  }

  private over(entry: Entry, overlay: Overlay | undefined): { entry?: Entry; detached: boolean } {
    if (!overlay) return { entry, detached: false };
    // Made against another text: it was re-imported, replaced or removed. It is kept for review and not applied.
    if (overlay.base !== entry.revision) return { entry, detached: true };
    if (overlay.mode === "hide") return { detached: false };
    return { entry: this.entry(entry.id, entry.path, overlay.value as GuidanceValue), detached: false };
  }

  /** Every shared entry as it stands for all Clots, and the shared replacements that no longer fit. */
  shared(): { entries: Entry[]; detached: string[] } {
    const entries: Entry[] = [];
    const detached: string[] = [];
    for (const rule of this.d.imported()) {
      const { entry, detached: off } = this.over(this.importedEntry(rule), this.d.setup.overlay(SHARED_LAYER, "guidance", `imported:${rule.path}`));
      if (off) detached.push(`imported:${rule.path}`);
      if (entry) entries.push(entry);
    }
    for (const row of this.d.setup.guidance(SHARED_LAYER)) entries.push(this.entry(row.id, `added/${row.id.slice(2)}.md`, row));
    return { entries, detached };
  }

  /** What a Clot's sessions are given, and which of its own versions no longer fit what is under them. */
  effective(clot: string): { entries: Entry[]; detached: string[] } {
    const base = this.shared();
    const entries: Entry[] = [];
    const detached = [...base.detached];
    for (const one of base.entries) {
      const { entry, detached: off } = this.over(one, this.d.setup.overlay(clot, "guidance", one.id));
      if (off) detached.push(one.id);
      if (entry) entries.push(entry);
    }
    for (const row of this.d.setup.guidance(clot)) entries.push(this.entry(row.id, `added/${row.id.slice(2)}.md`, row));
    for (const { baseId } of this.d.setup.overlays("guidance", clot)) if (!base.entries.some((e) => e.id === baseId) && !detached.includes(baseId)) detached.push(baseId);
    return { entries: entries.filter((e) => this.d.readable(clot, guidancePath(e.path))), detached };
  }

  /** The rules as the system prompt's renderer takes them. */
  rules(clot: string): { path: string; text: string }[] {
    // An imported rule keeps its own path, and with it its place: CLAUDE.md first.
    return this.effective(clot).entries.map((e) => ({ path: e.id.startsWith("imported:") ? e.id.slice("imported:".length) : e.path, text: e.file }));
  }

  destination(): Destination {
    const d = this.d;
    const key = (id: string, layer: string): ResourceKey => ({ family: "guidance", authority: "guidance", id, layer });
    const rowKey = (id: string, layer: string) => key(`e:${id}`, layer);
    const overlayKey = (id: string, layer: string) => key(`o:${id}`, layer);
    const revisionNow = (id: string) => this.shared().entries.find((e) => e.id === id)?.revision;

    const adapter: ResourceAdapter = {
      authority: "guidance",
      async inspect(k) {
        const id = k.id.slice(2);
        if (k.id.startsWith("o:")) return snapshot(k, d.setup.overlay(k.layer, "guidance", id));
        const row = d.setup.guidance(k.layer).find((r) => r.id === id);
        return snapshot(k, row && { title: row.title, text: row.text, paths: row.paths });
      },
      async apply(s: Step, _operationId: string, clot: string) {
        const id = s.key.id.slice(2);
        const before = s.key.layer === SHARED_LAYER ? revisionNow(id) : undefined;
        const value = s.after.presence === "present" ? s.after.value : null;
        if (s.key.id.startsWith("o:")) d.setup.setOverlay(s.key.layer, "guidance", id, value as Overlay | null);
        else d.setup.setGuidance(id, s.key.layer, value as GuidanceValue | null);
        // A shared entry changed on purpose: the other Clots' own versions of it stay theirs. The proposer's is the change's own to move.
        const after = before === undefined ? undefined : revisionNow(id);
        if (before === undefined || after === undefined || before === after) return;
        for (const other of d.setup.overlays("guidance")) {
          if (other.layer !== SHARED_LAYER && other.layer !== clot && other.baseId === id && other.overlay.base === before) d.setup.setOverlay(other.layer, "guidance", id, { ...other.overlay, base: after });
        }
      },
    };

    /** A rule limited to some files says so above its text, on both sides when either is limited. */
    const shown = (title: string, where: string, before: string | undefined, after: string | undefined, was: string[] = [], is: string[] = was) => {
      const limited = was.length > 0 || is.length > 0;
      const ruled = (text: string, paths: string[]) => (limited ? `Applies to: ${paths.length > 0 ? paths.join(", ") : "every file"}\n\n${text}` : text);
      return { title, where, ...(before === undefined ? {} : { before: ruled(before, was) }), ...(after === undefined ? {} : { after: ruled(after, is) }) };
    };

    const save = async (clot: string, scope: Scope, id: string, content: unknown): Promise<Part | Refusal | undefined> => {
      const c = content as { title?: string; text: string; paths?: string[] };
      const who = labelOf(clot);
      const base = this.shared().entries.find((e) => e.id === id);
      const own = d.setup.guidance(clot).find((r) => r.id === id);
      const mine = this.effective(clot).entries.find((e) => e.id === id);
      if ((base || own) && !d.readable(clot, guidancePath((base ?? { path: `added/${id.slice(2)}.md` }).path))) return { refused: "there is no guidance by that id" };
      if (base) {
        const value: GuidanceValue = { title: c.title ?? base.title, text: c.text.trim(), paths: c.paths ?? base.paths };
        const version = await adapter.inspect(overlayKey(id, clot));
        if (scope === "clot") {
          const made = step(version, { mode: "replace", base: base.revision, value } satisfies Overlay);
          return { steps: made ? [made] : [], previews: [shown(`${who}'s own version of guidance`, base.path, mine?.text, value.text, (mine ?? base).paths, value.paths)], notes: [`Only ${who} reads this version; every other Clot keeps the shared one.`] };
        }
        const imported = d.imported().find((r) => `imported:${r.path}` === id);
        const made = imported
          ? step(await adapter.inspect(overlayKey(id, SHARED_LAYER)), { mode: "replace", base: this.importedEntry(imported).revision, value } satisfies Overlay)
          : step(await adapter.inspect(rowKey(id, SHARED_LAYER)), value);
        const steps = made ? [made] : [];
        const previews = [shown("Guidance for every Clot", base.path, base.text, value.text, base.paths, value.paths)];
        const notes = ["Every Clot reads this from its next message."];
        const drop = version.presence === "present" ? step(version, null) : undefined;
        if (drop) {
          steps.push(drop);
          // Leaving a Clot out is its own version too, and ending that gives it something to read, not less.
          const left = (version.value as Overlay).mode === "hide";
          previews.push(left ? shown(`${who} reads it again`, base.path, undefined, value.text, value.paths) : shown(`${who}'s own version, replaced`, base.path, mine?.text, undefined, mine?.paths));
          notes.push(left ? `${who}, which stopped reading it, reads it again.` : `${who}'s own version of it is replaced by the shared one.`);
        }
        return { steps, previews, notes };
      }
      const value: GuidanceValue = { title: c.title ?? own?.title ?? id, text: c.text.trim(), paths: c.paths ?? own?.paths ?? [] };
      const name = own ? id : `g:${slug(c.title ?? id.replace(/^g:/, ""))}`;
      if (!own && [...this.shared().entries, ...d.setup.guidance(clot)].some((e) => e.id === name)) return { refused: `guidance with the id ${name} is there already; change that one` };
      const path = `added/${name.slice(2)}.md`;
      const target = await adapter.inspect(rowKey(name, layerOf(scope, clot)));
      const made = step(target, value);
      const steps = made ? [made] : [];
      const previews = [shown(scope === "all" ? "Guidance for every Clot" : `${who}'s own guidance`, path, own?.text, value.text, own?.paths ?? value.paths, value.paths)];
      const notes = [scope === "all" ? "Every Clot reads this from its next message." : `Only ${who} reads it, from its next message.`];
      if (scope === "all" && own) {
        steps.push(step(await adapter.inspect(rowKey(name, clot)), null)!);
        notes.push(`It moves out of ${who}'s own guidance.`);
      }
      return { steps, previews, notes };
    };

    const remove = async (clot: string, scope: Scope, id: string): Promise<Part | Refusal | undefined> => {
      const who = labelOf(clot);
      const base = this.shared().entries.find((e) => e.id === id);
      const mine = this.effective(clot).entries.find((e) => e.id === id);
      if (base) {
        if (!d.readable(clot, guidancePath(base.path))) return { refused: "there is no guidance by that id" };
        const version = await adapter.inspect(overlayKey(id, clot));
        if (scope === "clot") {
          const made = step(version, { mode: "hide", base: base.revision, value: null } satisfies Overlay);
          return { steps: made ? [made] : [], previews: [shown(`${who} stops reading it`, base.path, mine?.text, undefined, mine?.paths)], notes: [`${who} no longer reads it. Every other Clot keeps it.`] };
        }
        const imported = d.imported().find((r) => `imported:${r.path}` === id);
        const made = imported
          ? step(await adapter.inspect(overlayKey(id, SHARED_LAYER)), { mode: "hide", base: this.importedEntry(imported).revision, value: null } satisfies Overlay)
          : step(await adapter.inspect(rowKey(id, SHARED_LAYER)), null);
        const drop = version.presence === "present" ? step(version, null) : undefined;
        return { steps: [made, drop].filter((s) => s !== undefined), previews: [shown("Removed for every Clot", base.path, base.text, undefined, base.paths)], notes: ["No Clot reads it any more."] };
      }
      if (scope === "all") return undefined;
      const target = await adapter.inspect(rowKey(id, clot));
      if (target.presence === "absent" || !mine) return { refused: "there is no guidance by that id" };
      return { steps: [step(target, null)!], previews: [shown(`${who}'s own guidance, removed`, mine.path, mine.text, undefined, mine.paths)], notes: [`${who} no longer reads it.`] };
    };

    return { family: "guidance", adapter, save, remove, read: async (clot, id) => this.effective(clot).entries.find((e) => e.id === id)?.text };
  }
}

// ---------------------------------------------------------------- permission rules

/**
 * Which calls a rule covers and which reach the same thing another way. Only the daemon's own tools (`Clots(...)`) have no
 * other way: what Claude Code matches itself can be done by a script or another program, and a service or a site the daemon
 * guards can be reached without the guarded tool.
 */
export function coverage(rule: string): { covered: string[]; uncovered: string[] } {
  const parsed = parseRule(rule);
  if ("error" in parsed) return { covered: [], uncovered: [parsed.error] };
  if (parsed.form === "native") {
    const what = parsed.tool === "Bash" ? "the command as written, in chat sessions and workers" : `Claude Code's ${parsed.tool} tool, in chat sessions and workers`;
    const gap = parsed.tool === "Bash" ? "the same thing done by a script or another program" : "the same thing done with a shell command or a script";
    return { covered: [what], uncovered: [gap] };
  }
  if (parsed.form === "connector") return { covered: ["the tool of that full name"], uncovered: ["the same tool in a worker, which has it under another name"] };
  if (parsed.form === "delete") return { covered: ["deletions the daemon recognises"], uncovered: ["a deletion made inside a script or another program"] };
  if (parsed.form === "composio") return { covered: ["that Composio tool, in chat sessions and workers"], uncovered: ["the same service reached another way, such as its command line or website"] };
  if (parsed.form === "mcp") return { covered: ["that MCP server's tool, in chat sessions and workers"], uncovered: ["the same service reached another way, such as its command line or website"] };
  if (parsed.form === "browser") return { covered: ["the Clot's browser on that site, in chat sessions and workers"], uncovered: ["the same site reached with a shell command or a script"] };
  return { covered: [`the daemon's ${parsed.spec} tool, the only way to do this`], uncovered: [] };
}

export interface PermissionDestinationDeps {
  edits: Pick<PermissionEdits, "swap">;
  /** The rules of the configuration as they are now. */
  list: () => unknown[];
  /** Gives running sessions the rules now in force; how many did not take them. */
  push: (clots: string[] | "all") => Promise<number>;
  /** Where a Clot's exemptions from shared rules are kept. */
  setup: SetupStore;
}

/** The shared rules a Clot was exempted from, by rule, each with the action it had then. */
export const excludedRules = (setup: SetupStore, clot: string): Map<string, PermissionAction> => new Map(setup.overlays("permission", clot).map((o) => [o.baseId, o.overlay.base as PermissionAction]));

export function permissionDestination(d: PermissionDestinationDeps): Destination {
  const key = (id: string, layer: string): ResourceKey => ({ family: "permission", authority: "permission", id, layer });
  const clotOf = (layer: string) => (layer === SHARED_LAYER ? undefined : layer);
  /** The layers whose running sessions may still hold the old rules. */
  const behind = new Set<string>();

  const found = (layer: string, rule: string): { action: PermissionAction; note?: string } | undefined => {
    const same = (d.list() as PermissionEntry[]).filter((e) => typeof e?.rule === "string" && normaliseRule(e.rule) === rule && e.clot === clotOf(layer));
    const one = same.find((e) => e.action === "deny") ?? same[0];
    return one && { action: one.action, ...(one.note ? { note: one.note } : {}) };
  };
  const push = async (layer: string) => {
    if ((await d.push(layer === SHARED_LAYER ? "all" : [layer])) > 0) behind.add(layer);
    else behind.delete(layer);
  };

  /** `x:<rule>` is a Clot's exemption from a shared rule; anything else is an entry of the configuration. */
  const exemption = (k: ResourceKey) => (k.id.startsWith("x:") ? k.id.slice(2) : undefined);
  const current = (k: ResourceKey) => (exemption(k) === undefined ? found(k.layer, k.id) : d.setup.overlay(k.layer, "permission", exemption(k)!));

  const adapter: ResourceAdapter = {
    authority: "permission",
    inspect: async (k) => snapshot(k, current(k)),
    async apply(s) {
      const rule = exemption(s.key);
      if (rule !== undefined) {
        d.setup.setOverlay(s.key.layer, "permission", rule, s.after.presence === "present" ? (s.after.value as Overlay) : null);
        return push(s.key.layer);
      }
      const before = s.before.value as { action: PermissionAction } | null;
      const after = s.after.value as { action: PermissionAction; note?: string } | null;
      const done = await d.edits.swap(clotOf(s.key.layer), s.key.id, before?.action, after ? { action: after.action, note: after.note ?? "" } : undefined);
      if (!done.ok) throw new Error(done.error);
      await push(s.key.layer);
    },
    // A rule is in force once the running sessions hold it: until then nothing that relies on it is taken away.
    async observe(s) {
      const now = snapshot(s.key, current(s.key));
      if (now.revision !== s.after.revision) return now.revision === s.before.revision ? "before" : "conflict";
      if (behind.has(s.key.layer)) await push(s.key.layer);
      return behind.has(s.key.layer) ? "waiting" : "after";
    },
  };

  const words = (v: { action: PermissionAction } | null | undefined, rule: string) => (v ? `${v.action} ${rule}` : undefined);
  const change = async (clot: string, scope: Scope, rule: string, value: { action: PermissionAction; note?: string } | null): Promise<Part | Refusal | undefined> => {
    const before = await adapter.inspect(key(rule, layerOf(scope, clot)));
    if (value !== null && before.presence === "absent" && isConnectorTool(rule)) return { refused: CONNECTOR_RULE };
    const made = step(before, value);
    const was = words(before.value as { action: PermissionAction } | null, rule);
    const now = words(value, rule);
    const who = scope === "all" ? "Every Clot" : labelOf(clot);
    const covers = coverage(rule);
    const note = value === null ? `${who} no longer ${before.value && (before.value as { action: string }).action === "deny" ? "is refused this" : "asks you first for this"}.` : value.action === "ask" ? `${who} asks you before it does this.` : `${who} is refused this.`;
    return {
      steps: made ? [made] : [],
      previews: [{ title: scope === "all" ? "Permission rule for every Clot" : `${labelOf(clot)}'s permission rule`, where: rule, code: true, ...(was ? { before: was } : {}), ...(now ? { after: now } : {}) }],
      notes: [note],
      ...(value === null ? {} : { coverage: covers }),
    };
  };

  /** The rules that still bind a Clot around one it is exempted from, on the same tool. */
  const residual = (clot: string, rule: string) => {
    const tool = parseRule(rule);
    const same = (other: string) => {
      const parsed = parseRule(other);
      return !("error" in parsed) && !("error" in tool) && parsed.tool === tool.tool;
    };
    return (d.list() as PermissionEntry[])
      .filter((e) => typeof e?.rule === "string" && (e.clot === undefined || e.clot === clot) && same(e.rule) && !(e.clot === undefined && normaliseRule(e.rule) === rule))
      .map((e) => `${e.action} ${e.rule}`);
  };

  return {
    family: "permission",
    adapter,
    async save(clot, scope, id, content) {
      const c = content as { rule?: string; action: PermissionAction; note?: string };
      const rule = normaliseRule(c.rule ?? id);
      const parsed = parseRule(rule);
      if ("error" in parsed) return { refused: parsed.error };
      return change(clot, scope, rule, { action: c.action, ...(c.note ? { note: c.note } : {}) });
    },
    async remove(clot, scope, id) {
      const rule = normaliseRule(id);
      const own = found(clot, rule);
      const shared = found(SHARED_LAYER, rule);
      if (scope === "all") return shared ? change(clot, scope, rule, null) : { refused: "there is no permission rule written like that" };
      if (!own && !shared) return { refused: "there is no permission rule written like that" };
      // For one Clot, a shared rule is not lifted by allowing anything: the Clot is left out of it, and every other stays bound.
      const exempt = shared ? step(await adapter.inspect(key(`x:${rule}`, clot)), { mode: "hide", base: shared.action, value: null } satisfies Overlay) : undefined;
      const lifted = own ? await change(clot, "clot", rule, null) : undefined;
      if (lifted && "refused" in lifted) return lifted;
      const still = residual(clot, rule);
      const notes = [...(lifted?.notes ?? [])];
      if (exempt) notes.push(`${labelOf(clot)} is left out of the rule every Clot has; the others keep it.`);
      if (still.length > 0) notes.push(`These still bind it: ${still.join(", ")}.`);
      return {
        steps: [...(lifted?.steps ?? []), ...(exempt ? [exempt] : [])],
        previews: [...(lifted?.previews ?? []), ...(exempt ? [{ title: `${labelOf(clot)} is left out of a rule every Clot has`, where: rule, code: true, before: `${shared!.action} ${rule}` }] : [])],
        notes,
        coverage: coverage(rule),
      };
    },
    read: async (clot, id) => {
      const rule = normaliseRule(id);
      const one = found(clot, rule) ?? found(SHARED_LAYER, rule);
      return one && `${one.action} ${rule}`;
    },
  };
}
