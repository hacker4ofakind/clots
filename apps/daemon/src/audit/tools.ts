import { splitCommandLine } from "../agent/command-check.js";
import { MEMORY_ROOT } from "../agent/container.js";
import type { FolderLocks, FolderState, MemoryFolders } from "../agent/memory-folder.js";
import type { GlobalMemory } from "../global-memory.js";
import { pastStartLimit } from "../improvements/memory.js";
import { isGlobalFile, LINK } from "../memory-index.js";
import { projectSubmissionOf, submissionOfSetup, type InspectArgs, type SetupArgs, type SetupInspector } from "../improvements/setup-tools.js";
import type { ProposalArgs } from "../improvements/tools.js";
import { submissionOf } from "../improvements/tools.js";
import type { Improvements, Guarded } from "../improvements/service.js";
import type { ProjectInspector } from "../improvements/project/inspector.js";
import type { ProjectRevision } from "../improvements/project/types.js";
import type { Proposal, ScopePlan, Variant } from "../improvements/types.js";
import { applyRules, callsOf } from "../permissions/gate.js";
import type { ResolvedRules } from "../permissions/rules.js";
import type { Store } from "../store.js";
import type { Claim, Inventory } from "./inventory.js";

/**
 * All a confined turn can do: read a snapshot of memory and guidance with a few commands that are parsed, never run; put
 * memory changes to the owner; and say what it reviewed. A discussion may only revise its own proposal and record why.
 */

/** Virtual path to text: what a turn may inspect, as it was when the turn was made. */
export type Snapshot = ReadonlyMap<string, string>;

export const GUIDANCE_ROOT = "/guidance";
export const memoryPath = (file: string): string => `${MEMORY_ROOT}/${file}`;

/**
 * Whether the permission rules let a session read a file as it could itself: with Read or Grep, or with `cat`, or with the
 * command it asks for. A rule that would ask counts as forbidding: there is no grant to read with.
 */
export function permitted(rules: ResolvedRules, path: string, command?: string): boolean {
  const o = { cwd: "/" };
  const calls = [
    ...callsOf("Read", { file_path: path }, o),
    ...callsOf("Grep", { path }, o),
    ...callsOf("Bash", { command: `cat ${path}` }, o),
    ...(command === undefined ? [] : callsOf("Bash", { command }, o)),
  ];
  return applyRules(rules, calls) === undefined;
}

const FORMS = "Refused: only `ls`, `cat FILE...`, `grep -F [-i] [-n] TEXT [FILE...]` and `wc -l [FILE...]`, over the memory folder and /guidance, with no pipes, redirection or other options.";

const absent = (command: string, path: string) => `${command}: ${path}: No such file.`;

/** Runs one of the simple forms over the snapshot. `allowed` says, file by file, what the rules let be read now. */
export function inspect(line: string, snapshot: Snapshot, allowed: (path: string, command: string) => boolean): string {
  const parsed = splitCommandLine(line.trim());
  if (typeof parsed === "string" || parsed.length !== 1) return FORMS;
  const [name, ...args] = parsed[0]!;
  const full = (arg: string) => (arg.startsWith("/") ? arg : memoryPath(arg));
  const readable = (path: string) => snapshot.has(path) && allowed(path, line.trim());
  const flags = args.filter((arg) => arg.startsWith("-") && arg !== "-");
  const rest = args.filter((arg) => !flags.includes(arg));
  const only = (pattern: RegExp) => flags.every((flag) => pattern.test(flag));
  const everything = () => [...snapshot.keys()].filter(readable).sort();

  if (name === "ls") {
    if (!only(/^-[1al]+$/)) return FORMS;
    return (rest.length === 0 ? [MEMORY_ROOT] : rest)
      .map((target) => {
        const folder = target.replace(/\/+$/, "");
        if (folder === MEMORY_ROOT || folder === GUIDANCE_ROOT) {
          return [...snapshot.keys()].filter((path) => path.startsWith(`${folder}/`) && readable(path)).map((path) => path.slice(folder.length + 1)).sort().join("\n");
        }
        return readable(full(target)) ? target : absent("ls", target);
      })
      .join("\n");
  }
  if (name === "cat") {
    if (flags.length > 0 || rest.length === 0) return FORMS;
    return rest.map((target) => (readable(full(target)) ? snapshot.get(full(target))! : absent("cat", target))).join("");
  }
  if (name === "grep") {
    if (!only(/^-[Finr]+$/) || rest.length === 0) return FORMS;
    const [text, ...targets] = rest;
    const has = (letter: string) => flags.some((flag) => flag.includes(letter));
    const fold = (value: string) => (has("i") ? value.toLowerCase() : value);
    const missing = targets.filter((target) => !readable(full(target))).map((target) => absent("grep", target));
    const found = (targets.length === 0 ? everything() : targets.map(full).filter(readable)).flatMap((path) =>
      snapshot
        .get(path)!
        .replace(/\n$/, "")
        .split("\n")
        .flatMap((content, i) => (fold(content).includes(fold(text!)) ? [`${path}:${has("n") ? `${i + 1}:` : ""}${content}`] : [])),
    );
    const out = [...missing, ...found].join("\n");
    return out === "" ? "(no matches)" : out;
  }
  if (name === "wc") {
    if (flags.length !== 1 || flags[0] !== "-l") return FORMS;
    const targets = rest.length === 0 ? everything() : rest;
    return targets.map((target) => (readable(full(target)) ? `${snapshot.get(full(target))!.split("\n").length - 1} ${full(target)}` : absent("wc", target))).join("\n");
  }
  return FORMS;
}

