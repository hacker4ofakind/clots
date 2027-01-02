import { createHash } from "node:crypto";
import { labelOf } from "../clot-name.js";
import type { AskView } from "../asks.js";
import type { Store } from "../store.js";
import { memoryParts, type Intent, type MemoryEffects } from "./memory.js";
import { holdsSecret } from "./screen.js";
import { digest, SHARED_LAYER, type Refusal } from "./resources.js";
import { MAX_PLAN_BYTES, observationProblem, peerNotes, planIntent, reading, rebase, setupHeading, setupView, signature, strings, variantKeys, where, type SetupSubmission, type SetupSupport } from "./setup-proposals.js";
import { projectConsequence, projectHeading, projectView, type Projects } from "./project/proposals.js";
import { parseProjectIntent } from "./project/resources.js";
import { TERMINAL, type ProjectRevision } from "./project/types.js";
import type { DecisionScope, Delivery, Proposal, ProposalRef, Scope, ScopePlan, Variant } from "./types.js";

/**
 * The life of a memory proposal: what may be proposed, what the card shows, what the owner's choice does, what is kept of
 * it, and what a restart finishes. A proposal exists before anything is written; only the owner's choice on its card makes
 * it change anything.
 */

export interface Submission extends Intent {
  reason: string;
  /** IDs of the owner's messages this rests on. */
  evidence: string[];
  evidenceSummary: string;
  recommend: Scope;
  whyScope: string;
}

/** A change to the project's own guidance, as a Clot asks for it. */
export interface ProjectSubmission {
  topic: string;
  title: string;
  reason: string;
  evidence: string[];
  evidenceSummary: string;
  /** Why it belongs to the project, shown on the card. */
  why: string;
  project: unknown;
}

export type Decision = { action: "apply"; scope: DecisionScope } | { action: "deny" };

export type DecideResult =
  | { status: "applied"; outcome: string }
  | { status: "denied"; outcome: string }
  | { status: "stale"; outcome: string }
  | { status: "failed"; reason: string }
  | { status: "gone"; outcome: string }
  /** Approved, and waiting for a service to take it: not yet in place. */
  | { status: "waiting"; outcome: string };

export interface ImprovementsDeps {
  store: Store;
  effects: MemoryEffects;
  /** Every Clot the daemon runs. */
  clots: string[];
  now: () => number;
  /** Values of the daemon's own that must never be kept or shown. */
  secrets?: () => string[];
  /** What changes more than memory; without it only memory proposals are made. */
  setup?: SetupSupport;
  /** What changes a project's own guidance, and what sets the queue of approved ones going. */
  projects?: Projects;
  wake?: (repoId: string, target: string) => void;
  /** Resolves once what is being published for a branch this moment has been. */
  settled?: (repoId: string, target: string) => Promise<void>;
  /** Told which card an approved project change was confirmed on, so that the folded card can follow it. */
  receipt?: (ref: ProposalRef, askId: number) => void;
  /** Posts a line in a Clot's chat: a change that waited is in place. */
  say?: (clot: string, text: string) => Promise<void>;
  cards: {
    open(clot: string, ref: ProposalRef, summary: string): Promise<void>;
    withdraw(ref: ProposalRef, reason: string): Promise<void>;
    /** Posts the card of every open proposal ask that lost it. Returns the refs that have an open ask. */
    open_refs(): ProposalRef[];
    repost(): Promise<void>;
  };
}

/** How many proposals of one Clot may wait for the owner at once. */
export const MAX_PENDING = 5;
/** How many a Clot may make, revisions included, in an hour. */
export const MAX_PER_HOUR = 10;
const HOUR = 60 * 60_000;

const LIMITS = { title: 80, description: 200, text: 4000, reason: 600, evidenceSummary: 600, whyScope: 300, type: 20, file: 130 } as const;
const MAX_EVIDENCE = 10;

export const SECRET_REFUSAL = "Not proposed: part of it looks like a password, token or key, which is never kept in memory. Leave it out.";
const OBSERVATION = "obs:";

const normalise = (text: string) => text.toLowerCase().replace(/\s+/g, " ").replace(/[.!?\s]+$/g, "").trim();
const hashOf = (text: string) => createHash("sha256").update(normalise(text)).digest("hex").slice(0, 24);

/** What a choice is called on the card. */
export const scopeLabel = (scope: DecisionScope) => (scope === "clot" ? "Only this Clot" : scope === "all" ? "All Clots" : "Apply to this project");

/** The line a card folds into once answered. It names the memory, since a chat may hold several. */
export const appliedOutcome = (p: Proposal) => (p.project ? projectOutcome(p) : p.plans.length > 0 ? `${p.reverses !== null ? "Undone:" : p.action === "remove" ? "Removed" : "Changed"} “${p.text.title}” ${where(p)}.` : `${p.action === "remove" ? "Removed" : "Saved"} “${p.text.title}” for ${p.chosen === "all" ? "every Clot" : `${labelOf(p.clot)} only`}.`);
/** What a line calls a project's change; `Projects.named` knows more, where the one it takes back is an undo itself. */
const nameOf = (p: Proposal) => (p.project?.inverse && p.project.inverse.mode !== "cancel" ? `the undo of “${p.text.title}”` : `“${p.text.title}”`);
/** The same for a project: the yes is given, and what comes of it is told apart. */
export const projectOutcome = (p: Proposal, name = nameOf(p)) => (p.project!.inverse?.mode === "cancel" ? `Cancelled ${name} before it was published.` : `Approved ${name} for ${p.project!.binding.slug}, and queued it.`);
export const deniedOutcome = (p: Proposal, name = nameOf(p)) => (p.project?.inverse ? `Declined ${p.project.inverse.mode === "cancel" ? "cancelling " : ""}${name}. The change stays as it was.` : `Declined “${p.text.title}”. Nothing changed.`);
/** The same for a yes that came too late, saying what became of it since. */
export const staleOutcome = (p: Proposal, then: string) => `${p.action === "remove" ? "Not removed" : "Not saved"}: “${p.text.title}” changed since you saw this${then}`;

type Refused = { refused: string };
/** What the owner's words about a proposal can be. The last three are about a project's changes. */
export type FeedbackKind = "explain" | "stop" | "resume" | "retry" | "everyone_uses_clots" | "not_everyone_uses_clots";
const REPEATED = "Not recorded: that is the correction you were told to stop acting on, said again. Only the user saying you may suggest it again lifts the stop.";
/** What bounds a proposal made from a confined turn. */
export interface Guarded {
  /** Whether a memory file may be read for it. */
  readable(file: string): boolean;
  /** Asked where the proposal is stored, with the changes prepared: why it must not be, or undefined. */
  check(variants: Variant[]): string | undefined;
}
type Sources = Proposal["sources"];

export class Improvements {
  private chain: Promise<unknown> = Promise.resolve();
  /** The approved changes being made now, by proposal. */
  private writes = new Map<number, Promise<unknown>>();

  constructor(private d: ImprovementsDeps) {}

  /** Admissions run one at a time, so that two of the same cannot both get in. */
  private serial<T>(step: () => Promise<T>): Promise<T> {
    const result = this.chain.then(step);
    this.chain = result.catch(() => undefined);
    return result;
  }

  private get records() {
    return this.d.store.improvements;
  }

  private secret(...values: (string | null | undefined)[]): boolean {
    const known = this.d.secrets?.() ?? [];
    return values.some((value) => typeof value === "string" && holdsSecret(value, known));
  }

  private screened(variants: Variant[]): boolean {
    return !variants.some((v) => this.secret(v.before, v.after, v.moves?.before, v.restores?.text));
  }

  /** One of the owner's own messages in this Clot's chat: typed, not composed by a widget or given to the setup chat. */
  private ownerMessage(clot: string, id: string) {
    const m = this.d.store.conversation.get(id);
    return m && m.clot === clot && m.kind === "user" && m.data?.composed !== true && m.data?.setup !== true && m.text.trim() !== "" ? m : undefined;
  }

