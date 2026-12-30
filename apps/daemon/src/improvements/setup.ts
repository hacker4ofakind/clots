import path from "node:path";
import type { SetupEntry } from "../audit/inventory.js";
import { memoryPath, permitted } from "../audit/tools.js";
import type { FolderLocks, MemoryFolders } from "../agent/memory-folder.js";
import { ALL, type SkillStore } from "../browser/teach/skills.js";
import { labelOf } from "../clot-name.js";
import type { GlobalMemory } from "../global-memory.js";
import type { PermissionEdits } from "../permissions/edits.js";
import type { PermissionRules } from "../permissions/rules.js";
import type { Store } from "../store.js";
import { Guidance, guidancePath, permissionDestination } from "./guidance.js";
import { Subscriptions, type SubscriptionDeps } from "./integrations.js";
import { holdsSecret } from "./screen.js";
import { opIdOf, Coordinator } from "./journal.js";
import { memoryDestination } from "./memory-destination.js";
import { SetupPlanner } from "./planner.js";
import { keyOf, SHARED_LAYER } from "./resources.js";
import type { SetupSupport } from "./setup-proposals.js";
import { SetupInspector } from "./setup-tools.js";
import { effectiveSkills, extensionDestination, extensionPath, parentNames, resolveBundle, skillDestination, skillPath, type SkillDeps } from "./skills.js";
import type { ProjectRevision } from "./project/types.js";
import type { ResourceKey, ScopePlan } from "./types.js";

/** Puts the destinations of a change together, for the daemon, its tests and the fake daemon of the web tests alike. */

export interface SetupParts {
  store: Store;
  folders: MemoryFolders;
  locks: FolderLocks;
  memory: GlobalMemory;
  clots: string[];
  rules: Pick<PermissionRules, "forClot">;
  /** The permission list of the configuration as it is now. */
  permissionList: () => unknown[];
  edits: Pick<PermissionEdits, "swap"> & { coupled?: PermissionEdits["coupled"] };
  /** Gives running sessions the rules now in force; how many did not take them. */
  push: (clots: string[] | "all") => Promise<number>;
  skills: SkillStore;
  /** The daemon's shipped plugin folder. */
  plugin: string;
  /** The user's imported rules. */
  imported: () => { path: string; text: string }[];
  subscriptions: Omit<SubscriptionDeps, "state">;
  denied?: (clot: string, file: string) => string | undefined;
  now?: () => number;
  /** Values of the daemon's own that must never be passed on. */
  secrets?: () => string[];
  /** Whether a Clot may be told of a change to its project. */
  projectReadable?: (clot: string, project: ProjectRevision) => boolean;
}