export interface ConfinedDeps {
  store: Store;
  improvements: Improvements;
  /** Looks at what can be changed besides memory, from what is cached; without it a review is of memory alone. */
  inspector?: SetupInspector;
  setupReadable?: (clot: string, plan: ScopePlan) => boolean;
  /** Looks at the project's own guidance on GitHub, for the review and what it proposes. */
  projects?: ProjectInspector;
  /** Whether the Clot may be told of a project change: the same test everywhere one is shown to a model. */
  projectReadable?: (clot: string, project: ProjectRevision) => boolean;
  /** Where an approved project change stands, in words. */
  projectStatus?: (p: Proposal) => string | undefined;
  /** Whether a project change takes an earlier one out of the project again. */
  projectUndoes?: (p: Proposal) => boolean;
  /** Whether a waiting note may still be given to the Clot. */
  deliverable?: (clot: string, note: { target: string; text: string }) => boolean;
  /** Whether everything a choice writes holds what it wrote. */
  inPlace?: (plan: ScopePlan) => Promise<boolean>;
  inventory: Inventory;
  /** The rules that bind the Clot, as they are now. */
  rules: (clot: string) => ResolvedRules;
}

export interface ConfinedContext {
  clot: string;
  mode: "audit" | "discussion";
  /** The handoff was called for by a turn an outsider's text started. */
  outsider: boolean;
  snapshot: Snapshot;
  claims: Claim[];
  /** Whether this attempt may still act: its turn is not over, stopped or replaced. */
  active: () => boolean;
  /** The proposal a discussion is about and the owner's message that opened it. */
  discussion?: { proposal: number; revision: number; messageId: string };
  /** The commit the project is looked at, so that a review reads one state of it. */
  project?: { sha: string };
}

export interface ConfinedTools {
  inspect(a: { command: string }): Promise<string>;
  memoryHistory(): Promise<string>;
  memoryRevise(a: ProposalArgs & { proposal: number }): Promise<string>;
  memoryPropose?: (a: ProposalArgs & { topic: string; evidence: string[] }) => Promise<string>;
  memoryReviewed?: (a: { item: string; revision: string }) => Promise<string>;
  memoryFeedback?: (a: { proposal: number; message: string; feedback: "explain" | "stop" | "resume" }) => Promise<string>;
  setupInspect?: (a: InspectArgs) => Promise<string>;
  setupPropose?: (a: SetupArgs) => Promise<string>;
  setupRevise?: (a: SetupArgs & { proposal: number }) => Promise<string>;
  /** Told of each result as it goes to the model, and whether it went whole. */
  delivered?: (result: string, whole: boolean) => void;
}

const ENDED = "Refused: this review has ended.";
const OUTSIDER = "Refused: this session was closing after an outsider's text, so nothing about memory can be proposed from it.";
const said = (result: { message: string } | { refused: string }) => ("refused" in result ? result.refused : result.message);

/** Whether the Clot's rules let a turn of it read the memory file now. */
export function memoryReadable(d: Pick<ConfinedDeps, "rules">, clot: string): (file: string) => boolean {
  return (file) => permitted(d.rules(clot), memoryPath(file));
}