  /** The owner's messages a proposal cites, each thing said counted once: a repeat or a quote of another adds nothing. */
  private sources(clot: string, ids: string[]): Sources | Refused {
    const found: { id: string; text: string; at: number }[] = [];
    for (const id of new Set(ids)) {
      const m = this.ownerMessage(clot, id);
      if (!m) return { refused: "Not proposed: `evidence` must be the ids of the user's own messages, as memory_history lists them." };
      found.push({ id, text: normalise(m.text), at: m.createdAt });
    }
    found.sort((a, b) => a.at - b.at);
    const counted: typeof found = [];
    for (const m of found) if (!counted.some((other) => m.text === other.text || (other.text.length >= 12 && m.text.includes(other.text)))) counted.push(m);
    if (counted.length === 0) return { refused: "Not proposed: cite at least one of the user's own messages in `evidence`." };
    return counted.map((m) => ({ id: m.id, hash: hashOf(this.d.store.conversation.get(m.id)!.text) }));
  }

  private tooLong(s: Partial<Record<keyof typeof LIMITS, string | undefined>> & { evidence?: string[] }): string | undefined {
    for (const [field, max] of Object.entries(LIMITS)) {
      const value = s[field as keyof typeof LIMITS];
      if (value !== undefined && value.length > max) return `Not proposed: \`${field}\` is longer than ${max} characters.`;
    }
    return (s.evidence?.length ?? 0) > MAX_EVIDENCE ? `Not proposed: cite at most ${MAX_EVIDENCE} messages.` : undefined;
  }

  private capacity(clot: string, revising: boolean): string | undefined {
    if (!revising && this.records.where({ decision: "pending", clot }).length >= MAX_PENDING) return `Not proposed: ${MAX_PENDING} proposals already wait for the user. Try again once one is answered.`;
    if (this.records.createdSince(clot, this.d.now() - HOUR) >= MAX_PER_HOUR) return `Not proposed: you have made ${MAX_PER_HOUR} proposals in the last hour. Try again later.`;
    return undefined;
  }

  /** Why the owner's earlier no, or a reversal, still stands against a proposal about this topic. */
  private standing(clot: string, topic: string, action: "save" | "remove", sources: Sources, revising?: number): string | undefined {
    if (this.records.suppression(clot, topic)) return "Not proposed: the user asked you to stop suggesting anything about this. Only they can lift that.";
    // The proposal being revised is no earlier answer to itself.
    const earlier = this.records.ofTopic(clot, topic).filter((p) => !p.project && p.action === action && p.id !== revising);
    const said = new Set(earlier.flatMap((p) => p.sources.map((s) => s.hash)));
    const no = earlier.filter((p) => p.decision === "denied" || p.reversedBy !== null).map((p) => p.reversedAt ?? p.decidedAt ?? p.createdAt);
    if (no.length === 0) return undefined;
    const since = Math.max(...no);
    const fresh = sources.some((s) => !said.has(s.hash) && (this.d.store.conversation.get(s.id)?.createdAt ?? 0) > since);
    return fresh ? undefined : "Not proposed: the user turned this down. Propose it again only when they say something new about it after that.";
  }

  submit(clot: string, s: Submission, guard?: Guarded): Promise<{ ref: ProposalRef; message: string } | Refused> {
    return this.serial(async () => {
      const long = this.tooLong(s);
      if (long) return { refused: long };
      if (this.secret(s.topic, s.title, s.description, s.text, s.file, s.reason, s.evidenceSummary, s.whyScope, s.type)) return { refused: SECRET_REFUSAL };
      const sources = this.sources(clot, s.evidence);
      if ("refused" in sources) return sources;
      const prepared = await this.d.effects.prepare(clot, s, guard?.readable);
      // Looked at after the preparation: the user may have said no while it ran.
      const no = this.standing(clot, s.topic, s.action, sources);
      if (no) return { refused: no };
      if ("refused" in prepared) return { refused: `Not proposed: ${prepared.refused}` };
      if (!this.screened(prepared.variants)) return { refused: "Not proposed: the memory it would change holds what looks like a password, token or key. Tell the user, so that they can remove it." };

      const waiting = this.records.where({ decision: "pending", clot }).find((p) => !p.project && p.topic === s.topic && p.action === s.action);
      if (waiting) {
        const same = waiting.variants.length === prepared.variants.length && prepared.variants.every((v) => waiting.variants.some((w) => w.scope === v.scope && w.file === v.file && w.after === v.after));
        return same ? { ref: { id: waiting.id, revision: waiting.revision }, message: `Already with the user as proposal #${waiting.id}.` } : { refused: `Not proposed: proposal #${waiting.id} about this still waits for the user. Change it with memory_revise.` };
      }
      const full = this.capacity(clot, false);
      if (full) return { refused: full };

      // One transaction with the check, so that an attempt that ended during the preparation stores nothing.
      const stored = this.d.store.inTransaction(() => {
        const why = guard?.check(prepared.variants);
        if (why !== undefined) return why;
        const session = this.d.store.activeSession(clot);
        return this.records.create({ clot, sessionId: session?.id ?? "", topic: s.topic, action: s.action }, this.revision(s, prepared.title, sources, prepared.variants));
      });
      if (typeof stored === "string") return { refused: stored };
      const ref = stored;
      await this.card(ref);
      return { ref, message: `Put to the user as proposal #${ref.id}. Carry on; the answer reaches you with a later message.` };
    });
  }

  private revision(s: Submission, title: string, sources: Sources, variants: Variant[]) {
    return {
      text: { title, reason: s.reason, evidence: s.evidenceSummary, recommendedWhy: s.whyScope },
      recommended: s.recommend,
      sources,
      variants,
      createdAt: this.d.now(),
    };
  }

  /** A waiting proposal said again differently. The old card closes; the new one needs its own answer. */
  revise(clot: string, id: number, s: Omit<Submission, "evidence" | "topic"> & { evidence?: string[] }, guard?: Guarded, onlyRevision?: number): Promise<{ ref: ProposalRef; message: string } | Refused> {
    return this.serial(async () => {
      const p = this.records.latest(id);
      if (!p || p.clot !== clot) return { refused: `There is no memory proposal #${id} of yours.` };
      if (p.decision !== "pending") return { refused: `Proposal #${id} is not waiting for an answer any more.` };
      if (p.project || p.plans.length > 0) return { refused: `Proposal #${id} is not a memory: change it with setup_revise.` };
      if (p.reverses !== null) return { refused: `Proposal #${id} takes a change back: the user can only answer it.` };
      // A discussion revises the card the owner wrote about, never wording they have not seen.
      if (onlyRevision !== undefined && p.revision !== onlyRevision) return { refused: `Proposal #${id} is not the card the user wrote about any more.` };
      const long = this.tooLong(s);
      if (long) return { refused: long };
      if (this.secret(s.title, s.description, s.text, s.file, s.reason, s.evidenceSummary, s.whyScope, s.type)) return { refused: SECRET_REFUSAL };
      const sources = s.evidence === undefined || s.evidence.length === 0 ? p.sources : this.sources(clot, s.evidence);
      if ("refused" in sources) return sources;
      const full = this.capacity(clot, true);
      if (full) return { refused: full };
      const full_ = { ...s, topic: p.topic, evidence: sources.map((x) => x.id) };
      const prepared = await this.d.effects.prepare(clot, full_, guard?.readable);
      if ("refused" in prepared) return { refused: `Not proposed: ${prepared.refused}` };
      if (!this.screened(prepared.variants)) return { refused: SECRET_REFUSAL };
      const no = this.standing(clot, p.topic, s.action, sources, p.id);
      if (no) return { refused: no };
      const other = this.records.where({ decision: "pending", clot }).find((x) => !x.project && x.id !== p.id && x.topic === p.topic && x.action === s.action);
      if (other) return { refused: `Not proposed: proposal #${other.id} about this still waits for the user. Change that one instead.` };
      const stored = this.d.store.inTransaction(() => {
        const why = guard?.check(prepared.variants);
        if (why !== undefined) return why;
        return this.records.supersede(p, { ...this.revision(full_, prepared.title, sources, prepared.variants), action: s.action }, "pending");
      });
      if (typeof stored === "string") return { refused: stored };
      const ref = stored;
      if (!ref) return { refused: `Proposal #${id} is not waiting for an answer any more.` };
      await this.d.cards.withdraw(p, "replaced by a newer proposal");
      await this.card(ref);
      return { ref, message: `Proposal #${id} was replaced. The user has to answer the new card.` };
    });
  }

