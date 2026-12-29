import type { ProjectRevision } from "./project/types.js";

/** What a proposal is, between the store, the service, the writers and the chat card. */

/** Whom a choice reaches: the Clot that proposed it, or every Clot on this instance. */
export type Scope = "clot" | "all";
/** What a card's yes can choose: a scope of this setup, or the one project a change is for. Only decisions know the third. */
export type DecisionScope = Scope | "project";

/**
 * One exact change a choice makes. `local`: a file of the Clot's own memory. `override`: the Clot's own version of a global
 * memory (null `after`: it stops seeing it), kept apart from the shared one. `global`: the shared memory every Clot gets.
 */
export interface Variant {
  scope: Scope;
  kind: "local" | "override" | "global";
  file: string;
  /** The exact text the target holds now, or null when it holds none: the change applies only to that. */
  before: string | null;
  /** The text afterwards, or null when the memory goes. */
  after: string | null;
  /** A memory of the Clot's own that a global change takes the place of; removed with it. */
  moves?: { file: string; before: string };
  /** A memory of the Clot's own that the reversal of such a move brings back. */
  restores?: { file: string; text: string };
  /** The proposing Clot's own version of a global memory that a global change takes away, null text for one hidden. */
  drops?: { text: string | null };
  /** The version that the reversal of such a change gives back. */
  returns?: { text: string | null };
  /** What the card says choosing this does. */
  consequence: string;
}

/** What a change can be made to. */
export type Family = "memory" | "guidance" | "permission" | "skill" | "extension" | "subscription";

/**
 * One thing that can change. `authority` is who keeps it (one writer each), `id` is stable, and `layer` is "shared" or the
 * name of the one Clot it is private to: a Clot's own version of a shared thing is a record of its own.
 */
export interface ResourceKey {
  family: Family;
  authority: string;
  id: string;
  layer: string;
}

/** A layer's absence and its hiding the shared one differ. */
export type Presence = "present" | "absent" | "hidden";

export interface ResourceSnapshot {
  key: ResourceKey;
  revision: string;
  presence: Presence;
  /** The family's own typed value; null when absent or hidden. */
  value: unknown;
}

export interface Step {
  op: "put" | "remove" | "hide";
  key: ResourceKey;
  before: ResourceSnapshot;
  after: ResourceSnapshot;
}

/** What one side of a card shows of one change. */
export interface Preview {
  title: string;
  /** Where it is: a file, a rule, a service. */
  where?: string;
  before?: string;
  after?: string;
  /** Commands, code and scripts; anything else is read as words. */
  code?: boolean;
}

/** What a choice does: the steps in the order they are made, what they rest on, and what the card says of it. */
export interface ScopePlan {
  scope: Scope;
  /** The choice's name where "All Clots" would not be true (a shared account). */
  label?: string;
  consequence: string;
  steps: Step[];
  /** Things that must still be as they were for the choice to apply, though no step writes them. */
  reads: { key: ResourceKey; revision: string }[];
  previews: Preview[];
  /** Which calls an enforcement change covers, and which it does not. */
  coverage?: { covered: string[]; uncovered: string[] };
  /** When it takes effect, when that is not at once. */
  activation?: string;
  /** Keys still to be taken away that were edited after their words were written elsewhere: finishing drops the edit. */
  lags?: string[];
  /** Some of its steps are already written (a change stopped partway, then rebased): declining leaves them. */
  partial?: boolean;
}

export type DecisionStatus = "pending" | "superseded" | "denied" | "approved" | "withdrawn";
export type EffectStatus = "none" | "applying" | "applied" | "stale" | "failed";

export interface ProposalRef {
  id: number;
  revision: number;
}

/** What the card shows of a revision, all of it screened before it was stored. */
export interface ProposalText {
  title: string;
  reason: string;
  /** The model's one-line account of what the owner said or did. */
  evidence: string;
  recommendedWhy: string;
}

export interface Proposal extends ProposalRef {
  clot: string;
  sessionId: string;
  topic: string;
  action: "save" | "remove";
  text: ProposalText;
  recommended: DecisionScope;
  /** The owner's messages this rests on: their ids, and a hash of each one's words so a repeat counts once. */
  sources: { id: string; hash: string }[];
  variants: Variant[];
  /** The changes each choice makes, for a proposal that is not only memory; empty for a memory proposal. */
  plans: ScopePlan[];
  /** The change to a project's repository, for a proposal that is one; it is looked at before the two above. */
  project: ProjectRevision | null;
  /** What a setup proposal asked for, from which it is prepared again when what it rested on changed. */
  intent: unknown;
  decision: DecisionStatus;
  effect: EffectStatus;
  chosen: DecisionScope | null;
  /** Why the last application failed, in words safe to show. */
  failure: string | null;
  /** The applied proposal this one reverses. */
  reverses: number | null;
  /** The applied proposal that reversed this one. */
  reversedBy: number | null;
  /** When it was reversed. */
  reversedAt: number | null;
  /** The owner's explanation of a denial. */
  feedback: string | null;
  createdAt: number;
  decidedAt: number | null;
  appliedAt: number | null;
}

/** A note waiting to reach a Clot's next eligible input. `id` is the same however often it is delivered. */
export interface Delivery {
  id: string;
  recipient: string;
  /** What it is about; a later revision of it replaces an earlier one that has not been given out. */
  target: string;
  revision: number;
  text: string;
}
