/** What a memory proposal is, between the store, the service, the memory writer and the chat card. */

/** Whom a choice reaches: the Clot that proposed it, or every Clot on this instance. */
export type Scope = "clot" | "all";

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
  recommended: Scope;
  /** The owner's messages this rests on: their ids, and a hash of each one's words so a repeat counts once. */
  sources: { id: string; hash: string }[];
  variants: Variant[];
  decision: DecisionStatus;
  effect: EffectStatus;
  chosen: Scope | null;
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