  private async card(ref: ProposalRef): Promise<void> {
    const p = this.records.get(ref);
    if (!p) return;
    await this.d.cards.open(p.clot, ref, this.heading(p)).catch((error) => console.error(`[${p.clot}] posting a memory proposal's card failed; it is posted again later:`, error instanceof Error ? error.message : error));
  }

  get(ref: ProposalRef): Proposal | undefined {
    return this.records.get(ref);
  }

  /** What a sentence calls a proposal. */
  named(p: Proposal): string {
    return this.d.projects?.named(p) ?? nameOf(p);
  }

  private heading(p: Proposal): string {
    if (p.project) {
      const of = this.d.projects?.original(p);
      return projectHeading(p, of && this.named(of));
    }
    if (p.plans.length > 0) return setupHeading(p);
    const v = p.variants[0];
    const verb = p.reverses !== null ? "Undo" : p.action === "remove" ? "Forget" : v?.before === null ? "Remember" : "Change what is remembered about";
    return `${verb} “${p.text.title}”?`;
  }

  /** What the card of a revision shows. A change that failed offers only the same choice again. */
  view(ref: ProposalRef): AskView {
    const p = this.records.get(ref);
    if (!p) return { heading: "A memory proposal", shortHeading: "A memory proposal", rows: [] };
    if (p.project) return this.d.projects ? projectView(this.d.projects, p, this.heading(p)) : { heading: this.heading(p), shortHeading: this.heading(p), rows: [] };
    if (p.plans.length > 0) return setupView(p, this.heading(p), this.secret(...strings(p.plans)));
    const offered = p.effect === "failed" && p.chosen ? p.variants.filter((v) => v.scope === p.chosen) : p.variants;
    const shown = offered.find((v) => v.scope === p.recommended) ?? offered[0]!;
    const words = (text: string | null) => (text === null ? "" : memoryParts(text).body);
    // What a choice's memory is listed as is its own: a Clot's copy and the shared memory can differ.
    const listed = (v: Variant) => {
      const { name, description } = memoryParts(v.after ?? v.before ?? "").front;
      const title = typeof name === "string" && name.trim() !== "" ? name : p.text.title;
      return typeof description === "string" ? `${title}: ${description}` : title;
    };
    return {
      heading: this.heading(p),
      shortHeading: this.heading(p),
      // The file is each choice's own: a Clot's copy and the shared memory are different files.
      rows: [{ label: "Listed as", value: listed(shown) }],
      body: words(shown.after),
      bodyProse: true,
      ...(shown.before === null ? {} : { previous: words(shown.before) }),
      ...(p.effect === "failed" ? { warning: `The last try failed: ${p.failure ?? "it could not be saved"}. Nothing changed.` } : {}),
      proposal: {
        id: p.id,
        title: p.text.title,
        revision: p.revision,
        reason: p.text.reason,
        // Kept when it is not among the choices: the card then recommends none, as the reason argues for that scope only.
        recommended: p.recommended,
        recommendedWhy: p.text.recommendedWhy,
        ...(p.action === "remove" ? { deny: "Nothing is removed, and this is not proposed again unless you ask." } : {}),
        choices: offered.map((v) => ({ scope: v.scope, label: scopeLabel(v.scope), consequence: v.consequence, file: v.file, listed: listed(v), body: words(v.after), ...(v.before === null ? {} : { previous: words(v.before) }) })),
      },
    };
  }

  /** Why a choice cannot be taken on this revision; undefined when it can. */
  refusal(ref: ProposalRef, d: Decision): string | undefined {
    const p = this.records.get(ref);
    if (!p || p.decision !== "pending" || this.records.latest(ref.id)?.revision !== ref.revision) return "This card is out of date.";
    if (d.action === "deny") return undefined;
    // Neither way round: a project's card takes no scope of this setup, and no other card takes a project's.
    if (p.project ? d.scope !== "project" : d.scope === "project") return "That choice is not offered for this.";
    if (p.project) return undefined;
    if (![...p.variants, ...p.plans].some((v) => v.scope === d.scope) || (p.effect === "failed" && p.chosen !== d.scope)) return "That choice is not offered for this.";
    return undefined;
  }

  /** The owner's answer to a card. */
  async decide(ref: ProposalRef, d: Decision): Promise<DecideResult> {
    if (this.refusal(ref, d) !== undefined) return { status: "gone", outcome: "This proposal was answered or replaced already." };
    const p = this.records.get(ref)!;
    if (d.action === "deny") {
      const done = this.d.store.inTransaction(() => {
        if (!this.records.deny(ref, this.d.now())) return false;
        this.d.store.journal.release(p.id);
        this.tellOrigin(p, p.project?.inverse ? `The user declined ${p.project.inverse.mode === "cancel" ? "cancelling " : ""}${this.named(p)} (proposal #${p.id}). The change stays as it was. Do not suggest it again unless they ask.` : p.project ? `The user declined your project proposal #${p.id} (“${p.text.title}”). Nothing was published. Do not suggest it again unless they say something new about it.` : `The user declined your memory proposal #${p.id} (“${p.text.title}”). Nothing changed. Do not suggest it again unless they say something new about it.`);
        return true;
      });
      return done ? { status: "denied", outcome: deniedOutcome(p, p.project ? this.named(p) : undefined) } : { status: "gone", outcome: "This proposal was answered already." };
    }
    if (p.project) return this.approveProject(ref, this.d.now());
    if (!this.records.approve(ref, d.scope, this.d.now())) return { status: "gone", outcome: "This proposal was answered already." };
    return this.carryOut(ref);
  }

  /**
   * The owner's yes to a project change, and its place in the queue, in one commit: nothing is asked of GitHub here, and
   * nothing is said to be published. Taking one out of the queue is decided here too, against whoever claims it.
   */
  async approveProject(ref: ProposalRef, now: number): Promise<DecideResult> {
    const p = this.records.get(ref)!;
    const project = p.project!;
    const { projects } = this.d.store;
    const gone: DecideResult = { status: "gone", outcome: "This proposal was answered already." };
    if (project.inverse?.mode === "cancel") {
      const done = this.d.store.inTransaction(() => {
        if (!this.records.approve(ref, "project", now)) return "gone";
        const original = this.records.get(project.inverse!.of);
        if (!projects.cancel(project.inverse!.of, now)) return "late";
        this.records.ended(project.inverse!.of, "cancelled");
        this.records.applied(ref, now);
        this.tellOrigin(p, `The user confirmed cancelling ${this.named(p)} (proposal #${original?.id ?? p.reverses}). Nothing of it was published.`);
        return "done";
      });
      if (done === "gone") return gone;
      if (done === "done") {
        this.d.wake?.(project.binding.repoId, project.binding.target);
        return { status: "applied", outcome: projectOutcome(p, this.named(p)) };
      }
      // It went out first: what can be done now is another change, for another yes.
      return this.replaceProject(ref, "its publication had already started when the user confirmed", { wait: true, late: true });
    }
    const queued = this.d.store.inTransaction(() => {
      if (!this.records.approve(ref, "project", now)) return false;
      projects.enqueue(ref, project, p.clot, now);
      this.tellOrigin(p, `Your project proposal #${p.id} (${this.named(p)}) was approved and is queued. ${project.inverse ? "Nothing of the undo" : "Nothing"} is published yet: you are told when it is.`);
      return true;
    });
    if (!queued) return gone;
    this.d.wake?.(project.binding.repoId, project.binding.target);
    return { status: "waiting", outcome: projectOutcome(p, this.named(p)) };
  }

