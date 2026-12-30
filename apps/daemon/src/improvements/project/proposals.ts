import type { PublicationPolicy } from "../../config.js";
import type { AskView } from "../../asks.js";
import { permitted } from "../../audit/tools.js";
import { applyRules, publicationCalls, publicationVerdict, REPO_ROOT, repoReadCalls } from "../../permissions/gate.js";
import type { ResolvedRules } from "../../permissions/rules.js";
import type { Store, WorkerRow } from "../../store.js";
import { holdsSecret } from "../screen.js";
import type { Proposal, ProposalRef } from "../types.js";
import { RemoteError, type ProjectRemote, type RepoFacts } from "./github.js";
import { decodeText, invert, MAX_TEXT_BYTES, patchIdentity, prepare } from "./resources.js";
import { activityOf, quote } from "./routes.js";
import { statusOf } from "./status.js";
import type { Publication } from "./store.js";
import { TERMINAL, type Audience, type PatchFile, type ProjectBinding, type ProjectContext, type ProjectIntent, type ProjectPatch, type ProjectRevision, type Refusal, type RelatedPull } from "./types.js";

/** Prepares project proposals from what GitHub says now, and shows them. Everything here only reads the repository. */

export interface ProjectDeps {
  store: Store;
  remote: ProjectRemote;
  now: () => number;
  /** The repository a Clot is attached to in the configuration, as owner/name; null for none, or a Clot that is gone. */
  repoOf: (clot: string) => string | null;
  /** Every worker that is not over, of every Clot. */
  workers: () => WorkerRow[];
  policy: (repoId: string, target: string) => PublicationPolicy | undefined;
  rules: (clot: string) => ResolvedRules;
  secrets: () => string[];
}

export interface Bound {
  facts: RepoFacts;
  binding: ProjectBinding;
  audience: Audience;
}

const said = (error: unknown): Refusal => {
  if (error instanceof RemoteError) return { refused: error.kind === "moved" ? "the repository answers under another name now: the user has to update it in Settings" : `GitHub could not be read just now (${error.message})` };
  throw error;
};

/** Every path a revision names, both ends of a move and what it rests on. */
export const pathsOf = (patch: ProjectPatch): string[] => [...new Set([...patch.files.flatMap((f) => [f.path, ...(f.movedFrom ? [f.movedFrom] : []), ...(f.movedTo ? [f.movedTo] : [])]), ...patch.reads.map((r) => r.path)])];

export class Projects {
  constructor(readonly d: ProjectDeps) {}

  private secret(text: string): boolean {
    return holdsSecret(text, this.d.secrets());
  }

  /** Whether a file of the project may be read by the Clot now, in every way the rules know. */
  pathReadable(clot: string, path: string): boolean {
    // From the repository's folder, where a session's own calls are made: a rule can be written relative to it. An ask counts as a no.
    // One written from the root, as for the rest of the container, holds too.
    const rules = this.d.rules(clot);
    return permitted(rules, `${REPO_ROOT}/${path}`) && applyRules(rules, repoReadCalls(path)) === undefined;
  }

  /** Whether the Clot may be told of a revision: it is attached to that repository, and may read all of it. */
  readable(clot: string, p: ProjectRevision): boolean {
    return this.d.repoOf(clot) === p.binding.slug && pathsOf(p.patch).every((path) => this.pathReadable(clot, path));
  }

  /** Whether something in a revision looks like a secret now: then nothing of it is shown, stored or sent on. */
  withheld(p: ProjectRevision): boolean {
    return [p.patch.headline, p.patch.resource, ...p.patch.files.flatMap((f) => [f.path, f.before ?? "", f.after ?? ""]), ...p.patch.labels.map((l) => l.text)].some((text) => this.secret(text));
  }

  /** The one test of whether a model, a card's text or a note may hold any of it. */
  visible(clot: string, p: ProjectRevision): boolean {
    return this.readable(clot, p) && !this.withheld(p);
  }

