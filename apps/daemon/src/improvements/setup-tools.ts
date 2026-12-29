import { z } from "zod";
import type { PermissionRules } from "../permissions/rules.js";
import type { Store } from "../store.js";
import type { TurnContext } from "../tools.js";
import { guidancePath, type Guidance } from "./guidance.js";
import type { Subscriptions } from "./integrations.js";
import { CONTENT, FAMILIES, IDS, type SetupPlanner } from "./planner.js";
import { digest, SHARED_LAYER } from "./resources.js";
import type { ProjectInspector } from "./project/inspector.js";
import type { Improvements, ProjectSubmission } from "./service.js";
import type { SetupSubmission } from "./setup-proposals.js";
import { effectiveSkills, extensionPath, parentNames, resolveBundle, type SkillDeps } from "./skills.js";
import type { Family } from "./types.js";

/**
 * The setup tools: look at what can be changed besides memory, and put a change to the user. Looking is read-only and goes
 * through the same rules a session's own reading does.
 */

/** How much of a long file one look returns. */
export const PAGE_CHARS = 6000;

export interface SetupArgs {
  topic: string;
  title: string;
  reason: string;
  evidence?: string[];
  evidence_summary: string;
  recommend: "this_clot" | "all_clots" | "this_project";
  why_scope: string;
  /** One of the two: a change to this setup, or one to the project's own guidance. */
  intent?: unknown;
  project?: unknown;
}

export interface InspectArgs {
  what: "list" | "read" | "schema" | "guide";
  family?: Family | "project";
  id?: string;
  offset?: number;
  /** For family project: the files on one of the Clot's own open pull requests. */
  pull?: number;
}

export interface SetupTools {
  setupInspect(a: InspectArgs): Promise<string>;
  setupPropose(a: SetupArgs): Promise<string>;
  setupRevise(a: SetupArgs & { proposal: number }): Promise<string>;
}

export const submissionOfSetup = (a: SetupArgs): SetupSubmission => ({
  topic: a.topic,
  title: a.title,
  reason: a.reason,
  evidence: a.evidence ?? [],
  evidenceSummary: a.evidence_summary,
  recommend: a.recommend === "all_clots" ? "all" : "clot",
  whyScope: a.why_scope,
  intent: a.intent,
});

/** A request for the project's own guidance, or why it is not one of either kind. Undefined for a change to this setup. */
export function projectSubmissionOf(a: SetupArgs): ProjectSubmission | { refused: string } | undefined {
  const project = a.project !== undefined;
  if (project !== (a.recommend === "this_project") || project === (a.intent !== undefined)) return { refused: "Not proposed: give `intent` for a change to your setup, or `project` with recommend this_project for one to the project's own guidance, and never both." };
  return project ? { topic: a.topic, title: a.title, reason: a.reason, evidence: a.evidence ?? [], evidenceSummary: a.evidence_summary, why: a.why_scope, project: a.project } : undefined;
}

/** The detail a session asks for when it is about to change something. */
export const SETUP_GUIDE = `Choosing a home, narrowest audience and least always-loaded content first:
- memory: a personal preference or feedback, short, retrieved when relevant.
- guidance (rules): very brief, needed in full every session. Move occasional detail to a memory or skill.
- skill: a hard-to-infer sequence, an exact personal method, a workflow, or how to avoid an unwanted method. A body of knowledge needed selectively goes in references/ with a line saying when to read it.
- extension: an addition to or override of a shipped skill (browser, clapboards, composio-integration, configuring-the-daemon), loaded only with it.
- permission: an ask or deny rule. For consequential actions prefer an enforceable ask, especially for "without asking"; deny only for an explicit or emphatic prohibition. A rule rarely covers every way of doing a thing: the card shows what it does not.
- subscription: an event a connected service should, or should no longer, send. Accounts and sign-ins are set up by the user in Settings, Integrations.
- project: what every contributor of the repository needs, in its own files. setup_inspect what=guide family=project says how.

Keeping it in order:
- Two independent corrections warrant a proposal, one clear piece of feedback can. A recap or quote of the same words counts once; one dismissal of a notification is not repeated annoyance.
- A preference they keep overriding: remove it when what they want is what you would do anyway, else replace it, keeping its unrelated exceptions.
- Retire instructions for work that is now basic; keep unusual steps and personal preferences. Age or one quiet session is not evidence.
- Move rarely used detail out of rules, keeping essential protections. Consolidate duplicates, remove stale and finished entries, keep indexes and links right, drop needless emphasis.
- Restrictions on work that is free to undo, seen only by them, under $5 and commits them to nothing: propose removing it outright.
- A move shows source and destination on one card; write the destination's content in full, with every exception.
Check memory_history first: earlier proposals, refusals and reversals stand.`;