  /**
   * An approved change that cannot go out as it was approved: it is prepared again on what is there now, for another yes on
   * a new card. Called by the coordinator, and never while anything of it may be on its way.
   */
  async replaceProject(ref: ProposalRef, why: string, o: { wait?: boolean; /** A cancellation that lost to the publication. */ late?: boolean } = {}): Promise<DecideResult> {
    const p = this.records.get(ref);
    if (!p?.project || p.decision !== "approved" || p.effect !== "applying") return { status: "gone", outcome: "This proposal was replaced already." };
    const next = p.project.inverse ? await this.inverseOf(p.clot, p.project.inverse.of, o.wait === true) : await this.d.projects!.plan(p.clot, p.project.intent, { refresh: true });
    const stored = "refused" in next ? undefined : this.storeProjectAgain(p, next, "stale");
    const not = o.late ? `Not cancelled: Clots had already started publishing ${this.named(p)} when you confirmed.` : `Not published: ${this.named(p)}: ${why}.`;
    if (!stored) {
      this.d.store.inTransaction(() => {
        this.records.ended(p, why);
        this.tellOrigin(p, `${o.late ? `The user confirmed cancelling ${this.named(p)} (proposal #${p.id}), but it was not cancelled` : `Your project proposal #${p.id} (${this.named(p)}) was approved, but is not published`}: ${why}${"refused" in next ? `, and it could not be prepared again (${next.refused})` : ""}. Look at the project as it is now before proposing it again.`);
      });
      return { status: "stale", outcome: o.late ? `${not} Ask the Clot if you still want it undone.` : not };
    }
    await this.card(stored);
    return { status: "stale", outcome: `${not} ${o.late ? "A new card shows what you can do now." : "A new card shows it as it is now."}` };
  }

  /** What takes a change back as things stand. `wait`: one being published this moment is waited for, which the coordinator itself never does. */
  private async inverseOf(clot: string, of: ProposalRef, wait: boolean): Promise<ProjectRevision | Refusal> {
    const original = this.records.get(of);
    if (!original?.project || !this.d.projects) return { refused: "it is gone" };
    let made = await this.d.projects.inverse(clot, original);
    if (made === "moving" && wait) {
      await this.d.settled?.(original.project.binding.repoId, original.project.binding.target);
      made = await this.d.projects.inverse(clot, original);
    }
    return made === "moving" ? { refused: "it is being published just now: ask again in a moment" } : made;
  }

  /** The reviewed reversal of a project change: only what was seen to be ours, and only as it stands now. */
  private async undoProject(p: Proposal, a: { evidence: string }): Promise<{ ref: ProposalRef; message: string } | Refused> {
    const clot = p.clot;
    if (p.decision !== "approved" || p.reversedBy !== null) return { refused: `Proposal #${p.id} was not approved, or was undone already, so there is nothing to undo.` };
    const m = this.ownerMessage(clot, a.evidence);
    if (!m || m.createdAt < (p.decidedAt ?? p.createdAt)) return { refused: "Not proposed: `evidence` must be the id of the user's request to undo it." };
    const back = await this.inverseOf(clot, p, true);
    return this.serial(async () => {
      const waiting = this.records.where({ decision: "pending", clot }).find((x) => x.reverses === p.id) ?? this.records.where({ decision: "approved", effect: "applying", clot }).find((x) => x.reverses === p.id);
      if (waiting) return { ref: waiting, message: waiting.decision === "pending" ? `Already with the user as proposal #${waiting.id}.` : `Already approved as proposal #${waiting.id}, and on its way.` };
      const turnedDown = this.records.where({ decision: "denied", clot }).filter((x) => x.reverses === p.id).map((x) => x.decidedAt ?? x.createdAt);
      if (turnedDown.length > 0 && m.createdAt <= Math.max(...turnedDown)) return { refused: "Not proposed: the user turned the undo down. Propose it again only when they ask for it again after that." };
      if ("refused" in back) return { refused: `Not proposed: ${back.refused}.` };
      if (!this.d.projects!.visible(clot, back)) return { refused: SECRET_REFUSAL };
      const ref = this.d.store.inTransaction(() => {
        const made = this.records.create(
          { clot, sessionId: this.d.store.activeSession(clot)?.id ?? "", topic: p.topic, action: p.action === "remove" ? "save" : "remove", reverses: p.id },
          { text: { title: p.text.title, reason: back.inverse!.mode === "cancel" ? "You asked me not to publish this after all." : "You asked me to undo this change.", evidence: "Asked in chat.", recommendedWhy: "It takes back what you approved, and nothing else." }, recommended: "project", sources: [{ id: m.id, hash: hashOf(m.text) }], variants: [], project: back, createdAt: this.d.now() },
        );
        this.d.store.projects.record(made, back, this.d.projects!.identity(back));
        return made;
      });
      await this.card(ref);
      return { ref, message: `The reversal is with the user as proposal #${ref.id}.` };
    });
  }

  /** What the owner said about a project change: to stop, to go on, to try again, or who its contributors are. */
  private projectFeedback(p: Proposal, m: { id: string; text: string; createdAt: number }, feedback: FeedbackKind): string {
    const { projects } = this.d.store;
    const { binding, patch } = p.project!;
    const now = this.d.now();
    if (feedback === "stop") {
      projects.suppress(binding.repoId, binding.target, patch.subjects, now);
      return "Noted: no Clot suggests anything more about this part of the project until the user says otherwise.";
    }
    if (feedback === "resume") {
      const stopped = projects.suppression(binding.repoId, binding.target, patch.subjects);
      if (!stopped || m.createdAt <= stopped.at) return "Not recorded: the user has to say so after they asked for no more suggestions.";
      if (this.repeats(m.text, projects.about(binding.repoId, binding.target, patch.subjects).flatMap((ref) => this.records.get(ref) ?? []))) return REPEATED;
      projects.rescind(binding.repoId, binding.target, patch.subjects);
      return "Noted: it may be suggested again, when there is something new to say about it.";
    }
    if (feedback === "retry") {
      const at = projects.latest(p.id);
      if (!at || m.createdAt < at.updatedAt) return "Not recorded: only what the user says after it stopped asks for another try.";
      if (TERMINAL.includes(at.phase)) return "It is over, so there is nothing to try again. Read the project as it is now and propose the change again, with this message as evidence.";
      if (!["declined", "expired", "blocked"].includes(at.phase)) return "It is on its way already.";
      // A copy from a backup cannot say what was decided since: GitHub is looked at first, and then a new card asks.
      if (at.reason === "restored") return "It is still being checked against GitHub, since Clots was restored from a backup. A new card comes if it is not published.";
      projects.forgetAnswers(at);
      projects.move(at, { phase: "queued", reason: null, retryAt: null, retries: 0 }, now);
      this.d.wake?.(binding.repoId, binding.target);
      return "Noted: it is tried again, under the same approval.";
    }
    const everyone = feedback === "everyone_uses_clots";
    if (everyone && !(/\bclots?\b/i.test(m.text) && /\b(all|every|everyone|everybody|each|only)\b/i.test(m.text))) return "Not recorded: the user has to say that every contributor uses Clots.";
    projects.setAllContributors(binding.repoId, everyone, now);
    this.d.wake?.(binding.repoId, binding.target);
    void this.refreshProjects(binding.repoId).catch((error) => console.error(`[${p.clot}] refreshing project cards failed:`, error instanceof Error ? error.message : error));
    return everyone ? "Noted: guidance for Clots needs no label in this project." : "Noted: guidance for Clots is labelled in this project from now on. Open cards are shown again, and what is there already is up for review.";
  }

  /** Whether words only say again what earlier proposals rested on. */
  private repeats(text: string, earlier: Proposal[]): boolean {
    const mine = normalise(text);
    return earlier.some((x) =>
      x.sources.some((s) => {
        const said = normalise(this.d.store.conversation.get(s.id)?.text ?? "");
        return said !== "" && (mine === said || (said.length >= 12 && mine.includes(said)) || (mine.length >= 12 && said.includes(mine)));
      }),
    );
  }

  /** The folded card of an approved project change shows where it stands from here on. */
  receipt(ref: ProposalRef, askId: number): void {
    if (this.records.get(ref)?.project) this.d.receipt?.(ref, askId);
  }

  private storeProjectAgain(p: Proposal, project: ProjectRevision, from: "pending" | "stale"): ProposalRef | undefined {
    return this.d.store.inTransaction(() => {
      const next = this.records.supersede(p, { text: p.text, recommended: "project", sources: p.sources, variants: [], project, createdAt: this.d.now(), daemon: true }, from);
      if (next) this.d.store.projects.record(next, project, this.d.projects!.identity(project));
      return next;
    });
  }

  /**
   * Cards still waiting that offer something that is not so any more (a policy, an audience, another Clot's repository):
   * each is replaced by one that shows it as it is, or taken back.
   */
  async refreshProjects(repoId?: string): Promise<void> {
    if (!this.d.projects) return;
    for (const p of this.records.where({ decision: "pending" })) {
      if (!p.project || p.project.inverse || (repoId !== undefined && p.project.binding.repoId !== repoId) || !this.d.clots.includes(p.clot)) continue;
      const next = await this.d.projects.plan(p.clot, p.project.intent, { refresh: true });
      if ("refused" in next) {
        // GitHub not answering says nothing about the card.
        if (next.refused.startsWith("GitHub could not be read")) continue;
        if (this.records.withdraw(p)) await this.d.cards.withdraw(p, "it cannot be made any more");
        continue;
      }
      if (next.offer.fingerprint === p.project.offer.fingerprint && this.d.projects.identity(next) === this.d.projects.identity(p.project)) continue;
      const stored = this.storeProjectAgain(p, next, "pending");
      if (!stored) continue;
      await this.d.cards.withdraw(p, "what it offers has changed");
      await this.card(stored);
    }
  }

  /** What stands against a project change, whichever Clot was told so: the owner's stop, or a no with nothing new said since. */
  private projectStanding(project: ProjectRevision, sources: Sources, revising?: number): string | undefined {
    const { projects } = this.d.store;
    const { repoId, target } = project.binding;
    if (projects.suppression(repoId, target, project.patch.subjects)) return "Not proposed: the user asked for no more suggestions about this part of the project. Only they can lift that.";
    const earlier = projects.about(repoId, target, project.patch.subjects).filter((ref) => ref.id !== revising).flatMap((ref) => this.records.get(ref) ?? []);
    const said = new Set(earlier.flatMap((p) => p.sources.map((s) => s.hash)));
    const no = earlier.filter((p) => p.decision === "denied" || p.reversedBy !== null).map((p) => p.reversedAt ?? p.decidedAt ?? p.createdAt);
    if (no.length === 0) return undefined;
    const since = Math.max(...no);
    return sources.some((s) => !said.has(s.hash) && (this.d.store.conversation.get(s.id)?.createdAt ?? 0) > since) ? undefined : "Not proposed: the user turned this down for the project. Propose it again only when they say something new about it after that.";
  }

  /** A change to the project's own guidance, put to the owner. GitHub is read before the admissions' queue, never in it. */
  async submitProject(clot: string, s: ProjectSubmission, guard?: Guarded, replaces?: { id: number; revision?: number }): Promise<{ ref: ProposalRef; message: string } | Refused> {
    const support = this.d.projects;
    if (!support) return { refused: "Not proposed: no project can be changed here." };
    const waits = (): Proposal | Refused | undefined => {
      if (replaces === undefined) return undefined;
      const p = this.records.latest(replaces.id);
      if (!p || p.clot !== clot || !p.project) return { refused: `There is no project proposal #${replaces.id} of yours.` };
      if (p.decision !== "pending") return { refused: `Proposal #${p.id} is not waiting for an answer any more.` };
      if (p.reverses !== null) return { refused: `Proposal #${p.id} takes a change back: the user can only answer it.` };
      if (replaces.revision !== undefined && p.revision !== replaces.revision) return { refused: `Proposal #${p.id} is not the card the user wrote about any more.` };
      return p;
    };
    const before = waits();
    if (before && "refused" in before) return before;
    if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(before?.topic ?? s.topic)) return { refused: "Not proposed: the topic must be a short name in lowercase letters, digits and hyphens." };
    const long = this.tooLong({ title: s.title, reason: s.reason, evidenceSummary: s.evidenceSummary, whyScope: s.why, evidence: s.evidence });
    if (long) return { refused: long };
    if (this.secret(s.topic, ...strings([s.title, s.reason, s.evidenceSummary, s.why, s.project]))) return { refused: SECRET_REFUSAL };
    const parsed = parseProjectIntent(s.project);
    if ("refused" in parsed) return { refused: `Not proposed: ${parsed.refused}` };
    const ended = guard?.check([]);
    if (ended !== undefined) return { refused: ended };
    const made = await support.plan(clot, parsed.intent);
    return this.serial(async () => {
      const p = waits();
      if (p && "refused" in p) return p;
      const sources = p && s.evidence.length === 0 ? p.sources : this.sources(clot, s.evidence);
      if ("refused" in sources) return sources;
      if ("refused" in made) return { refused: `Not proposed: ${made.refused.replace(/\.$/, "")}.` };
      const no = this.projectStanding(made, sources, p?.id);
      if (no) return { refused: no };
      const identity = support.identity(made);
      const action = made.patch.files.every((f) => f.after === null) ? ("remove" as const) : ("save" as const);
      const revision = { text: { title: s.title, reason: s.reason, evidence: s.evidenceSummary, recommendedWhy: s.why }, recommended: "project" as const, sources, variants: [], project: made, createdAt: this.d.now() };
      const stored = this.d.store.inTransaction((): ProposalRef | string | undefined => {
        const why = guard?.check([]);
        if (why !== undefined) return why;
        // Read again here: what was planned may be said, shown or waiting elsewhere by now.
        if (!support.visible(clot, made)) return "Not proposed: part of it cannot be shown under your permission rules.";
        const same = this.d.store.projects.equivalent(identity, p?.id);
        if (same) return same.clot === clot ? `Already with the user as proposal #${same.id}.` : "Not proposed: another Clot has the same change with the user, or on its way.";
        const full = this.capacity(clot, p !== undefined);
        if (full) return full;
        const ref = p ? this.records.supersede(p, { ...revision, action }, "pending") : this.records.create({ clot, sessionId: this.d.store.activeSession(clot)?.id ?? "", topic: s.topic, action }, revision);
        if (ref) this.d.store.projects.record(ref, made, identity);
        return ref;
      });
      if (typeof stored === "string") return { refused: stored };
      if (!stored) return { refused: "Not proposed: that card was answered meanwhile." };
      if (p) await this.d.cards.withdraw(p, "replaced by a newer proposal");
      await this.card(stored);
      return { ref: stored, message: p ? `Proposal #${p.id} was replaced. The user has to answer the new card.` : `Put to the user as proposal #${stored.id}. Carry on; the answer reaches you with a later message.` };
    });
  }

  /** Resolves once none of these proposals' changes is being made; undefined when none is now. */
  writing(ids: number[]): Promise<unknown> | undefined {
    const now = ids.map((id) => this.writes.get(id)).filter((write) => write !== undefined);
    return now.length === 0 ? undefined : Promise.allSettled(now);
  }

  /** Makes an approved revision's change, or finishes one a stop caught: what the effect finds done already is not done again. */
  carryOut(ref: ProposalRef): Promise<DecideResult> {
    const write = this.apply(ref);
    this.writes.set(ref.id, write);
    void write.catch(() => undefined).finally(() => this.writes.get(ref.id) === write && this.writes.delete(ref.id));
    return write;
  }

  private async apply(ref: ProposalRef): Promise<DecideResult> {
    const p = this.records.get(ref)!;
    if (p.plans.length > 0) return this.make(p);
    const made = p.variants.find((v) => v.scope === p.chosen);
    // A change across formats that holds one of these files goes first.
    if (made && this.d.store.journal.claim(p.id, variantKeys(p.clot, made)) !== undefined) {
      const reason = "another approved change to the same thing is still being made";
      this.recordResult(p, { status: "failed", reason });
      return { status: "failed", reason };
    }
    const result = await this.d.effects.apply(p, () => this.recordResult(p, { status: "applied" }));
    this.d.store.journal.release(p.id);
    if (result.status === "failed") {
      this.recordResult(p, result);
      return { status: "failed", reason: result.reason };
    }
    if (result.status === "stale") return this.replace(p);
    await this.retireDuplicates(p);
    return { status: "applied", outcome: appliedOutcome(p) };
  }

  /**
   * Records how an approved revision's effect ended. Store writes only: for one applied, in the effect's transaction, with
   * the note that tells the Clot that proposed it. A failed one waits for the owner again, for the same choice.
   */
  recordResult(ref: ProposalRef, result: { status: "applied" } | { status: "failed"; reason: string }): void {
    const p = this.records.get(ref)!;
    this.d.store.inTransaction(() => {
      if (result.status === "failed") {
        this.records.failed(ref, result.reason);
        this.tellOrigin(p, `Your memory proposal #${p.id} (“${p.text.title}”) was approved but could not be saved: ${result.reason}. It waits for the user again.`);
        return;
      }
      this.records.applied(p, this.d.now());
      const where = p.chosen === "all" ? "for every Clot" : "for you only";
      this.tellOrigin(p, `Your memory proposal #${p.id} (“${p.text.title}”) was approved and is in place ${where}.`);
    });
  }

  /** Makes a change that is more than memory, or finishes it. */
  private async make(p: Proposal): Promise<DecideResult> {
    const setup = this.d.setup;
    const plan = p.plans.find((x) => x.scope === p.chosen);
    if (!setup || !plan) return { status: "failed", reason: "that choice cannot be made any more" };
    // Nothing is judged against a catalog that is not read yet: `resume` takes it up again.
    if (setup.ready?.(plan) === false) return { status: "waiting", outcome: `Approved “${p.text.title}”. It is made once the connected services are read.` };
    if (!setup.readable(p.clot, plan)) {
      const reason = "a permission rule refuses it now";
      this.recordResult(p, { status: "failed", reason });
      return { status: "failed", reason };
    }
    const result = await setup.coordinator.run(p, p.clot, plan, () => this.finalise(p, plan));
    if (result.status === "applied") {
      await this.retireDuplicates(p);
      return { status: "applied", outcome: appliedOutcome(p) };
    }
    if (result.status === "waiting") return { status: "waiting", outcome: `Approved “${p.text.title}”. ${result.note}` };
    if (result.status === "stale") return this.prepareAgain(p, plan);
    if (result.changed) {
      const states = this.d.store.journal.states(p);
      const next = await rebase(setup, plan, (i) => states.get(i) === "verified");
      if (!this.secret(...strings(next))) {
        const ref = this.d.store.inTransaction(() => {
          const made = this.records.supersede(p, { text: p.text, recommended: p.recommended, sources: p.sources, variants: [], plans: [next], intent: p.intent, createdAt: this.d.now() }, "stale");
          if (made) this.d.store.journal.carry(made, next.scope, states);
          return made;
        });
        if (ref) await this.card(ref);
        return { status: "stale", outcome: staleOutcome(p, " partway. A new card shows what is left as it is now.") };
      }
    }
    this.recordResult(p, { status: "failed", reason: result.reason });
    return { status: "failed", reason: result.reason };
  }

  /** The end of a change across formats: what it was, what the Clot is told and what the others are, in one commit. */
  private finalise(p: Proposal, plan: ScopePlan): void {
    this.d.store.inTransaction(() => {
      this.records.applied(p, this.d.now());
      const mine = plan.steps.filter((s) => s.key.layer === p.clot || s.key.layer === SHARED_LAYER);
      const textOf = (clot: string) => (id: string) => this.d.setup!.guidanceText(clot, id);
      this.tellOrigin(p, `Your proposal #${p.id} (“${p.text.title}”) was approved and is in place ${where(p)}.${reading(mine, textOf(p.clot))}`);
      for (const other of this.d.clots) {
        if (other === p.clot || !this.d.setup!.readable(other, plan)) continue;
        for (const note of peerNotes(p, plan, textOf(other))) {
          // The change that replaces an earlier one of the same thing carries the same target but for its proposal.
          const resource = note.target.slice(note.target.indexOf(":", "setup:".length) + 1);
          this.records.queue(other, `setup:${resource}`, this.d.store.nextCounter("proposal-transition"), note.text);
        }
      }
    });
  }

  /** What a change rested on moved: it is shown again as it would be made now, for another yes. */
  private async prepareAgain(p: Proposal, was: ScopePlan): Promise<DecideResult> {
    const setup = this.d.setup!;
    let plans: ScopePlan[] = [];
    if (p.reverses !== null) {
      const original = this.records.latest(p.reverses);
      const made = original?.plans.find((x) => x.scope === original.chosen);
      const back = made ? await setup.planner.reverse(made) : { refused: "gone" };
      if (!("refused" in back)) plans = [back];
    } else {
      const again = await planIntent(setup, p.clot, p.intent);
      if (!("refused" in again)) plans = again.plans.some((x) => x.scope === was.scope) ? again.plans : [];
    }
    if (plans.length === 0 || this.secret(...strings(plans))) {
      this.d.store.inTransaction(() => {
        this.records.failed(p, "what it would change is different now");
        this.records.withdraw(p);
        this.tellOrigin(p, `Your proposal #${p.id} (“${p.text.title}”) was approved, but what it would change is different now, and nothing was left to change.`);
      });
      return { status: "stale", outcome: staleOutcome(p, ", and there is nothing left to change.") };
    }
    const next = this.records.supersede(p, { text: p.text, recommended: p.recommended, sources: p.sources, variants: [], plans, intent: p.intent, createdAt: this.d.now() }, "stale");
    if (next) await this.card(next);
    return { status: "stale", outcome: staleOutcome(p, ". A new card shows it as it is now.") };
  }

  /** What the owner's messages or, for upkeep, the daemon's own observations a setup proposal rests on. */
  private grounds(clot: string, ids: string[], intent: unknown): Sources | Refused {
    const observed = ids.filter((id) => id.startsWith(OBSERVATION));
    if (observed.length === 0) return this.sources(clot, ids);
    for (const id of observed) {
      const problem = observationProblem(this.d.store, this.d.setup!, clot, id, intent);
      if (problem !== undefined) return { refused: `Not proposed: ${problem}.` };
    }
    const said = ids.filter((id) => !id.startsWith(OBSERVATION));
    const owner = said.length === 0 ? [] : this.sources(clot, said);
    if ("refused" in owner) return owner;
    return [...owner, ...observed.map((id) => ({ id, hash: hashOf(id) }))];
  }

  /** A change to guidance, skills, rules, subscriptions or memory across them, put to the owner. `replaces` revises one that waits. */
  submitSetup(clot: string, s: SetupSubmission, guard?: Guarded, replaces?: { id: number; revision?: number }): Promise<{ ref: ProposalRef; message: string } | Refused> {
    return this.serial(async () => {
      const setup = this.d.setup;
      if (!setup) return { refused: "Not proposed: only memory can be changed here." };
      const p = replaces === undefined ? undefined : this.records.latest(replaces.id);
      if (replaces !== undefined) {
        if (!p || p.clot !== clot || p.project || p.plans.length === 0) return { refused: `There is no setup proposal #${replaces.id} of yours.` };
        if (p.decision !== "pending") return { refused: `Proposal #${p.id} is not waiting for an answer any more.` };
        if (p.reverses !== null) return { refused: `Proposal #${p.id} takes a change back: the user can only answer it.` };
        if (this.d.store.journal.started(p.id)) return { refused: `Part of proposal #${p.id} is made already: its card can only be answered.` };
        if (replaces.revision !== undefined && p.revision !== replaces.revision) return { refused: `Proposal #${p.id} is not the card the user wrote about any more.` };
      }
      const topic = p?.topic ?? s.topic;
      if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(topic)) return { refused: "Not proposed: the topic must be a short name in lowercase letters, digits and hyphens." };
      const long = this.tooLong({ title: s.title, reason: s.reason, evidenceSummary: s.evidenceSummary, whyScope: s.whyScope, evidence: s.evidence });
      if (long) return { refused: long };
      if (this.secret(topic, ...strings([s.title, s.reason, s.evidenceSummary, s.whyScope, s.intent]))) return { refused: SECRET_REFUSAL };
      const sources = p && s.evidence.length === 0 ? p.sources : this.grounds(clot, s.evidence, s.intent);
      if ("refused" in sources) return sources;
      // What was carried over from the earlier card must still hold for what the new one changes.
      for (const { id } of p && s.evidence.length === 0 ? p.sources : []) {
        const problem = id.startsWith(OBSERVATION) ? observationProblem(this.d.store, setup, clot, id, s.intent) : undefined;
        if (problem !== undefined) return { refused: `Not proposed: ${problem}.` };
      }
      const made = await planIntent(setup, clot, s.intent);
      const no = this.standing(clot, topic, "refused" in made ? "save" : made.action, sources, p?.id);
      if (no) return { refused: no };
      if ("refused" in made) return { refused: `Not proposed: ${made.refused.replace(/\.$/, "")}.` };
      const { plans, action, intent } = made;
      if (this.secret(...strings(plans))) return { refused: "Not proposed: what it would change holds what looks like a password, token or key. Tell the user, so that they can remove it." };
      if (Buffer.byteLength(JSON.stringify(plans)) > MAX_PLAN_BYTES) return { refused: "Not proposed: the whole change is too large to show in full. Split it into smaller ones." };
      const others = this.records.where({ decision: "pending" }).filter((x) => x.id !== p?.id && x.plans.length > 0);
      const same = others.find((x) => x.clot === clot && signature(x.plans) === signature(plans));
      if (same) return { ref: { id: same.id, revision: same.revision }, message: `Already with the user as proposal #${same.id}.` };
      if (others.some((x) => x.clot === clot && x.topic === topic && x.action === action)) return { refused: "Not proposed: a proposal about this still waits for the user. Change it with setup_revise." };
      const shared = plans.some((x) => x.scope === "all") ? signature(plans, "all") : undefined;
      if (shared !== undefined && others.some((x) => x.plans.some((y) => y.scope === "all") && signature(x.plans, "all") === shared)) return { refused: "Not proposed: the same change for every Clot already waits for the user." };
      const full = this.capacity(clot, p !== undefined);
      if (full) return { refused: full };
      const revision = {
        text: { title: s.title, reason: s.reason, evidence: s.evidenceSummary, recommendedWhy: s.whyScope },
        recommended: s.recommend,
        sources,
        variants: [],
        plans,
        intent,
        createdAt: this.d.now(),
      };
      const stored = this.d.store.inTransaction(() => {
        const why = guard?.check([]);
        if (why !== undefined) return why;
        if (p) return this.records.supersede(p, { ...revision, action }, "pending");
        return this.records.create({ clot, sessionId: this.d.store.activeSession(clot)?.id ?? "", topic, action }, revision);
      });
      if (typeof stored === "string") return { refused: stored };
      if (!stored) return { refused: "Not proposed: that card was answered meanwhile." };
      if (p) await this.d.cards.withdraw(p, "replaced by a newer proposal");
      await this.card(stored);
      return { ref: stored, message: p ? `Proposal #${p.id} was replaced. The user has to answer the new card.` : `Put to the user as proposal #${stored.id}. Carry on; the answer reaches you with a later message.` };
    });
  }