  /** The Clot's repository as GitHub identifies it now. */
  async bind(clot: string, signal?: AbortSignal): Promise<Bound | Refusal> {
    const slug = this.d.repoOf(clot);
    if (slug === null) return { refused: "you are attached to no repository" };
    let facts: RepoFacts;
    try {
      facts = await this.d.remote.repo(slug, signal);
    } catch (error) {
      return said(error);
    }
    if (this.d.repoOf(clot) !== slug) return { refused: "you were moved to another repository meanwhile" };
    if (facts.slug !== slug) return { refused: "the repository answers under another name now: the user has to update it in Settings" };
    if (facts.archived) return { refused: "the repository is archived" };
    if (!facts.canPush) return { refused: `${facts.actor.login} cannot push to the repository` };
    this.d.store.projects.seen(facts.id, slug, facts.visibility, this.d.now());
    return { facts, binding: { repoId: facts.id, slug, actorId: facts.actor.id, actor: facts.actor.login, target: facts.defaultBranch }, audience: this.audience(facts) };
  }

  /** Guidance for Clots is labelled unless the repository is proven private or the owner said that everyone there uses them. */
  audience(facts: RepoFacts): Audience {
    if (facts.visibility === "private") return { labelled: false, basis: "private" };
    if (this.d.store.projects.repo(facts.id)?.allContributors) return { labelled: false, basis: "all-contributors" };
    return { labelled: true, basis: facts.visibility };
  }

  /** The pull request a change says it belongs in: one of the Clot's own current work, open, in this very repository. */
  async related(clot: string, bound: Bound, want: { number: number; reason: string }): Promise<RelatedPull | Refusal> {
    const worker = this.d.workers().find((w) => w.clot === clot && w.prNumber === want.number && (w.prRepo ?? bound.binding.slug) === bound.binding.slug && w.branch !== null);
    if (!worker) return { refused: `pull request #${want.number} is not one of your current workers'` };
    const pull = await this.d.remote.pull(bound.binding.slug, want.number);
    if (pull.state !== "open" || pull.headRepo !== bound.binding.slug || pull.branch !== worker.branch) return { refused: `pull request #${want.number} is not open on that worker's branch` };
    return { number: pull.number, title: pull.title, url: pull.url, branch: pull.branch, base: pull.base, headSha: pull.headSha, reason: want.reason, worker: worker.id };
  }

  /** The last few trees read: a commit's never changes, and a review looks at the same one again and again. */
  private trees = new Map<string, Awaited<ReturnType<ProjectRemote["tree"]>>>();

  private async tree(binding: ProjectBinding, sha: string, signal?: AbortSignal) {
    const key = `${binding.repoId}:${sha}`;
    const known = this.trees.get(key);
    if (known) return known;
    const read = await this.d.remote.tree(binding.slug, sha, signal);
    if (this.trees.size >= 4) this.trees.delete(this.trees.keys().next().value!);
    this.trees.set(key, read);
    return read;
  }

  /** The state a change is prepared against: one commit, read whole. */
  async context(clot: string, bound: Bound, pull?: RelatedPull, signal?: AbortSignal, pin?: string): Promise<ProjectContext> {
    const { remote, store } = this.d;
    const binding = pull ? { ...bound.binding, target: pull.base } : bound.binding;
    const tip = pull?.headSha ?? pin ?? (await remote.head(binding.slug, binding.target, signal));
    if (tip === null) throw new RemoteError("incomplete", "the branch is not there");
    const tree = await this.tree(binding, tip, signal);
    return {
      clot,
      binding,
      visibility: bound.facts.visibility,
      audience: bound.audience,
      tip,
      tree,
      read: async (path) => {
        const entry = tree.get(path)!;
        if (entry.size > MAX_TEXT_BYTES) return { refused: `\`${path}\` is over 32 KiB` };
        return decodeText(await remote.blob(binding.slug, entry.oid, MAX_TEXT_BYTES, signal)) ?? { refused: `\`${path}\` is not plain text` };
      },
      readable: (path) => this.pathReadable(clot, path),
      secret: (text) => this.secret(text),
      inspected: (path, revision) => {
        const seen = store.projects.inspection(clot, binding.repoId, path);
        const [first] = store.setup.read(clot, `project:${binding.repoId}:${path}`, revision);
        return seen?.revision === revision && first !== undefined && first[0] === 0 && first[1] >= seen.size;
      },
      writesLinks: remote.writesLinks,
      ...(pull ? { pull } : {}),
    };
  }

