import { createHash } from "node:crypto";
import { labelOf } from "../clot-name.js";
import type { AskView } from "../asks.js";
import type { Store } from "../store.js";
import { memoryParts, type Intent, type MemoryEffects } from "./memory.js";
import { holdsSecret } from "./screen.js";
import type { Delivery, Proposal, ProposalRef, Scope, Variant } from "./types.js";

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

export type Decision = { action: "apply"; scope: Scope } | { action: "deny" };

export type DecideResult =
  | { status: "applied"; outcome: string }
  | { status: "denied"; outcome: string }
  | { status: "stale"; outcome: string }
  | { status: "failed"; reason: string }
  | { status: "gone"; outcome: string };

export interface ImprovementsDeps {
  store: Store;
  effects: MemoryEffects;
  /** Every Clot the daemon runs. */
  clots: string[];
  now: () => number;
  /** Values of the daemon's own that must never be kept or shown. */
  secrets?: () => string[];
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

const normalise = (text: string) => text.toLowerCase().replace(/\s+/g, " ").replace(/[.!?\s]+$/g, "").trim();
const hashOf = (text: string) => createHash("sha256").update(normalise(text)).digest("hex").slice(0, 24);

/** What a choice is called on the card. */
export const scopeLabel = (scope: Scope) => (scope === "clot" ? "Only this Clot" : "All Clots");

/** The line a card folds into once answered. It names the memory, since a chat may hold several. */
export const appliedOutcome = (p: Proposal) => `${p.action === "remove" ? "Removed" : "Saved"} “${p.text.title}” for ${p.chosen === "all" ? "every Clot" : `${labelOf(p.clot)} only`}.`;
export const deniedOutcome = (p: Proposal) => `Declined “${p.text.title}”. Nothing changed.`;
/** The same for a yes that came too late, saying what became of it since. */
export const staleOutcome = (p: Proposal, then: string) => `${p.action === "remove" ? "Not removed" : "Not saved"}: “${p.text.title}” changed since you saw this${then}`;

type Refused = { refused: string };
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
    if (!revising && this.records.where({ decision: "pending", clot }).length >= MAX_PENDING) return `Not proposed: ${MAX_PENDING} memory proposals already wait for the user. Try again once one is answered.`;
    if (this.records.createdSince(clot, this.d.now() - HOUR) >= MAX_PER_HOUR) return `Not proposed: you have made ${MAX_PER_HOUR} proposals in the last hour. Try again later.`;
    return undefined;
  }

  /** Why the owner's earlier no, or a reversal, still stands against a proposal about this topic. */
  private standing(clot: string, topic: string, action: "save" | "remove", sources: Sources, revising?: number): string | undefined {
    if (this.records.suppression(clot, topic)) return "Not proposed: the user asked you to stop suggesting anything about this. Only they can lift that.";
    // The proposal being revised is no earlier answer to itself.
    const earlier = this.records.ofTopic(clot, topic).filter((p) => p.action === action && p.id !== revising);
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

      const waiting = this.records.where({ decision: "pending", clot }).find((p) => p.topic === s.topic && p.action === s.action);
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
      const other = this.records.where({ decision: "pending", clot }).find((x) => x.id !== p.id && x.topic === p.topic && x.action === s.action);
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

  private heading(p: Proposal): string {
    const v = p.variants[0];
    const verb = p.reverses !== null ? "Undo" : p.action === "remove" ? "Forget" : v?.before === null ? "Remember" : "Change what is remembered about";
    return `${verb} “${p.text.title}”?`;
  }

  /** What the card of a revision shows. A change that failed offers only the same choice again. */
  view(ref: ProposalRef): AskView {
    const p = this.records.get(ref);
    if (!p) return { heading: "A memory proposal", shortHeading: "A memory proposal", rows: [] };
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
        choices: offered.map((v) => ({ scope: v.scope, label: scopeLabel(v.scope), consequence: v.consequence, file: v.file, listed: listed(v), body: words(v.after), ...(v.before === null ? {} : { previous: words(v.before) }) })),
      },
    };
  }

  /** Why a choice cannot be taken on this revision; undefined when it can. */
  refusal(ref: ProposalRef, d: Decision): string | undefined {
    const p = this.records.get(ref);
    if (!p || p.decision !== "pending" || this.records.latest(ref.id)?.revision !== ref.revision) return "This card is out of date.";
    if (d.action === "deny") return undefined;
    if (!p.variants.some((v) => v.scope === d.scope) || (p.effect === "failed" && p.chosen !== d.scope)) return "That choice is not offered for this.";
    return undefined;
  }

  /** The owner's answer to a card. */
  async decide(ref: ProposalRef, d: Decision): Promise<DecideResult> {
    if (this.refusal(ref, d) !== undefined) return { status: "gone", outcome: "This proposal was answered or replaced already." };
    const p = this.records.get(ref)!;
    if (d.action === "deny") {
      const done = this.d.store.inTransaction(() => {
        if (!this.records.deny(ref, this.d.now())) return false;
        this.tellOrigin(p, `The user declined your memory proposal #${p.id} (“${p.text.title}”). Nothing changed. Do not suggest it again unless they say something new about it.`);
        return true;
      });
      return done ? { status: "denied", outcome: deniedOutcome(p) } : { status: "gone", outcome: "This proposal was answered already." };
    }
    if (!this.records.approve(ref, d.scope, this.d.now())) return { status: "gone", outcome: "This proposal was answered already." };
    return this.carryOut(ref);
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
    const result = await this.d.effects.apply(p, () => this.recordResult(p, { status: "applied" }));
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
    const made = done.variants.find((v) => v.scope === "all")!;
    for (const other of this.records.where({ decision: "pending" })) {
      if (other.id === done.id) continue;
      const same = other.variants.find((v) => v.scope === "all" && v.file === made.file && v.after === made.after);
      if (!same) continue;
      const left = await this.d.effects.refresh(other.clot, other.variants.filter((v) => v !== same)).catch(() => undefined);
      if (left === undefined) continue;
      if (left.length === 0 || !this.screened(left)) {
        if (this.records.withdraw(other)) await this.d.cards.withdraw(other, "it is in place for every Clot already");
        continue;
      }
      const next = this.records.supersede(other, { text: other.text, recommended: other.recommended, sources: other.sources, variants: left, createdAt: this.d.now() }, "pending");
      if (!next) continue;
      await this.d.cards.withdraw(other, "it is in place for every Clot already, so only your own version is left to choose");
      await this.card(next);
    }
  }

  /** A card taken back without an answer (a rewind): nothing is denied, and the same can be proposed again. */
  retire(ref: ProposalRef): void {
    this.records.withdraw(ref);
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
    const visible = (p: Proposal) => p.variants.every((v) => [v.file, v.moves?.file, v.restores?.file].every((file) => file === undefined || readable(file)));
    const proposals = this.records.recent(clot, 20).filter(visible).map((p) => {
      const where = p.chosen === "all" ? "for every Clot" : "for this Clot only";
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
      .filter((m) => m.kind === "user" && this.ownerMessage(clot, m.id))
      .slice(-20)
      .map((m) => `- ${m.id}: ${this.secret(m.text) ? "(holds what looks like a credential)" : JSON.stringify(m.text.length > 200 ? `${m.text.slice(0, 200)}…` : m.text)}`);
    return [
      proposals.length === 0 ? "You have made no memory proposals yet." : `Your memory proposals, newest first:\n${proposals.join("\n")}`,
      stopped.length === 0 ? "" : `The user asked you to stop suggesting anything about:\n${stopped.join("\n")}`,
      messages.length === 0 ? "" : `The user's recent messages (cite these ids as evidence):\n${messages.join("\n")}`,
    ]
      .filter((part) => part !== "")
      .join("\n\n");
  }

  /** What the owner said about a proposal: why they said no, to stop suggesting it, or that it may be suggested again. */
  feedback(clot: string, a: { proposal: number; message: string; feedback: "explain" | "stop" | "resume" }): string {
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
    if (a.feedback === "stop") {
      this.records.suppress(clot, p.topic, m.id, this.d.now());
      return `Noted: nothing more about ${p.topic} will be suggested until the user says otherwise.`;
    }
    const stopped = this.records.suppression(clot, p.topic);
    if (!stopped || m.createdAt <= stopped.at) return "Not recorded: the user has to say so after they asked you to stop.";
    this.records.rescind(clot, p.topic);
    return `Noted: ${p.topic} may be suggested again.`;
  }

  /** Proposes the reverse of an applied proposal against what is there now. The owner reviews it like any other change. */
  undo(clot: string, a: { proposal: number; evidence: string }): Promise<{ ref: ProposalRef; message: string } | Refused> {
    return this.serial(async () => {
      const p = this.records.latest(a.proposal);
      if (!p || p.clot !== clot) return { refused: `There is no memory proposal #${a.proposal} of yours.` };
      if (p.effect !== "applied" || p.reversedBy !== null) return { refused: `Proposal #${a.proposal} is not in place, so there is nothing to undo.` };
      const m = this.ownerMessage(clot, a.evidence);
      if (!m || m.createdAt < (p.appliedAt ?? p.createdAt)) return { refused: "Not proposed: `evidence` must be the id of the user's request to undo it." };
      const waiting = this.records.where({ decision: "pending", clot }).find((x) => x.reverses === p.id);
      if (waiting) return { ref: waiting, message: `Already with the user as proposal #${waiting.id}.` };
      const full = this.capacity(clot, false);
      if (full) return { refused: full };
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

  /** Finishes what a stop caught for one Clot, before anything of its queue runs. */
  async reconcile(clot: string): Promise<void> {
    for (const p of this.records.where({ decision: "approved", effect: "applying", clot })) {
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