  /** Changes waiting on a service: looked at again, and finished once it has taken them. */
  async resume(): Promise<void> {
    for (const p of this.records.where({ decision: "approved", effect: "applying" })) {
      if (p.project || p.plans.length === 0 || !this.d.clots.includes(p.clot) || this.writes.has(p.id)) continue;
      const done = await this.carryOut(p).catch((error) => void console.error(`[${p.clot}] finishing a change failed:`, error instanceof Error ? error.message : error));
      // The card was answered long ago, so the chat is told where it stands now.
      if (done?.status === "applied") await this.d.say?.(p.clot, `“${p.text.title}” is in place now.`).catch(() => undefined);
    }
  }

  /** What the Clot that made a proposal is told with its next input, recorded in the transaction of the change. */
  private tellOrigin(p: Proposal, text: string): void {
    this.records.queueOrigin(p.clot, p.id, p.revision, this.d.store.nextCounter("proposal-transition"), text);
  }

  /** The target changed under the owner's yes: the change is shown again against what is there now. */
  private async replace(p: Proposal): Promise<DecideResult> {
    const variants = await this.d.effects.refresh(p.clot, p.variants).catch(() => undefined);
    if (variants === undefined) {
      const reason = `${labelOf(p.clot)}'s memory folder could not be read`;
      this.recordResult(p, { status: "failed", reason });
      return { status: "failed", reason };
    }
    if (variants.length === 0 || !this.screened(variants)) {
      this.d.store.inTransaction(() => {
        this.records.failed(p, "what it would change is different now");
        this.records.withdraw(p);
        this.tellOrigin(p, `Your memory proposal #${p.id} (“${p.text.title}”) was approved, but what it would change is different now, and nothing was left to change.`);
      });
      return { status: "stale", outcome: staleOutcome(p, ", and there is nothing left to change.") };
    }
    const next = this.records.supersede(p, { text: p.text, recommended: p.recommended, sources: p.sources, variants, createdAt: this.d.now() }, "stale");
    if (next) await this.card(next);
    return { status: "stale", outcome: staleOutcome(p, ". A new card shows it as it is now.") };
  }