/** Whether every file a proposal would touch can be read now: a file denied after its card was made stays out of what a model is given. */
export function proposalReadable(d: Pick<ConfinedDeps, "rules" | "setupReadable" | "projectReadable">, clot: string, p: { project?: ProjectRevision | null; variants: { file: string; moves?: { file: string } | null; restores?: { file: string } | null }[]; plans?: ScopePlan[] }): boolean {
  // A project change has neither variants nor plans, and "every one of none" would let it through.
  if (p.project) return d.projectReadable?.(clot, p.project) ?? false;
  const readable = memoryReadable(d, clot);
  return p.variants.every((v) => [v.file, v.moves?.file, v.restores?.file].every((file) => file === undefined || file === null || readable(file))) && (p.plans ?? []).every((plan) => d.setupReadable?.(clot, plan) ?? false);
}

export function confinedTools(d: ConfinedDeps, ctx: ConfinedContext): ConfinedTools {
  const readable = memoryReadable(d, ctx.clot);
  const guarded: Guarded = {
    readable,
    // Looked at again where the proposal is stored: the attempt, the rules and the text the model was shown.
    check: (variants: Variant[]) => {
      if (!ctx.active()) return ENDED;
      for (const variant of variants) {
        const files = [variant.file, variant.moves?.file, variant.restores?.file].filter((file) => file !== undefined);
        if (!files.every(readable)) return "Not proposed: that cannot be changed from here.";
        const shown = ctx.snapshot.get(memoryPath(variant.file));
        if (shown !== undefined && variant.kind !== "global" && variant.before !== null && variant.before !== shown) return "Not proposed: it changed since you read it. Leave it for another review.";
      }
      return undefined;
    },
  };
  const acting = async (run: () => Promise<string>) => (ctx.active() ? run() : ENDED);
  const tools: ConfinedTools = {
    inspect: (a) => acting(async () => inspect(a.command, ctx.snapshot, (path, command) => permitted(d.rules(ctx.clot), path, command))),
    memoryHistory: () => acting(async () => d.improvements.history(ctx.clot, readable)),
    memoryRevise: (a) =>
      acting(async () => {
        if (ctx.outsider) return OUTSIDER;
        if (ctx.discussion && a.proposal !== ctx.discussion.proposal) return "Refused: this discussion is about another proposal.";
        const revised = await d.improvements.revise(ctx.clot, a.proposal, { ...submissionOf(a), evidence: a.evidence }, guarded, ctx.discussion?.revision);
        // Which message made the revision is recorded with it, so a card replaced by anything else is never taken for this one's effect.
        if (ctx.discussion && !("refused" in revised)) d.store.setState(`discussion-revised:${ctx.discussion.messageId}`, "1");
        return said(revised);
      }),
  };
  const inspector = d.inspector;
  if (inspector) {
    const revise = (a: SetupArgs & { proposal: number }) =>
      acting(async () => {
        if (ctx.outsider) return OUTSIDER;
        if (ctx.discussion && a.proposal !== ctx.discussion.proposal) return "Refused: this discussion is about another proposal.";
        const project = projectSubmissionOf(a);
        if (project && "refused" in project) return project.refused;
        const revised = await (project ? d.improvements.submitProject.bind(d.improvements, ctx.clot, project) : d.improvements.submitSetup.bind(d.improvements, ctx.clot, submissionOfSetup(a)))(guarded, { id: a.proposal, ...(ctx.discussion ? { revision: ctx.discussion.revision } : {}) });
        if (ctx.discussion && !("refused" in revised)) d.store.setState(`discussion-revised:${ctx.discussion.messageId}`, "1");
        return said(revised);
      });
    tools.setupRevise = revise;
    if (ctx.mode === "audit") {
      // What is handed over in full is written down, so that a long file counts as read only once all of it was.
      // Only what reaches the model counts: a result cut to fit the budget is not read.
      const pages = new Map<string, () => void>();
      tools.delivered = (result, whole) => {
        const read = pages.get(result);
        pages.delete(result);
        if (whole) read?.();
      };
      tools.setupInspect = async (a) => {
        let read: (() => void) | undefined;
        if (a.family === "project" && d.projects) {
          const { projects } = d;
          const shown = await acting(() =>
            projects.inspect(ctx.clot, a, {
              ...(ctx.project && a.pull === undefined ? { pin: ctx.project } : {}),
              ack: (...part) => {
                read = () => projects.acknowledge(ctx.clot, ...part);
              },
            }),
          );
          // GitHub took its time: what arrives after the review ended is given to nobody.
          if (!ctx.active()) return ENDED;
          if (read) pages.set(shown, read);
          return shown;
        }
        const result = await acting(async () =>
          inspector.inspect(ctx.clot, a, (item, revision, from, to) => {
            read = () => void d.store.setup.acknowledge(ctx.clot, item, revision, from, to);
          }),
        );
        if (read) pages.set(result, read);
        return result;
      };
      tools.setupPropose = (a) =>
        acting(async () => {
          if (ctx.outsider) return OUTSIDER;
          const project = projectSubmissionOf(a);
          if (project) return "refused" in project ? project.refused : said(await d.improvements.submitProject(ctx.clot, project, guarded));
          return said(await d.improvements.submitSetup(ctx.clot, submissionOfSetup(a), guarded));
        });
    }
  }
  if (ctx.mode === "audit") {
    tools.memoryPropose = (a) => acting(async () => (ctx.outsider ? OUTSIDER : said(await d.improvements.submit(ctx.clot, { ...submissionOf(a), topic: a.topic, evidence: a.evidence }, guarded))));
    tools.memoryReviewed = (a) =>
      acting(async () => {
        const claim = ctx.claims.find((c) => c.claimId === a.item);
        const setup = claim?.family !== undefined;
        if (claim && setup && !d.inventory.wholeRead(ctx.clot, claim.file, claim.revision)) return "Refused: not all of it has been read yet. Read on; what was read is kept for the next review.";
        if (!claim || (!setup && !readable(claim.file)) || !d.inventory.complete(a.item, a.revision)) return "Refused: that is not an entry of this review, or not the revision you were given.";
        return "Noted.";
      });
  } else {
    tools.memoryFeedback = (a) =>
      acting(async () => {
        const discussion = ctx.discussion!;
        if (a.feedback !== "explain") return "Refused: the user says that in an ordinary chat message once the new session has started.";
        if (a.proposal !== discussion.proposal || a.message !== discussion.messageId) return "Refused: only about the proposal under discussion, with the id of the message you were just given.";
        return d.improvements.explain(ctx.clot, a.proposal, a.message, () => ctx.active());
      });
  }
  return tools;
}