  /** What an intent comes to now, with the way it would go out. No write is made, whatever comes of it. */
  async plan(clot: string, intent: ProjectIntent, o: { refresh?: boolean } = {}): Promise<ProjectRevision | Refusal> {
    try {
      const bound = await this.bind(clot);
      if ("refused" in bound) return bound;
      const pull = intent.related ? await this.related(clot, bound, intent.related) : undefined;
      if (pull && "refused" in pull) return pull;
      const ctx = await this.context(clot, bound, pull);
      const patch = await prepare(ctx, intent, o);
      if ("refused" in patch) return patch;
      return await this.offered(ctx, bound, patch, intent);
    } catch (error) {
      return said(error);
    }
  }

  /** A patch with its route, as it is offered now. */
  async offered(ctx: ProjectContext, bound: Bound, patch: ProjectPatch, intent: ProjectIntent, inverse?: ProjectRevision["inverse"]): Promise<ProjectRevision | Refusal> {
    const { remote, store } = this.d;
    const { slug, repoId, target } = ctx.binding;
    const policy = this.d.policy(repoId, target);
    const activity = await this.activity(bound, target);
    const direct = policy && !ctx.pull ? await remote.direct(slug, target).catch(() => ({ state: "unknown" as const })) : { state: "blocked" as const };
    const offer = quote(ctx, patch, activity, { ...(policy ? { policy } : {}), direct: direct.state, group: store.projects.group(repoId, target) });
    const made: ProjectRevision = { v: 1, binding: ctx.binding, patch, offer, intent, observed: ctx.tip, ...(inverse ? { inverse } : {}) };
    // Rules, attachments and secrets may have changed while all of that was read.
    return this.visible(ctx.clot, made) ? made : { refused: "part of it cannot be shown under your permission rules" };
  }

  /**
   * What taking an approved change back would be now: out of the queue while nothing of it is out, a commit on its pull
   * request while that is open, and a change of its own once it is merged. "moving": it is being published this moment.
   */
  async inverse(clot: string, p: Proposal): Promise<ProjectRevision | Refusal | "moving"> {
    const project = p.project!;
    const at = this.d.store.projects.get(p);
    if (!at) return { refused: "it was never published" };
    const of = { id: p.id, revision: p.revision };
    if (this.d.store.projects.unsent(at)) return { ...project, inverse: { mode: "cancel", of } };
    if (at.commit === null) return at.phase === "available" ? { refused: "someone else made that change, so it is not ours to undo" } : TERMINAL.includes(at.phase) ? { refused: "it was not published" } : "moving";
    if (!at.owned) return { refused: "someone else made that change, so it is not ours to undo" };
    if (at.phase === "closed" || at.phase === "review" || at.phase === "cancelled") return { refused: "it is not in the project" };
    try {
      const bound = await this.bind(clot);
      if ("refused" in bound) return bound;
      if (bound.binding.repoId !== project.binding.repoId) return { refused: "you are attached to another repository now" };
      let pull: RelatedPull | undefined;
      if (at.phase !== "available") {
        if (at.pull === null) return { refused: "its branch has no pull request yet: delete the branch instead, or open one first" };
        const now = await this.d.remote.pull(bound.binding.slug, at.pull);
        if (now.state !== "open") return "moving";
        if (now.headRepo !== bound.binding.slug || now.branch !== at.branch || !(await this.d.remote.contains(bound.binding.slug, now.branch, at.commit))) return { refused: "its commit is not on that pull request any more" };
        pull = { number: now.number, title: now.title, url: now.url, branch: now.branch, base: now.base, headSha: now.headSha, reason: "The commit it takes back is there.", worker: "" };
      }
      const ctx = await this.context(clot, bound, pull);
      const patch = await invert(ctx, project.patch);
      if ("refused" in patch) return patch;
      return await this.offered(ctx, bound, patch, project.intent, { mode: pull ? "compensate" : "revert", of });
    } catch (error) {
      return said(error);
    }
  }