export function createSetup(p: SetupParts) {
  const now = p.now ?? (() => Date.now());
  const readable = (clot: string, file: string) => permitted(p.rules.forClot(clot), path.posix.normalize(file));

  const guidance = new Guidance({ setup: p.store.setup, imported: p.imported, readable, clots: p.clots });
  const skills: SkillDeps = { store: p.skills, setup: p.store.setup, plugin: p.plugin, readable };
  const subscriptions = new Subscriptions({ ...p.subscriptions, state: p.store });
  const coordinator = new Coordinator(p.store.journal);
  const planner = new SetupPlanner(
    [
      memoryDestination({ store: p.store, folders: p.folders, locks: p.locks, memory: p.memory, clots: p.clots, ...(p.denied ? { denied: p.denied } : {}), readable: (clot, file) => readable(clot, memoryPath(file)) }),
      guidance.destination(),
      permissionDestination({ edits: p.edits, list: p.permissionList, push: p.push, setup: p.store.setup }),
      skillDestination(skills),
      extensionDestination(skills),
      subscriptions.destination(),
    ],
    coordinator,
  );
  const inspector = new SetupInspector({ store: p.store, guidance, skills, subscriptions, planner, rules: p.rules, readable, now });

  /** Where the rules see a thing: what a Clot may not read it is not told of. */
  const pathsOf = (key: ResourceKey): string[] => {
    const id = key.id.replace(/^[a-z]:/, "");
    if (key.family === "memory") return [memoryPath(key.id)];
    if (key.family === "guidance") return [guidancePath(id.startsWith("imported:") ? `rules/${id.slice("imported:".length)}` : `added/${id.replace(/^g:/, "")}.md`)];
    if (key.family === "skill") return [skillPath(key.layer, id)];
    if (key.family === "extension") return [extensionPath(id)];
    return [];
  };

  const support: SetupSupport = {
    planner,
    coordinator,
    readable: (clot: string, plan: ScopePlan) => [...plan.steps.map((s) => s.key), ...plan.reads.map((r) => r.key)].every((key) => pathsOf(key).every((file) => readable(clot, file))),
    faultRevision: (clot, family, item) => inspector.faultRevision(clot, family, item),
    guidanceText: (clot, id) => guidance.effective(clot).entries.find((e) => e.id === id)?.text,
  };

  /** Whether a waiting note about a setup change may still be given to the Clot. */
  const deliverable = (clot: string, note: { target: string; text: string }): boolean => {
    if (holdsSecret(note.text, p.secrets?.() ?? [])) return false;
    const about = /^setup:(\w+):(\w+):(.+)@([^@]+)$/.exec(note.target);
    if (about) return pathsOf({ family: about[1] as ResourceKey["family"], authority: about[2]!, id: about[3]!, layer: about[4]! }).every((file) => readable(clot, file));
    const own = /^proposal:(\d+)$/.exec(note.target);
    const made = own ? p.store.improvements.latest(Number(own[1])) : undefined;
    if (made?.project) return p.projectReadable?.(clot, made.project) ?? false;
    return made === undefined || made.plans.every((plan) => support.readable(clot, plan));
  };

  /** Everything besides memory a review looks at: shared things once for the instance, a Clot's own apart. */
  const reviewEntries = (clot: string): SetupEntry[] => {
    const out: SetupEntry[] = [];
    const flags = new Map(inspector.items(clot).filter((i) => i.fault !== undefined).map((i) => [`${i.family}:${i.id}`, i.fault!]));
    const add = (family: string, id: string, shared: boolean, text: string) => {
      const flag = flags.get(`${family}:${id}`);
      out.push({ family, id, shared, text, ...(flag === undefined ? {} : { flag }) });
    };
    const sharedIds = new Set(guidance.shared().entries.map((e) => e.id));
    for (const e of guidance.effective(clot).entries) add("guidance", e.id, sharedIds.has(e.id) && p.store.setup.overlay(clot, "guidance", e.id) === undefined, e.text);
    for (const s of effectiveSkills(skills, clot)) add("skill", s.id, s.layer === SHARED_LAYER, Object.entries(s.files).map(([file, text]) => `### ${file}\n${text}`).join("\n\n"));
    for (const name of new Set([...parentNames(p.plugin), ...p.store.setup.extensions().map((e) => e.parent)])) {
      const own = p.store.setup.extension(clot, name) !== undefined;
      if (!own && p.store.setup.extension(SHARED_LAYER, name) === undefined) continue;
      if (readable(clot, extensionPath(name))) add("extension", name, !own, resolveBundle(skills, clot, name).body ?? "");
    }
    // A replacement that no longer applies is kept for exactly this look.
    for (const [file, fault] of flags) if (file.startsWith("guidance:") && !out.some((e) => `${e.family}:${e.id}` === file)) out.push({ family: "guidance", id: file.slice("guidance:".length), shared: false, text: "", flag: fault });
    return out;
  };

  /** Whether everything a choice writes holds what it wrote. */
  const inPlace = async (plan: ScopePlan): Promise<boolean> => {
    for (const step of plan.steps) {
      if ((await coordinator.inspect(step.key).catch(() => undefined))?.revision !== step.after.revision) return false;
    }
    return true;
  };

  const clotOfScope = (scope: string) => (scope === ALL ? SHARED_LAYER : p.clots.find((c) => p.skills.scopeOfClot(c) === scope));
  // Teach, sharing and Settings leave a skill a change across formats holds.
  p.skills.held = (scope, name) => {
    const layer = clotOfScope(scope);
    return layer !== undefined && p.store.journal.holder(keyOf({ family: "skill", authority: "skill", id: `b:${name}`, layer })) !== undefined;
  };
  // `/permissions undo` takes back no single part of a change made with other things.
  p.edits.coupled = (clot, rule, action) => {
    const key: ResourceKey = { family: "permission", authority: "permission", id: rule, layer: clot ?? SHARED_LAYER };
    if (p.store.journal.holder(keyOf(key)) !== undefined) return "That rule is being changed just now; nothing was undone.";
    const made = p.store.improvements
      .where({ decision: "approved", effect: "applied" })
      .filter((x) => x.reversedBy === null && x.reverses === null)
      .find((x) => {
        const plan = x.plans.find((y) => y.scope === x.chosen);
        return plan !== undefined && plan.steps.length > 1 && plan.steps.some((s) => keyOf(s.key) === keyOf(key) && (s.after.value as { action?: string } | null)?.action === action);
      });
    return made && `That rule came with other changes (proposal #${made.id}), so it is not undone on its own. Ask ${labelOf(made.clot)} to undo that change.`;
  };

  support.ready = (plan) => plan.steps.every((s) => s.key.family !== "subscription" || subscriptions.ready(s.key.id));

  /** For a daemon starting: what a stop left saved and not cut off is cut before any delivery is taken. */
  const recut = () => {
    for (const proposal of p.store.improvements.where({ decision: "approved", effect: "applying" })) {
      const plan = proposal.plans.find((x) => x.scope === proposal.chosen);
      plan?.steps.forEach((s, i) => subscriptions.recut(s, opIdOf(proposal, plan.scope, i)));
    }
  };

  /** Whether a shared entry of a review is there at all, whatever one Clot's view of it is. */
  const sharedExists = (entry: string): boolean => {
    const at = entry.indexOf(":");
    const family = entry.slice(0, at);
    const id = entry.slice(at + 1);
    if (family === "guidance") return guidance.shared().entries.some((e) => e.id === id);
    if (family === "extension") return p.store.setup.extension(SHARED_LAYER, id) !== undefined;
    if (family === "skill") return p.skills.has(ALL, id.replace(/^shared:/, ""));
    return false;
  };

  return { recut, sharedExists, support, inspector, guidance, skills, subscriptions, planner, coordinator, reviewEntries, inPlace, deliverable };
}

export type Setup = ReturnType<typeof createSetup>;