  /**
   * After a change for every Clot, other Clots' waiting proposals of the same change keep only what would still change
   * something of their own, on a new card; with nothing left, their card goes.
   */
  private async retireDuplicates(done: Proposal): Promise<void> {
    if (done.chosen !== "all") return;
    if (done.plans.length > 0) {
      const made = signature(done.plans, "all");
      for (const other of this.records.where({ decision: "pending" })) {
        if (other.id !== done.id && other.plans.some((x) => x.scope === "all") && signature(other.plans, "all") === made && this.records.withdraw(other)) await this.d.cards.withdraw(other, "it is in place for every Clot already");
      }
      return;
    }
    const made = done.variants.find((v) => v.scope === "all")!;
    for (const other of this.records.where({ decision: "pending" })) {
      if (other.id === done.id || other.project || other.plans.length > 0) continue;
      const same = other.variants.find((v) => v.scope === "all" && v.file === made.file && v.after === made.after);
      if (!same) continue;
      const left = await this.d.effects.refresh(other.clot, other.variants.filter((v) => v !== same)).catch(() => undefined);
      if (left === undefined) continue;
      if (left.length === 0 || !this.screened(left)) {
        if (this.records.withdraw(other)) await this.d.cards.withdraw(other, "it is in place for every Clot already");
        continue;
      }
      const next = this.records.supersede(other, { text: other.text, recommended: other.recommended, sources: other.sources, variants: left, createdAt: this.d.now(), daemon: true }, "pending");
      if (!next) continue;
      await this.d.cards.withdraw(other, "it is in place for every Clot already, so only your own version is left to choose");
      await this.card(next);
    }
  }