  activity(bound: Pick<Bound, "facts">, target: string) {
    const { store, remote, workers, repoOf } = this.d;
    const { id, slug, defaultBranch } = bound.facts;
    const own = store.projects.attempts(id, target, { ended: true }).filter((a) => a.createsBranch && a.pull !== null).map((a) => a.pull!);
    return activityOf({ remote, slug, target, defaultBranch, own, workers: workers().filter((w) => (repoOf(w.clot) ?? w.prRepo) === slug) });
  }

  identity(p: ProjectRevision): string {
    return patchIdentity(p.binding, p.patch);
  }

  /** The rules that will ask before it is published, for the card to say so beforehand. */
  gates(clot: string, p: ProjectRevision): Gates {
    const verdict = publicationVerdict(this.d.rules(clot), publicationCalls({ route: p.offer.primary, branch: p.offer.pull?.branch ?? p.binding.target, opensPull: p.offer.allowed.includes("housekeeping"), files: p.patch.files.map((f) => ({ path: f.path, removed: f.after === null })) }));
    return "deny" in verdict ? { deny: verdict.deny.rule, ask: [] } : { ask: verdict.ask.map((r) => r.rule) };
  }

  /** What became of an approved change, in words that hold none of what may not be shown. */
  status(p: Proposal, publication?: Publication) {
    const at = publication ?? this.d.store.projects.latest(p.id);
    if (!at || !p.project) return undefined;
    return statusOf(at, { slug: p.project.binding.slug, target: p.project.binding.target }, { depth: this.depth(p), inPull: p.project.inverse?.mode === "compensate", undone: this.undone(p) });
  }

  /** The change a reversal takes back. */
  original(p: Proposal): Proposal | undefined {
    return p.project?.inverse && this.d.store.improvements.get(p.project.inverse.of);
  }

  /** How often a change turns an earlier one round: once for an undo, twice for the undo of an undo. */
  depth(p: Proposal): number {
    const { inverse } = p.project!;
    if (!inverse || inverse.mode === "cancel") return 0;
    const of = this.original(p);
    return 1 + (of?.project ? this.depth(of) : 0);
  }

  /** Whether a change was taken back since, and that was not taken back in its turn. */
  private undone(p: Proposal): boolean {
    const by = p.reversedBy ? this.d.store.improvements.latest(p.reversedBy) : undefined;
    return by !== undefined && !this.undone(by);
  }

  /** What a sentence calls a change: an undo is never called by the title alone, which is that of what it takes back. */
  named(p: Proposal): string {
    const of = this.original(p);
    if (!p.project?.inverse) return `“${p.text.title}”`;
    const name = of ? this.named(of) : `“${p.text.title}”`;
    return p.project.inverse.mode === "cancel" ? name : `the undo of ${name}`;
  }
}

/** The names of the branches the daemon makes start with this. */
export const BRANCH_PREFIX = "clots/housekeeping-";

const VERB: Record<"cancel" | "compensate" | "revert", string> = { cancel: "Cancel", compensate: "Add a commit that undoes", revert: "Undo" };