export interface InspectDeps {
  store: Store;
  guidance: Guidance;
  skills: SkillDeps;
  subscriptions: Pick<Subscriptions, "describe" | "refresh">;
  planner: SetupPlanner;
  rules: Pick<PermissionRules, "forClot">;
  readable: (clot: string, path: string) => boolean;
  now: () => number;
}

interface Listed {
  family: Family;
  id: string;
  line: string;
  /** A fault found in it, which upkeep may cite. */
  fault?: string;
  revision: string;
}

export class SetupInspector {
  constructor(private d: InspectDeps) {}

  /**
   * Reads the services' catalog again when the call is about subscriptions. Only an ordinary turn does: a review reads
   * what is cached and calls no service.
   */
  async fresh(about: unknown): Promise<void> {
    if (JSON.stringify(about ?? null).includes('"subscription"')) await this.d.subscriptions.refresh();
  }

  /** Everything besides memory the Clot has, by family, with the faults found. */
  items(clot: string, family?: Family): Listed[] {
    const out: Listed[] = [];
    const want = (f: Family) => family === undefined || family === f;
    if (want("guidance")) {
      const { entries, detached } = this.d.guidance.effective(clot);
      for (const e of entries) out.push({ family: "guidance", id: e.id, line: `${e.title} (${e.path}, ${e.text.length} characters)`, revision: e.revision });
      for (const id of detached) {
        const own = this.d.store.setup.overlay(clot, "guidance", id) ?? this.d.store.setup.overlay(SHARED_LAYER, "guidance", id);
        out.push({ family: "guidance", id, line: "a replacement that is not applied", fault: "what it replaced was re-imported, changed or removed", revision: digest(own) });
      }
    }
    if (want("skill")) {
      for (const s of effectiveSkills(this.d.skills, clot)) {
        out.push({ family: "skill", id: s.id, line: `${s.name} (${Object.keys(s.files).join(", ")})`, ...(s.stale ? { fault: "it replaces every Clot's skill, which has changed since" } : {}), revision: digest(s.files) });
      }
    }
    if (want("extension")) {
      const names = new Set([...parentNames(this.d.skills.plugin), ...this.d.store.setup.extensions().filter((e) => e.layer === SHARED_LAYER || e.layer === clot).map((e) => e.parent)]);
      for (const name of [...names].sort()) {
        if (!this.d.readable(clot, extensionPath(name))) continue;
        const r = resolveBundle(this.d.skills, clot, name);
        const extended = this.d.store.setup.extension(clot, name) !== undefined || this.d.store.setup.extension(SHARED_LAYER, name) !== undefined;
        out.push({ family: "extension", id: name, line: `${r.body === undefined ? "gone" : "shipped"}${extended ? ", extended" : ""}`, ...(r.flags.length > 0 ? { fault: r.flags.join(" ") } : {}), revision: r.revision });
      }
    }
    if (want("permission")) {
      const rules = this.d.rules.forClot(clot);
      for (const r of [...rules.ask, ...rules.deny]) out.push({ family: "permission", id: r.rule, line: `${r.action}${r.clot === undefined ? " (every Clot)" : ""}${r.note ? `: ${r.note}` : ""}`, revision: digest([r.action, r.note]) });
    }
    return out;
  }

  /** The current revision of a fault, which an observation is bound to. */
  faultRevision(clot: string, family: string, item: string): string | undefined {
    return this.items(clot, family as Family).find((i) => i.id === item && i.fault !== undefined)?.revision;
  }

  /** A listing, with an evidence id for each fault: a daemon observation bound to the revision seen. */
  list(clot: string, family?: Family): string {
    const lines = this.items(clot, family).map((i) => {
      let fault = "";
      if (i.fault !== undefined) {
        const id = `obs:${digest([clot, i.family, i.id, i.revision, i.fault])}`;
        this.d.store.setup.observe({ id, clot, family: i.family, item: i.id, revision: i.revision, fault: i.fault, at: this.d.now() });
        fault = ` | NEEDS REVIEW: ${i.fault} (evidence id ${id})`;
      }
      return `- ${i.family} ${i.id} | ${i.line}${fault}`;
    });
    if (family === undefined || family === "subscription") lines.push(...(family === "subscription" ? [this.d.subscriptions.describe()] : ['Subscriptions: list with family "subscription".']));
    return lines.join("\n") || "Nothing there.";
  }

