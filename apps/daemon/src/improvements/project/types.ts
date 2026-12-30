/**
 * What a project change is, between its preparation, its card, its queue and GitHub: one atomic patch of a repository's
 * contributor guidance, bound to the repository, the account and the branch it was reviewed for.
 */

/** A regular file, or a link. Nothing else is written or replaced. */
export type FileMode = "100644" | "120000";

export type ResourceKind = "map" | "document" | "skill";

/** The repository as GitHub identified it: ids do not move with a rename, names are what the card shows. */
export interface ProjectBinding {
  /** GitHub's numeric id of the repository. */
  repoId: string;
  /** owner/name as GitHub writes it, lowercased. */
  slug: string;
  /** The account that publishes, by GitHub's id and its login. */
  actorId: string;
  actor: string;
  /** The branch the change is for. */
  target: string;
}

export type Visibility = "private" | "public" | "unknown";

/** Why guidance about Clots goes unlabelled, when it does. */
export interface Audience {
  labelled: boolean;
  basis: "private" | "all-contributors" | "public" | "unknown";
}

/** The pull request a related change joins. */
export interface RelatedPull {
  number: number;
  title: string;
  url: string;
  branch: string;
  base: string;
  headSha: string;
  /** Why the change belongs in it, shown on the card. */
  reason: string;
  /** The worker whose pull request it is. */
  worker: string;
}

/** One path of the patch, both sides exact. Null text: there is no such file on that side. */
export interface PatchFile {
  op: "add" | "edit" | "remove" | "link";
  path: string;
  /** For a moved file, the other end of it. */
  movedFrom?: string;
  movedTo?: string;
  beforeMode: FileMode | null;
  afterMode: FileMode | null;
  before: string | null;
  after: string | null;
}

/** What the patch rests on though it does not write it: a pointer that must stay, a link's target that must exist. */
export interface ReadDependency {
  path: string;
  /** The exact blob, or "exists" where only its being there matters. */
  oid: string;
}

export interface ProjectPatch {
  kind: ResourceKind;
  /** The file the change is about. */
  resource: string;
  files: PatchFile[];
  reads: ReadDependency[];
  /** The passages that were labelled as being for Clots. */
  labels: { path: string; text: string }[];
  audience: Audience;
  /** Sentences the card says about it: a link that could not be made. */
  notes: string[];
  /** The parts of the resource it changes, for what the owner turned down before. */
  subjects: string[];
  /** The neutral words published with it. */
  headline: string;
}

export type EditRequest =
  | { op: "write"; path: string; text: string; revision?: string }
  | { op: "replace"; path: string; revision: string; replace: { old: string; new: string }[] }
  | { op: "move"; path: string; to: string; revision: string; replace?: { old: string; new: string }[] }
  | { op: "remove"; path: string; revision: string }
  | { op: "link"; path: string };

/** What a Clot asks for. Private reasons stay in the proposal; only the edits are ever published. */
export interface ProjectIntent {
  kind: ResourceKind;
  edits: EditRequest[];
  /** All of it is for Clots, not only the passages that say so. */
  clotsOnly?: boolean;
  /** A pull request of the Clot's own current work that this belongs in, and why. */
  related?: { number: number; reason: string };
}

export type Refusal = { refused: string };

export interface ProjectContext {
  clot: string;
  binding: ProjectBinding;
  visibility: Visibility;
  audience: Audience;
  /** The commit everything was read at: the target's tip, or the related pull request's head. */
  tip: string;
  tree: ReadonlyMap<string, TreeEntry>;
  /** Bytes a look may still read. */
  read: (path: string) => Promise<string | Refusal>;
  /** Whether the Clot's rules let it read a path now. */
  readable: (path: string) => boolean;
  /** What a published text may not hold. */
  secret: (text: string) => boolean;
  /** Whether the Clot was handed this whole revision of the file. */
  inspected: (path: string, revision: string) => boolean;
  writesLinks: boolean;
  pull?: RelatedPull;
}

export interface TreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  oid: string;
  size: number;
}

/** The ways a change can be published. */
export type RouteKind = "related" | "housekeeping" | "direct";

/** What was approved about the way it is published. A change of `fingerprint` needs a new card; what is busy may change. */
export interface RouteOffer {
  primary: RouteKind;
  /** In the order they are tried. */
  allowed: RouteKind[];
  /** What the card says of each case. */
  conditions: string[];
  timing: string;
  /** What other work was there when the card was made. */
  busy: { state: "clear" | "busy" | "unknown"; what: string[] };
  pull?: RelatedPull;
  fingerprint: string;
}

/** What an undo does to a change that is or is not out yet. */
export interface Inverse {
  mode: "cancel" | "compensate" | "revert";
  of: { id: number; revision: number };
}

/** All a card's yes stands for. */
export interface ProjectRevision {
  v: 1;
  binding: ProjectBinding;
  patch: ProjectPatch;
  offer: RouteOffer;
  intent: ProjectIntent;
  /** The commit it was read at, kept as what was seen, not as a condition. */
  observed: string;
  inverse?: Inverse;
}

export type Phase =
  /** Approved, and not looked at yet. */
  | "queued"
  /** Waits for other work to finish, or its time. */
  | "deferred"
  /** In a batch whose first change on GitHub is next. */
  | "claimed"
  /** Needs a permission of the owner's rules first. */
  | "asking"
  | "committed"
  | "pr_open"
  | "merged"
  | "available"
  /** Stopped, with why; still watched. */
  | "blocked"
  | "declined"
  | "expired"
  | "closed"
  | "cancelled"
  /** What it rested on changed: only a new card goes on. */
  | "review";

export const TERMINAL: readonly Phase[] = ["available", "closed", "cancelled", "review"];

/** Phases with nothing of the change on GitHub yet, and no batch holding it. */
export const UNSENT: readonly Phase[] = ["queued", "deferred", "asking", "blocked", "declined", "expired"];