  /** A card taken back without an answer (a rewind): nothing is denied, and the same can be proposed again. */
  retire(ref: ProposalRef): void {
    if (this.records.withdraw(ref)) this.d.store.journal.release(ref.id);
  }

  /** The notes waiting to reach a Clot's next eligible input. */
  pendingDeliveries(clot: string): Delivery[] {
    return this.records.pending(clot);
  }

  /** Records why the owner is unsure or wants it otherwise, from a discussion of a card that still waits. */
  explain(clot: string, id: number, messageId: string, active: () => boolean): string {
    const p = this.records.latest(id);
    const m = this.ownerMessage(clot, messageId);
    if (!p || p.clot !== clot || !m || m.createdAt < p.createdAt) return "Not recorded: only what the user just said about this proposal.";
    if (this.secret(m.text)) return SECRET_REFUSAL;
    return this.d.store.inTransaction(() => {
      if (!active()) return "Refused: this review has ended.";
      this.records.feedback(p, m.text.slice(0, 500));
      return "Noted with the proposal.";
    });
  }

  /** What the Clot is told of its earlier proposals and the owner's recent words. `readable` leaves out what may not be read. */
  history(clot: string, readable: (file: string) => boolean = () => true): string {
    const day = (at: number) => new Date(at).toISOString().slice(0, 10);
    const visible = (p: Proposal) =>
      (!p.project || (this.d.projects?.visible(clot, p.project) ?? false)) &&
      p.variants.every((v) => [v.file, v.moves?.file, v.restores?.file].every((file) => file === undefined || readable(file))) && p.plans.every((plan) => this.d.setup?.readable(clot, plan) ?? false);
    const proposals = this.records.recent(clot, 20).filter(visible).map((p) => {
      const where = p.chosen === "all" ? "for every Clot" : "for this Clot only";
      const published = p.project ? this.d.projects?.status(p) : undefined;
      const made = p.variants.find((v) => v.scope === p.chosen);
      // Saved and copied are apart: a Clot whose folder cannot be written yet has it before its next turn.
      const behind = p.effect === "applied" && made ? this.d.clots.filter((c) => this.d.store.memoryRestores(c).includes(made.file)) : [];
      const state =
        p.decision === "pending"
          ? p.effect === "failed"
            ? "approved but could not be saved; waiting for the user again"
            : "waiting for the user"
          : p.decision === "denied"
            ? `declined${p.feedback ? `, because: ${p.feedback}` : ""}`
            : published
              ? `${published.text}${published.pull ? ` (${published.pull.url})` : ""}`
              : p.decision === "approved"
                ? p.effect === "applied"
                  ? `applied ${where}${p.reversedBy !== null ? ", undone since" : ""}${behind.length > 0 ? `, not yet copied into ${behind.map(labelOf).join(" and ")}` : ""}`
                  : `approved ${where}, being saved`
                : "withdrawn without an answer";
      return `- #${p.id} “${p.text.title}” (topic ${p.topic}, ${p.action}), ${day(p.createdAt)}: ${state}. Because: ${p.text.reason}`;
    });
    const stopped = this.records.suppressions(clot).map((s) => `- ${s.topic} (since ${day(s.at)})`);
    const messages = this.d.store.conversation
      .fromSeq(clot, 0)
      // One that waits for a turn of its own is left out: the turn that runs now would answer it, and its own would again.
      .filter((m) => m.kind === "user" && this.ownerMessage(clot, m.id) && this.d.store.inboxStatus(m.id) !== "pending")
      .slice(-20)
      .map((m) => `- ${m.id}: ${this.secret(m.text) ? "(holds what looks like a credential)" : JSON.stringify(m.text.length > 200 ? `${m.text.slice(0, 200)}…` : m.text)}`);
    return [
      proposals.length === 0 ? "You have made no proposals yet." : `Your proposals, newest first:\n${proposals.join("\n")}`,
      stopped.length === 0 ? "" : `The user asked you to stop suggesting anything about:\n${stopped.join("\n")}`,
      messages.length === 0 ? "" : `The user's recent messages (cite these ids as evidence):\n${messages.join("\n")}`,
    ]
      .filter((part) => part !== "")
      .join("\n\n");
  }