/** `of`: what a reversal takes back, as `Projects.named` calls it. */
export function projectHeading(p: Proposal, of = `“${p.text.title}”`): string {
  const { inverse } = p.project!;
  if (inverse) return `${VERB[inverse.mode]} ${of}?`;
  return `${p.action === "remove" ? "Remove" : "Change"} “${p.text.title}” in the project?`;
}

/** What confirming a card does, in one or two sentences. */
export function projectConsequence(p: ProjectRevision, gates: Gates = { ask: [] }): string {
  if (p.inverse?.mode === "cancel") return "Takes the approved change out of the queue. Nothing of it was published, and nothing will be.";
  const where = p.offer.pull ? `in pull request #${p.offer.pull.number}` : `for \`${p.binding.target}\``;
  if (gates.deny !== undefined) return `Your rule \`${gates.deny}\` forbids publishing this now, so the files shown ${where} would stay unpublished.`;
  // A rule that asks is part of what confirming does, so it is said in that sentence.
  const rules = gates.ask.map((r) => `\`${r}\``);
  const again = rules.length === 0 ? "" : `, once you allow it again as your ${rules.length === 1 ? `rule ${rules[0]} asks` : `rules ${rules.slice(0, -1).join(", ")} and ${rules.at(-1)} ask`}`;
  const what = p.inverse?.mode === "compensate" ? `Adds a commit to pull request #${p.offer.pull?.number} that takes the change back${again}. The first commit stays in its history.` : `Publishes exactly the files shown ${where}${again}.`;
  return `${what} Nothing is merged by this.`;
}

/** The user's own rules that stand between a yes and publishing it. */
export interface Gates {
  deny?: string;
  ask: string[];
}

/** What denying a card leaves. */
export function projectDenial(p: ProjectRevision): string {
  if (p.inverse?.mode === "cancel") return "The approved change stays in the queue and is published as you confirmed.";
  if (p.inverse) return "The published change stays as it is.";
  return "Nothing is published, and this is not proposed again unless you ask.";
}

export function projectView(projects: Projects, p: Proposal, heading: string): AskView {
  const project = p.project!;
  const withheld = projects.withheld(project);
  const { binding, offer, patch } = project;
  const files: PatchFile[] = withheld ? [] : patch.files;
  return {
    heading,
    shortHeading: heading,
    rows: [],
    proposal: {
      id: p.id,
      title: p.text.title,
      revision: p.revision,
      reason: p.text.reason,
      recommended: "project",
      recommendedWhy: p.text.recommendedWhy,
      deny: projectDenial(project),
      choices: [{ scope: "project", label: project.inverse?.mode === "cancel" ? "Cancel the change" : "Apply to this project", consequence: projectConsequence(project, project.inverse?.mode === "cancel" ? undefined : projects.gates(p.clot, project)), file: patch.resource, listed: p.text.title, body: "" }],
      project: {
        repository: binding.slug,
        target: binding.target,
        ...(offer.pull ? { pull: { number: offer.pull.number, title: offer.pull.title, url: offer.pull.url, reason: offer.pull.reason } } : {}),
        ...(project.inverse?.mode === "cancel" ? { conditions: [], timing: "At once." } : { conditions: offer.conditions, timing: offer.timing }),
        // Once the owner has approved one, how publishing works is kept behind a button.
        familiar: projects.d.store.projects.approvedAny(),
        files,
        ...(withheld ? { withheld: true } : {}),
        labels: withheld ? [] : patch.labels.map((l) => l.text),
        audience: patch.audience.labelled ? (patch.labels.length > 0 ? "What is meant for Clots is labelled, since people who do not use Clots can read this repository." : "Nothing in it is only for Clots.") : patch.audience.basis === "private" ? "The repository is private, so what is meant for Clots carries no label." : "You said every contributor uses Clots, so what is meant for Clots carries no label.",
        notes: patch.notes,
        ...(project.inverse ? { inverse: project.inverse.mode } : {}),
      },
    },
  };
}

export const refOfProposal = (p: ProposalRef): ProposalRef => ({ id: p.id, revision: p.revision });