  /** A part of one item's text. `ack` is told of what was handed over, for a review's account of what it has read. */
  async read(clot: string, family: Family, id: string, offset = 0, ack?: (revision: string, from: number, to: number, size: number) => void): Promise<string> {
    if (family === "subscription") return this.d.subscriptions.describe().split("\n").find((l) => l.includes(`- ${id} |`)) ?? "There is no subscription by that id.";
    const text = await this.d.planner.destination(family).read(clot, id);
    if (text === undefined) return `There is no ${family} by that id.`;
    if (family === "guidance") {
      const entry = this.d.guidance.effective(clot).entries.find((e) => e.id === id);
      if (!entry || !this.d.readable(clot, guidancePath(entry.path))) return `There is no ${family} by that id.`;
    }
    const revision = digest(text);
    const from = Math.max(0, Math.min(offset, text.length));
    const to = Math.min(text.length, from + PAGE_CHARS);
    ack?.(revision, from, to, text.length);
    return `revision ${revision}, characters ${from}-${to} of ${text.length}${to < text.length ? ` (read on with offset ${to})` : ""}\n${text.slice(from, to)}`;
  }

  schema(family: Family): string {
    return JSON.stringify({ intent: "{op: save|remove|move, to?: {family, id}, from?: {family, id}, content?}", id: IDS[family], content: z.toJSONSchema(CONTENT[family]) });
  }

  async inspect(clot: string, a: InspectArgs, ack?: (item: string, revision: string, from: number, to: number, size: number) => void): Promise<string> {
    if (a.what === "guide") return SETUP_GUIDE;
    if (a.what === "schema") return a.family === undefined ? `Formats: ${FAMILIES.join(", ")}, project. Ask for one with family.` : a.family === "project" ? "There is no project to look at here." : this.schema(a.family);
    if (a.what === "list") {
      if (a.family === "project") return "There is no project to look at here.";
      const all = this.list(clot, a.family);
      const from = Math.max(0, Math.min(a.offset ?? 0, all.length));
      // Cut at a line, so no entry is half told.
      const end = all.length - from <= PAGE_CHARS ? all.length : all.lastIndexOf("\n", from + PAGE_CHARS) + 1 || from + PAGE_CHARS;
      return end < all.length ? `${all.slice(from, end)}(more: list again with offset ${end})` : all.slice(from);
    }
    if (a.family === "project") return "There is no project to look at here.";
    if (a.family === undefined || a.id === undefined) return "Reading needs family and id, as the listing gives them.";
    return this.read(clot, a.family, a.id, a.offset, ack && ((revision, from, to, size) => ack(`${a.family}:${a.id}`, revision, from, to, size)));
  }
}

const OUTSIDER = "Refused: this turn came from an outsider's text, so nothing about the setup can be proposed from it. Raise it with the user in a turn of theirs.";
const said = (result: { message: string } | { refused: string }) => ("refused" in result ? result.refused : result.message);

export function setupTools(d: { improvements: Improvements; inspector: SetupInspector; projects?: ProjectInspector }, ctx: TurnContext): SetupTools {
  const submit = async (a: SetupArgs, replaces?: { id: number }) => {
    if (ctx.outsider) return OUTSIDER;
    const project = projectSubmissionOf(a);
    if (project) return "refused" in project ? project.refused : said(await d.improvements.submitProject(ctx.clot, project, undefined, replaces));
    await d.inspector.fresh(a.intent);
    return said(await d.improvements.submitSetup(ctx.clot, submissionOfSetup(a), undefined, replaces));
  };
  return {
    setupInspect: async (a) => {
      if (a.family === "project" && d.projects) return d.projects.inspect(ctx.clot, a, { ack: (...read) => d.projects!.acknowledge(ctx.clot, ...read) });
      await d.inspector.fresh(a);
      return d.inspector.inspect(ctx.clot, a);
    },
    setupPropose: (a) => submit(a),
    setupRevise: (a) => submit(a, { id: a.proposal }),
  };
}