  /** What the owner said about a proposal: why they said no, to stop suggesting it, or that it may be suggested again. */
  feedback(clot: string, a: { proposal: number; message: string; feedback: FeedbackKind }): string {
    const p = this.records.latest(a.proposal);
    if (!p || p.clot !== clot) return `There is no memory proposal #${a.proposal} of yours.`;
    const m = this.ownerMessage(clot, a.message);
    if (!m || m.createdAt < p.createdAt) return "Not recorded: `message` must be the id of what the user said about it, after it was proposed.";
    if (a.feedback === "explain") {
      if (p.decision !== "denied") return "Not recorded: only a declined proposal takes an explanation.";
      if (this.secret(m.text)) return SECRET_REFUSAL;
      this.records.feedback(p, m.text.slice(0, 500));
      return "Noted with the proposal.";
    }
    if (p.project) return this.projectFeedback(p, m, a.feedback);
    if (a.feedback !== "stop" && a.feedback !== "resume") return "Not recorded: that is only for a change to a project.";
    if (a.feedback === "stop") {
      this.records.suppress(clot, p.topic, m.id, this.d.now());
      return `Noted: nothing more about ${p.topic} will be suggested until the user says otherwise.`;
    }
    const stopped = this.records.suppression(clot, p.topic);
    if (!stopped || m.createdAt <= stopped.at) return "Not recorded: the user has to say so after they asked you to stop.";
    // Saying the correction again is the opposite of lifting the stop: only words about the stop itself can lift it.
    if (this.repeats(m.text, this.records.ofTopic(clot, p.topic))) return REPEATED;
    this.records.rescind(clot, p.topic);
    return `Noted: ${p.topic} may be suggested again.`;
  }

  /** Proposes the reverse of an applied proposal against what is there now. The owner reviews it like any other change. */
  undo(clot: string, a: { proposal: number; evidence: string }): Promise<{ ref: ProposalRef; message: string } | Refused> {
    const project = this.records.latest(a.proposal);
    if (project?.clot === clot && project.project) return this.undoProject(project, a);
    return this.serial(async () => {
      const p = this.records.latest(a.proposal);
      if (!p || p.clot !== clot) return { refused: `There is no memory proposal #${a.proposal} of yours.` };
      if (p.effect !== "applied" || p.reversedBy !== null) return { refused: `Proposal #${a.proposal} is not in place, so there is nothing to undo.` };
      const m = this.ownerMessage(clot, a.evidence);
      if (!m || m.createdAt < (p.appliedAt ?? p.createdAt)) return { refused: "Not proposed: `evidence` must be the id of the user's request to undo it." };
      const waiting = this.records.where({ decision: "pending", clot }).find((x) => x.reverses === p.id);
      if (waiting) return { ref: waiting, message: `Already with the user as proposal #${waiting.id}.` };
      // An undo the user turned down comes back only when they ask again after that.
      const turnedDown = this.records.where({ decision: "denied", clot }).filter((x) => x.reverses === p.id).map((x) => x.decidedAt ?? x.createdAt);
      if (turnedDown.length > 0 && m.createdAt <= Math.max(...turnedDown)) return { refused: "Not proposed: the user turned the undo down. Propose it again only when they ask for it again after that." };
      // The user asked for it, and one waits at most for each change in place: it is not the Clot volunteering another proposal.
      if (p.plans.length > 0) return this.undoSetup(p, m);
      const made = p.variants.find((v) => v.scope === p.chosen)!;
      const reverse: Variant = {
        scope: made.scope,
        kind: made.kind,
        file: made.file,
        before: made.after,
        after: made.before,
        ...(made.moves ? { restores: { file: made.moves.file, text: made.moves.before } } : {}),
        ...(made.drops ? { returns: made.drops } : {}),
        consequence: "",
      };
      const variants = await this.d.effects.refresh(clot, [reverse]);
      if (variants.length === 0) return { refused: "It is already as it was before." };
      if (!this.screened(variants)) return { refused: SECRET_REFUSAL };
      const session = this.d.store.activeSession(clot);
      const ref = this.records.create(
        { clot, sessionId: session?.id ?? "", topic: p.topic, action: reverse.after === null ? "remove" : "save", reverses: p.id },
        { text: { title: p.text.title, reason: "You asked me to undo this change.", evidence: "Asked in chat.", recommendedWhy: "It takes the earlier change back where it was made." }, recommended: reverse.scope, sources: [{ id: m.id, hash: hashOf(m.text) }], variants, createdAt: this.d.now() },
      );
      await this.card(ref);
      return { ref, message: `The reversal is with the user as proposal #${ref.id}.` };
    });
  }

  /** The reviewed reversal of a whole change across formats; no single leg of it is taken back on its own. */
  private async undoSetup(p: Proposal, m: { id: string; text: string }): Promise<{ ref: ProposalRef; message: string } | Refused> {
    const made = p.plans.find((x) => x.scope === p.chosen);
    if (!made || !this.d.setup) return { refused: "It cannot be undone from here." };
    const back = await this.d.setup.planner.reverse(made);
    if ("refused" in back) return { refused: `Not proposed: ${back.refused}.` };
    if (this.secret(...strings(back))) return { refused: SECRET_REFUSAL };
    const ref = this.records.create(
      { clot: p.clot, sessionId: this.d.store.activeSession(p.clot)?.id ?? "", topic: p.topic, action: p.action === "remove" ? "save" : "remove", reverses: p.id },
      { text: { title: p.text.title, reason: "You asked me to undo this change.", evidence: "Asked in chat.", recommendedWhy: "It takes the earlier change back where it was made." }, recommended: back.scope, sources: [{ id: m.id, hash: hashOf(m.text) }], variants: [], plans: [back], intent: { undo: p.id }, createdAt: this.d.now() },
    );
    await this.card(ref);
    return { ref, message: `The reversal is with the user as proposal #${ref.id}.` };
  }

  /** Finishes what a stop caught for one Clot, before anything of its queue runs. */
  async reconcile(clot: string): Promise<void> {
    for (const p of this.records.where({ decision: "approved", effect: "applying", clot })) {
      // Its queue is the daemon's, not a Clot's: publication holds no start up.
      if (p.project) continue;
      await this.carryOut(p).catch((error) => console.error(`[${clot}] finishing a memory proposal failed:`, error instanceof Error ? error.message : error));
    }
    await this.d.effects.settle(clot);
    this.records.releaseOrphans(clot);
  }

  /** Puts a card on every waiting proposal that has none: its post failed, or a stop fell between. */
  async repair(): Promise<void> {
    await this.d.cards.repost();
    const open = this.d.cards.open_refs();
    for (const p of this.records.where({ decision: "pending" })) {
      // A removed Clot's proposals stay as records, with no card.
      if (this.d.clots.includes(p.clot) && !open.some((ref) => ref.id === p.id && ref.revision === p.revision)) await this.card(p);
    }
  }
}