/** What auditing needs of the daemon. */
export interface AuditSupport extends ConfinedDeps {
  /** What a turn of the Clot may inspect, as it is now. */
  snapshot: (clot: string) => Promise<Snapshot>;
  /** Whether a session of the Clot that starts now finds a memory file holding this text, listed where it reads it. Null: gone. */
  stored: (clot: string, file: string, text: string | null) => Promise<boolean>;
}

export interface SnapshotDeps {
  folders: MemoryFolders;
  locks: FolderLocks;
  memory: Pick<GlobalMemory, "effective">;
  /** The rules every session of the Clot is given, as one block; "" with none. */
  userRules: () => string;
  /** What else a turn may inspect under /guidance, by virtual path, from what the daemon holds: never a call to a service. */
  extra?: () => [string, string][];
}

/**
 * Whether the Clot's folder holds `text` under the file, with a line in MEMORY.md within what a session reads when it
 * starts; or for null, neither. False when the folder cannot be read: nothing is taken for saved then.
 */
export async function storedFor(d: Pick<SnapshotDeps, "folders" | "locks">, clot: string, file: string, text: string | null): Promise<boolean> {
  let folder: FolderState | undefined;
  try {
    folder = await d.locks.run(clot, () => d.folders.read(clot));
  } catch (error) {
    console.error(`[${clot}] reading its memory for the recap failed:`, error instanceof Error ? error.message : error);
    return false;
  }
  const index = folder?.index ?? "";
  const listed = [...index.matchAll(LINK)].some((match) => match[2] === file);
  if (text === null) return !folder?.files.has(file) && !listed;
  return folder?.files.get(file) === text && listed && !pastStartLimit(index, file);
}

/** The Clot's own memories and the shared ones in force for it, MEMORY.md and the user's rules. A folder that cannot be read gives none of its own. */
export async function takeSnapshot(d: SnapshotDeps, clot: string): Promise<Snapshot> {
  let folder: FolderState | undefined;
  try {
    folder = await d.locks.run(clot, () => d.folders.read(clot));
  } catch (error) {
    console.error(`[${clot}] reading its memory for the review failed:`, error instanceof Error ? error.message : error);
  }
  const snapshot = new Map<string, string>();
  // A shared memory is what is in force, never what a folder happens to hold under that name.
  for (const [file, text] of folder?.files ?? []) if (!isGlobalFile(file)) snapshot.set(memoryPath(file), text);
  for (const [file, text] of d.memory.effective(clot)) snapshot.set(memoryPath(file), text);
  if (folder?.index != null) snapshot.set(memoryPath("MEMORY.md"), folder.index);
  const rules = d.userRules();
  if (rules !== "") snapshot.set(`${GUIDANCE_ROOT}/user-rules.md`, rules);
  for (const [file, text] of d.extra?.() ?? []) snapshot.set(file, text);
  return snapshot;
}
