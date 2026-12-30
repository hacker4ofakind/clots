import type { PublicationPolicy } from "../../config.js";
import { publicationCalls, publicationVerdict } from "../../permissions/gate.js";
import { digest } from "../resources.js";
import type { Proposal, ProposalRef } from "../types.js";
import { RemoteError, treeDelta, type Pull, type RepoFacts } from "./github.js";
import { BRANCH_PREFIX, type Projects } from "./proposals.js";
import { blobOid, disjoint, MAX_PATCH_BYTES, MAX_WRITES, patchBytes, standing } from "./resources.js";
import { DEFER_MS, policyProblem, routeFingerprint } from "./routes.js";
import type { Attempt, Publication } from "./store.js";
import { TERMINAL, type PatchFile, type ProjectRevision, type TreeEntry } from "./types.js";

/**
 * Publishes approved project changes, and only those. One drain at a time for each repository and branch reads what is
 * there, decides what may go out now, writes down what it is about to do and does it; then it reads back what came of it.
 * A step whose answer was lost is never done again before GitHub was looked at: what is there already is taken up.
 *
 * It works through GitHub alone. No clone, hook, script or checkout is touched, nothing is forced, and nothing is merged.
 */

export interface PublicationAsk {
  key: string;
  proposal: number;
  revision: number;
  attempt: string;
  /** What the rule covers, in the words of the card. */
  operation: "related" | "housekeeping" | "direct";
  repository: string;
  branch: string;
  target: string;
  title: string;
  /** What the card calls it, where that is not its title alone: an undo has the title of what it takes back. */
  subject?: string;
  paths: string[];
  rules: string[];
  approvedAt: number;
}

export interface PublisherDeps {
  projects: Projects;
  policy: (repoId: string, target: string) => PublicationPolicy | undefined;
  /** Every Clot the daemon runs. */
  clots: () => string[];
  service: { get(ref: ProposalRef): Proposal | undefined; replaceProject(ref: ProposalRef, why: string): Promise<unknown> };
  /** Puts a permission rule's question to the owner. False when it could not be put. */
  ask: (clot: string, ask: PublicationAsk) => Promise<boolean>;
  /** Takes back the questions of a batch that will not go out as it was. */
  withdrawAsks: (attempt: string, reason: string) => Promise<void>;
  /** Says something in a chat, once for each id. */
  post: (clot: string, id: string, text: string, ref: ProposalRef) => Promise<void>;
  /** Keeps workers off a branch while it is written to; undefined while one of them is on it. */
  holdBranch: (slug: string, branch: string) => (() => void) | undefined;
  /** Whether the owner's yes to merging that pull request is being carried out, else its open question is taken back. */
  merging: (slug: string, pull: number) => Promise<boolean>;
  after: (ms: number, fn: () => void) => () => void;
  newId: () => string;
  log?: (text: string) => void;
}

const MINUTE = 60_000;
/** How often what waits on people is looked at, for a delivery that never came. */
export const REFRESH_MS = 10 * MINUTE;
const BACKOFF = [1, 2, 5, 15, 30].map((m) => m * MINUTE);
/** Repositories worked on at once. */
const CONCURRENCY = 2;
/** How far back a commit whose answer was lost is looked for. */
const MAX_HISTORY = 20;
/** A housekeeping pull request with more files than this takes no more. */
const MAX_PULL_FILES = 24;
const THROTTLED = "project:throttled";

type Tree = ReadonlyMap<string, TreeEntry>;
interface Item {
  at: Publication;
  p: Proposal;
  project: ProjectRevision;
}
/** Stops the work on one batch for now; what is said of it was written already. */
class Hold extends Error {}
const UNEXPECTED = "its branch holds something you did not approve, so Clots left it as it is";

const sameRef = (a: ProposalRef, b: ProposalRef) => a.id === b.id && a.revision === b.revision;

export class Publisher {
  private running = new Map<string, Promise<void>>();
  private again = new Set<string>();
  private waiting: (() => void)[] = [];
  private cancelTimer?: () => void;
  private stopped = false;

  constructor(private d: PublisherDeps) {
    // A question of a batch that was let go of is taken back, whoever let it go. After the commit that did so.
    this.queue.onVoided((attempt) => void this.d.withdrawAsks(attempt, "what it would publish changed").catch(() => undefined));
  }

  private get store() {
    return this.d.projects.d.store;
  }
  private get queue() {
    return this.store.projects;
  }
  private get remote() {
    return this.d.projects.d.remote;
  }
  private now(): number {
    return this.d.projects.d.now();
  }

  /** For a daemon starting: every batch an earlier process left is this one's, and is looked at before anything is sent. */
  start(): Promise<void> {
    this.queue.takeOver();
    return this.wakeAll();
  }

  stop(): void {
    this.stopped = true;
    this.cancelTimer?.();
  }

  /** Something may have changed for a branch: it is looked at afresh. A wake during a drain makes it run once more. */
  wake(repoId: string, target: string): Promise<void> {
    const key = `${repoId}\n${target}`;
    const now = this.running.get(key);
    if (now) {
      this.again.add(key);
      return now;
    }
    const run = this.run(key, repoId, target).finally(() => this.running.delete(key));
    this.running.set(key, run);
    return run;
  }

  /** Every branch with something unfinished, those of one repository only when it is named. */
  async wakeAll(slug?: string): Promise<void> {
    const keys = new Set(this.queue.open().filter((p) => slug === undefined || this.queue.repo(p.repoId)?.slug === slug).map((p) => `${p.repoId}\n${p.target}`));
    await Promise.all([...keys].map((key) => this.wake(...(key.split("\n") as [string, string]))));
    if (keys.size === 0) await this.say().catch(() => undefined);
  }

  /** Resolves once nothing is being done for a branch. */
  async settled(repoId: string, target: string): Promise<void> {
    await this.wake(repoId, target);
  }

  private async run(key: string, repoId: string, target: string): Promise<void> {
    if (this.running.size >= CONCURRENCY) await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      do {
        this.again.delete(key);
        if (!this.stopped) await this.drain(repoId, target);
      } while (this.again.has(key) && !this.stopped);
    } catch (error) {
      // Nothing of the error is shown or kept: it can hold what a provider or a file said.
      this.d.log?.(`publishing for a project failed: ${error instanceof RemoteError ? error.kind : error instanceof Error ? error.name : "unknown"}`);
    } finally {
      this.waiting.shift()?.();
      await this.say().catch(() => undefined);
      this.schedule();
    }
  }

  private schedule(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    if (this.stopped) return;
    const open = this.queue.open().filter((p) => p.phase !== "declined" && p.phase !== "expired");
    if (open.length === 0) return;
    const now = this.now();
    const throttled = Number(this.store.getState(THROTTLED) ?? "0");
    const times = open.flatMap((p) => [p.retryAt, p.phase === "deferred" ? p.dueAt : null]).filter((at): at is number => at !== null && at > now);
    const next = Math.max(throttled, Math.min(now + REFRESH_MS, ...times));
    this.cancelTimer = this.d.after(Math.max(0, next - now), () => void this.wakeAll());
  }

  /** One look at a branch: what is under way first, then what waits, a batch at a time. */
  async drain(repoId: string, target: string): Promise<void> {
    if (Number(this.store.getState(THROTTLED) ?? "0") > this.now()) return;
    // Until that look is whole, nothing at all is sent for the branch.
    if (!(await this.restored(repoId, target))) return;
    // A batch that was let go of leaves its changes to the next one, so this goes on until a round starts nothing.
    for (let round = 0; round < 20; round += 1) {
      // What may have a commit on its way first: the pull request it is on is judged by what is known of it.
      for (const attempt of this.queue.attempts(repoId, target).sort((a, b) => Number(a.phase === "watching") - Number(b.phase === "watching"))) await this.advance(attempt);
      if (!(await this.next(repoId, target))) break;
    }
    this.queue.settleGroup(repoId, target);
  }

  // ---- what every step looks at first

  private item(ref: ProposalRef): Item | undefined {
    const at = this.queue.get(ref);
    const p = this.d.service.get(ref);
    return at && p?.project ? { at, p, project: p.project } : undefined;
  }

  /** Why a change may not be touched just now, from what the daemon itself knows. Looked at again before every write. */
  private localProblem({ at, project }: Item): string | undefined {
    if (!this.d.clots().includes(at.clot) || this.d.projects.d.repoOf(at.clot) !== project.binding.slug) return "detached";
    if (this.d.projects.withheld(project)) return "secret";
    return this.d.projects.readable(at.clot, project) ? undefined : "unreadable";
  }

  private async facts(project: ProjectRevision): Promise<RepoFacts> {
    const facts = await this.remote.repo(project.binding.slug);
    this.queue.seen(facts.id, project.binding.slug, facts.visibility, this.now());
    return facts;
  }

  /** What is wrong with a change's binding: the repository, the account, or who can read it. */
  private bindingProblem(project: ProjectRevision, facts: RepoFacts): { block: string } | { review: string } | undefined {
    if (facts.id !== project.binding.repoId || facts.slug !== project.binding.slug) return { block: "moved" };
    if (facts.actor.id !== project.binding.actorId || !facts.canPush || facts.archived) return { block: "account" };
    const audience = this.d.projects.audience(facts);
    // Undoing publishes only what was there before, whoever reads it.
    if (project.inverse === undefined && audience.labelled && !project.patch.audience.labelled) return { review: "who can read the project changed, so what is meant for Clots needs a label" };
    return undefined;
  }

  private block(at: ProposalRef, reason: string): void {
    this.queue.move(at, { phase: "blocked", reason, retries: 0, retryAt: null }, this.now());
  }

  /**
   * Looks again later, where it stands. That GitHub could not be read shows on the change's own line at once, and is a message
   * in the chat only when it happens again. A refusal stays the reason: it holds the request back until the owner says to try.
   */
  private retry(at: ProposalRef, reason: string): void {
    const p = this.queue.get(at)!;
    const retries = p.retries + 1;
    const first = retries === 1 && reason === "unknown";
    const keep = p.reason === "refused" || (first && p.reason !== null);
    this.queue.move(at, { retries, retryAt: this.now() + BACKOFF[Math.min(retries - 1, BACKOFF.length - 1)]!, ...(keep ? {} : { reason }) }, this.now(), keep || reason !== "unknown" || retries > 2 ? undefined : !first);
  }

  /** Shows a change again as it would be now, for another yes. Nothing of it goes on before that. */
  private async review(ref: ProposalRef, reason: string, why: string): Promise<void> {
    if (!this.queue.move(ref, { phase: "review", reason }, this.now())) return;
    await this.d.service.replaceProject(ref, why);
  }

  /** What a remote failure means for the changes it stopped. */
  private failed(error: unknown, refs: ProposalRef[]): void {
    if (!(error instanceof RemoteError)) throw error;
    if (error.kind === "throttled") {
      this.store.setState(THROTTLED, String(error.retryAt ?? this.now() + MINUTE));
      return;
    }
    const reason = error.kind === "moved" ? "moved" : error.kind === "refused" ? "refused" : error.kind === "ambiguous" ? "ambiguous" : "unknown";
    for (const ref of refs) reason === "refused" || reason === "moved" ? this.block(ref, reason) : this.retry(ref, reason);
  }

  private async treeAt(slug: string, sha: string): Promise<Tree> {
    return this.remote.tree(slug, sha);
  }

  // ---- what waits

  /** Starts at most one batch. True when something moved, so that it is worth looking again. */
  private async next(repoId: string, target: string): Promise<boolean> {
    // What the owner has to answer, what GitHub turned down and what is looked at after a restore is not tried again by itself.
    const items = this.queue
      .open(repoId, target)
      // One that failed waits its time out, whatever else wakes the branch.
      .filter((at) => at.attempt === null && !this.waits(at) && (at.phase === "queued" || at.phase === "deferred" || (at.phase === "blocked" && !["refused", "restored"].includes(at.reason ?? ""))))
      .flatMap((at) => this.item(at) ?? []);
    if (items.length === 0) return false;
    let facts: RepoFacts;
    try {
      facts = await this.facts(items[0]!.project);
    } catch (error) {
      this.failed(error, items.map((i) => i.at));
      return false;
    }
    const good: Item[] = [];
    let moved = false;
    for (const item of items) {
      const local = this.localProblem(item);
      const bound = local === undefined ? this.bindingProblem(item.project, facts) : { block: local };
      if (bound === undefined) good.push(item);
      else if ("block" in bound) this.block(item.at, bound.block);
      else {
        await this.review(item.at, "changed", bound.review);
        moved = true;
      }
    }
    const related = good.find((i) => i.at.lane !== "batch" && !this.d.projects.d.store.projects.attempts(repoId, target).some((a) => a.lane === i.at.lane && a.phase !== "watching"));
    try {
      if (related && (await this.joinPull(related))) return true;
    } catch (error) {
      this.failed(error, [related!.at]);
    }
    const batch = good.filter((i) => i.at.lane === "batch");
    if (batch.length === 0) return moved;
    try {
      return (await this.batch(batch, facts, target)) || moved;
    } catch (error) {
      this.failed(error, batch.map((i) => i.at).filter((at) => this.queue.get(at)?.attempt === null));
      return false;
    }
  }

  private waits(at: Publication | undefined): boolean {
    return (at?.retryAt ?? 0) > this.now();
  }

  /** The branch a batch's pull request goes into. */
  private baseOf(a: Attempt, item: Item): string {
    return a.lane === "batch" ? a.target : item.project.offer.pull!.base;
  }

  /** A change that goes into one open pull request, as a commit of its own. */
  private async joinPull(item: Item): Promise<boolean> {
    const { offer, binding } = item.project;
    const want = offer.pull!;
    const pull = await this.remote.pull(binding.slug, want.number);
    const gone = this.pullProblem(pull, { branch: want.branch, base: want.base, slug: binding.slug });
    if (gone !== undefined) {
      await this.review(item.at, "route", `pull request #${want.number} ${gone}`);
      return true;
    }
    const state = standing(await this.treeAt(binding.slug, pull.headSha), item.project.patch);
    if (state !== "ready") {
      await this.review(item.at, "changed", state === "done" ? "the pull request holds this change already" : "what it changes is different on that pull request now");
      return true;
    }
    // Looked at before a batch is made of it: a yes would be spent on a head the worker is about to move.
    const free = this.d.holdBranch(binding.slug, want.branch);
    if (!free) {
      this.queue.move(item.at, { phase: "queued", reason: "busy_branch" }, this.now());
      return false;
    }
    free();
    return this.freeze([item], { route: "related", branch: want.branch, parent: pull.headSha, lane: item.at.lane, pull: want.number, createsBranch: false });
  }

  private pullProblem(pull: Pull, want: { branch: string; base: string; slug: string }): string | undefined {
    if (pull.state !== "open") return pull.merged ? "was merged before this could join it" : "was closed";
    if (pull.headRepo !== want.slug || pull.branch !== want.branch) return "is on another branch now";
    return pull.base === want.base ? undefined : `goes into \`${pull.base}\` now`;
  }

  /** The changes for the branch itself: into the open housekeeping pull request, or waiting, or out on their own. */
  private async batch(items: Item[], facts: RepoFacts, target: string): Promise<boolean> {
    const { slug, repoId } = items[0]!.project.binding;
    const tip = await this.remote.head(slug, target);
    if (tip === null) throw new RemoteError("refused", "the branch is gone");
    const tree = await this.treeAt(slug, tip);
    const ready: Item[] = [];
    let moved = false;
    for (const item of items) {
      const state = standing(tree, item.project.patch);
      if (state === "ready") ready.push(item);
      else {
        moved = true;
        // The same change by someone else needs no commit, and is not ours to undo later.
        if (state === "done") this.arrived(item.at, false);
        else await this.review(item.at, "changed", "what it changes, or rests on, is different now");
      }
    }
    if (ready.length === 0) return moved;

    const activity = await this.d.projects.activity({ facts }, target);
    if (activity.state === "unknown") {
      for (const { at } of ready) this.retry(at, "unknown");
      return moved;
    }
    const own = this.queue.attempts(repoId, target).filter((a) => a.lane === "batch" && a.phase === "watching" && a.route === "housekeeping" && a.pull !== null);
    // What an open pull request of ours changes already goes first: a second one over the same file would only conflict.
    const free = this.inOrder(ready, (item) => own.every((a) => a.members.every((m) => disjoint(this.item(m)!.project.patch, item.project.patch))));
    for (const item of ready) if (!free.includes(item)) this.queue.move(item.at, { phase: "queued", reason: "overlap" }, this.now());
    if (free.length === 0) return moved;

    const reuse = await this.reusable(own, activity.pulls, slug, target, free);
    if (reuse) return this.freeze(this.compatible(reuse.items, reuse.files), { route: "housekeeping", branch: reuse.pull.branch, parent: reuse.pull.headSha, lane: "batch", pull: reuse.pull.number, createsBranch: false });

    if (activity.state === "busy") {
      const group = this.queue.defer(repoId, target, Math.min(...free.map((i) => i.at.approvedAt)), DEFER_MS);
      if (this.now() < group.dueAt) {
        for (const { at } of free) this.queue.move(at, { phase: "deferred", reason: null, firstDeferredAt: at.firstDeferredAt ?? this.now(), dueAt: group.dueAt, retryAt: null, retries: 0 }, this.now());
        return moved;
      }
    }
    const direct = activity.state === "clear" ? free.filter((i) => this.directly(i)) : [];
    if (direct.length > 0) {
      const chosen = this.compatible(direct);
      const files = chosen.flatMap((i) => i.project.patch.files);
      // Too much together: all of it takes the way the cards gave for that. It is never cut up to fit.
      if (policyProblem(this.d.policy(repoId, target), files) === undefined && (await this.remote.direct(slug, target)).state === "allowed") return this.freeze(chosen, { route: "direct", branch: target, parent: tip, lane: "batch", pull: null, createsBranch: false });
      return this.freeze(chosen, { route: "housekeeping", parent: tip, lane: "batch", pull: null, createsBranch: true });
    }
    return this.freeze(this.compatible(free), { route: "housekeeping", parent: tip, lane: "batch", pull: null, createsBranch: true });
  }

  /** Whether the owner's setting still is the one the card was made under, and it was not refused that way before. */
  private directly({ at, project }: Item): boolean {
    const { binding, offer, patch } = project;
    return offer.allowed.includes("direct") && !this.queue.triedDirect(at) && routeFingerprint({ binding, audience: patch.audience }, offer.allowed, this.d.policy(binding.repoId, binding.target)) === offer.fingerprint;
  }

  /** The changes that may go: one that has to wait holds back those after it that touch what it does. */
  private inOrder(items: Item[], may: (item: Item) => boolean): Item[] {
    const held: Item[] = [];
    return items.filter((item) => {
      const goes = held.every((h) => disjoint(h.project.patch, item.project.patch)) && may(item);
      if (!goes) held.push(item);
      return goes;
    });
  }

  /** The first change and those after it that fit with it: other files, the same allowed ways, and within one commit's limits. */
  private compatible(items: Item[], already: string[] = []): Item[] {
    const chosen: Item[] = [];
    for (const item of items) {
      const files = [...chosen, item].flatMap((i) => i.project.patch.files);
      const fits = files.length <= MAX_WRITES && patchBytes(files) <= MAX_PATCH_BYTES && new Set([...already, ...files.map((f) => f.path)]).size <= MAX_PULL_FILES;
      if (chosen.length > 0 && (!fits || item.project.offer.allowed.join() !== chosen[0]!.project.offer.allowed.join())) continue;
      if (chosen.every((c) => disjoint(c.project.patch, item.project.patch))) chosen.push(item);
    }
    return chosen;
  }

  /** The daemon's own open pull request into the branch, when nothing but its own commits is on it, with the changes that fit there. */
  private async reusable(own: Attempt[], pulls: Pull[], slug: string, target: string, items: Item[]): Promise<{ pull: Pull; files: string[]; items: Item[] } | undefined> {
    for (const pull of pulls) {
      const mine = own.filter((a) => a.pull === pull.number);
      if (mine.length === 0 || pull.base !== target || pull.headRepo !== slug || pull.branch !== mine[0]!.branch) continue;
      const files = [...new Set(mine.flatMap((a) => a.files.map((f) => f.path)))];
      const small = (i: Item) => new Set([...files, ...i.project.patch.files.map((f) => f.path)]).size <= MAX_PULL_FILES;
      if (!items.some(small)) continue;
      // Every commit on it is one of ours, or it is left alone. A commit that takes one back counts among them.
      if (!(await this.onlyOurs(mine[0]!, pull.headSha))) continue;
      const tree = await this.treeAt(slug, pull.headSha);
      // Each against what that pull request holds, which may be behind what it was checked against on the target.
      const fit = this.inOrder(items, (i) => small(i) && standing(tree, i.project.patch) === "ready");
      if (fit.length > 0) return { pull, files, items: fit };
    }
    return undefined;
  }

  /**
   * Whether a branch of the daemon's own holds only its commits, from where it began. Bringing the target in, as GitHub's
   * "Update branch" does, adds nothing of its own: such a merge may differ from the target only in the files we changed.
   */
  private async onlyOurs(a: Pick<Attempt, "repoId" | "slug" | "target" | "branch">, head: string): Promise<boolean> {
    const own = this.queue.attempts(a.repoId, a.target, { ended: true }).filter((o) => o.branch === a.branch && o.commit !== null);
    const first = own.find((o) => o.createsBranch);
    if (!first) return false;
    const files = new Set(own.flatMap((o) => o.files.map((f) => f.path)));
    let at = head;
    for (let i = 0; i < own.length + MAX_HISTORY; i += 1) {
      if (at === first.parent) return true;
      const { parents } = await this.remote.commit(a.slug, at);
      if (parents.length === 2) {
        const merged = parents[1]!;
        if (!(await this.remote.contains(a.slug, a.target, merged))) return false;
        const delta = treeDelta(await this.treeAt(a.slug, merged), await this.treeAt(a.slug, at));
        if (![...delta.keys()].every((path) => files.has(path))) return false;
      } else if (parents.length !== 1 || !own.some((o) => o.commit === at)) return false;
      at = parents[0]!;
    }
    return false;
  }

  /** Writes a batch down with exactly what it will send, and claims its members. */
  private freeze(items: Item[], o: { route: Attempt["route"]; branch?: string; parent: string; lane: string; pull: number | null; createsBranch: boolean }): boolean {
    const id = this.d.newId();
    const { binding } = items[0]!.project;
    const files = items.flatMap((i) => i.project.patch.files.map((f: PatchFile) => ({ path: f.path, mode: f.afterMode, text: f.after }))).sort((a, b) => (a.path < b.path ? -1 : 1));
    const headlines = items.map((i) => i.project.patch.headline);
    return this.queue.freeze(
      {
        id,
        repoId: binding.repoId,
        slug: binding.slug,
        target: binding.target,
        lane: o.lane,
        route: o.route,
        actorId: binding.actorId,
        createsBranch: o.createsBranch,
        branch: o.branch ?? `${BRANCH_PREFIX}${id.replace(/[^a-z0-9]/gi, "").slice(0, 12).toLowerCase()}`,
        parent: o.parent,
        members: items.map((i) => ({ id: i.at.id, revision: i.at.revision })),
        files,
        digest: digest(files),
        marker: `Clots-change: ${id}`,
        headline: headlines.length === 1 ? headlines[0]! : "Update project guidance",
        phase: "frozen",
        commit: null,
        pull: o.pull,
        allowed: [],
        generation: 1,
      },
      this.now(),
    );
  }

  // ---- what is under way

  /** Takes a batch as far as it can go now. */
  private async advance(start: Attempt): Promise<void> {
    if (start.members.some((m) => this.waits(this.queue.get(m)))) return;
    let a = start;
    let release: (() => void) | undefined;
    try {
      if (a.members.some((m) => this.queue.get(m)?.reason === "restored")) return;
      for (let step = 0; step < 12; step += 1) {
        const phase = a.phase;
        if (phase === "frozen") a = await this.clear(a);
        else if (phase === "branch") a = await this.makeBranch(a);
        else if (phase === "commit") {
          if (a.route === "related" && release === undefined) release = await this.takeBranch(a);
          a = await this.commit(a);
        } else if (phase === "committed") a = await this.committed(a);
        else if (phase === "pull") a = await this.openPull(a);
        else {
          await this.watch(a);
          return;
        }
      }
    } catch (error) {
      if (error instanceof Hold) return;
      // Turned down before anything was sent: as a direct commit it takes the other way it was approved for.
      if (error instanceof RemoteError && error.kind === "refused" && a.phase === "commit" && a.route === "direct" && this.queue.abandon(a, this.now())) return;
      if (error instanceof RemoteError && error.kind === "refused" && (a.phase === "frozen" || a.phase === "branch") && this.queue.abandon(a, this.now(), () => ({ phase: "blocked", reason: "refused" }))) return;
      this.failed(error, a.members);
    } finally {
      release?.();
    }
  }

  /** The branch without a worker on it, for as long as it is written to. */
  private async takeBranch(a: Attempt): Promise<() => void> {
    if (await this.d.merging(a.slug, a.pull!)) return this.pause(a, "merging");
    return this.d.holdBranch(a.slug, a.branch) ?? this.pause(a, "busy_branch");
  }

  private pause(a: Attempt, reason: string): never {
    for (const m of a.members) this.queue.move(m, { phase: "claimed", reason }, this.now());
    throw new Hold();
  }

  /** Lets a batch go that nothing went out of, saying why of the member it is about; the others are queued again. */
  private drop(a: Attempt, about?: { ref: ProposalRef; change: { phase: Publication["phase"]; reason: string | null } }): never {
    this.queue.abandon(a, this.now(), (p) => (about && sameRef(p, about.ref) ? about.change : { phase: "queued", reason: null }));
    throw new Hold();
  }

  private step(a: Attempt, change: Parameters<Publisher["queue"]["step"]>[1]): Attempt {
    const next = this.queue.step(a, change, this.now());
    // Someone else took it over, or let it go.
    if (!next) throw new Hold();
    return next;
  }

  /**
   * The rules in force for each member, looked at again right before every write. A deny always wins over a yes given before, and a
   * rule that asks and had no yes for this batch is not passed over because the batch was checked before it was there.
   */
  private unruly(a: Attempt): { item: Item; reason: "denied" | "permission" } | undefined {
    for (const item of a.members.flatMap((m) => this.item(m) ?? [])) {
      const verdict = this.verdict(a, item, a.createsBranch);
      if ("deny" in verdict) return { item, reason: "denied" };
      if (verdict.ask.some((r) => !a.allowed.includes(`${item.at.id}:${r.rule}`))) return { item, reason: "permission" };
    }
    return undefined;
  }

  /** Lets go of a batch the rules stop: a deny holds its member back, and a rule that asks gets to ask in the next one. */
  private dropUnruly(a: Attempt): void {
    const found = this.unruly(a);
    if (found) this.drop(a, found.reason === "denied" ? { ref: found.item.at, change: { phase: "blocked", reason: "denied" } } : undefined);
  }

  private verdict(a: Attempt, item: Item, opensPull: boolean) {
    return publicationVerdict(this.d.projects.d.rules(item.at.clot), publicationCalls({ route: a.route, branch: a.branch, opensPull, files: item.project.patch.files.map((f) => ({ path: f.path, removed: f.after === null })) }));
  }

  /** A frozen batch: everything it rests on once more, then the owner's rules. Its first intent is written with the yes it uses. */
  private async clear(a: Attempt): Promise<Attempt> {
    const items = a.members.flatMap((m) => this.item(m) ?? []);
    if (items.length !== a.members.length) this.drop(a);
    for (const item of items) {
      const local = this.localProblem(item);
      if (local !== undefined) this.drop(a, { ref: item.at, change: { phase: "blocked", reason: local } });
    }
    const facts = await this.facts(items[0]!.project);
    if (items.some((i) => this.bindingProblem(i.project, facts) !== undefined)) this.drop(a);
    // Where it goes has to be as it was when it was frozen, and the way there still the one that was approved.
    const head = await this.remote.head(a.slug, a.createsBranch ? a.target : a.branch);
    if (head !== a.parent) this.drop(a);
    if (a.pull !== null) {
      const pull = await this.remote.pull(a.slug, a.pull);
      if (this.pullProblem(pull, { branch: a.branch, base: this.baseOf(a, items[0]!), slug: a.slug }) !== undefined || pull.headSha !== a.parent) this.drop(a);
    } else {
      const activity = await this.d.projects.activity({ facts }, a.target);
      const due = this.queue.group(a.repoId, a.target)?.dueAt;
      if (activity.state === "unknown" || (activity.state === "busy" && (a.route === "direct" || due === undefined || this.now() < due))) this.drop(a);
      if (a.route === "direct" && (items.some((i) => !this.directly(i)) || (await this.remote.direct(a.slug, a.target)).state !== "allowed")) this.drop(a);
    }

    const keys: string[] = [];
    const allowed: string[] = [];
    let waits = false;
    for (const item of items) {
      // Cancelled while GitHub or a card was waited for: nothing more is written for it, and the others are queued again.
      this.stillHeld(a);
      const verdict = this.verdict(a, item, a.createsBranch);
      if ("deny" in verdict) this.drop(a, { ref: item.at, change: { phase: "blocked", reason: "denied" } });
      if (verdict.ask.length === 0) continue;
      const rules = verdict.ask.map((r) => r.rule);
      // Bound to all it was asked about: anything else needs a yes of its own.
      const key = digest([item.at.clot, a.actorId, item.at.id, item.at.revision, a.id, a.route, item.project.patch.files.map((f) => f.path), a.branch, a.parent, a.digest, rules]);
      const state = this.queue.grant(key);
      if (state === "granted") {
        keys.push(key);
        allowed.push(...rules.map((rule) => `${item.at.id}:${rule}`));
        continue;
      }
      if (state === "declined" || state === "expired" || state === "used") this.drop(a, { ref: item.at, change: { phase: state === "expired" ? "expired" : "declined", reason: null } });
      waits = true;
      if (state === undefined) {
        this.queue.asked(key, item.at, a.id, this.now());
        this.queue.move(item.at, { phase: "asking", reason: null }, this.now());
      }
      // Asked again only where the question never reached the chat: it is the same one, by its key.
      await this.d.ask(item.at.clot, { key, proposal: item.at.id, revision: item.at.revision, attempt: a.id, operation: a.route, repository: a.slug, branch: a.branch, target: a.target, title: item.p.text.title, ...(item.project.inverse ? { subject: this.d.projects.named(item.p) } : {}), paths: item.project.patch.files.map((f) => f.path), rules, approvedAt: item.at.approvedAt });
    }
    this.stillHeld(a);
    if (waits) throw new Hold();
    return this.store.inTransaction(() => {
      if (!this.queue.use(keys)) throw new Hold();
      const next = this.step(a, { phase: a.createsBranch ? "branch" : "commit", allowed });
      for (const m of a.members) this.queue.move(m, { phase: "claimed", reason: null, retryAt: null, retries: 0 }, this.now());
      return next;
    });
  }

  /** Stops at a batch that was let go of, and takes back a question that was still being put when it was. */
  private stillHeld(a: Attempt): void {
    if (this.queue.active(a)) return;
    void this.d.withdrawAsks(a.id, "what it would publish changed").catch(() => undefined);
    throw new Hold();
  }

  /** The new branch, at exactly the commit the change was checked against. */
  private async makeBranch(a: Attempt): Promise<Attempt> {
    const at = await this.remote.head(a.slug, a.branch);
    if (at === null) {
      this.dropUnruly(a);
      if ((await this.remote.head(a.slug, a.target)) !== a.parent) this.drop(a);
      // Its name was taken in between: it is not ours, and is left alone.
      if ((await this.remote.createBranch(a.slug, a.branch, a.parent)) === "exists" && (await this.remote.head(a.slug, a.branch)) !== a.parent) this.drop(a);
    }
    return this.step(a, { phase: "commit" });
  }

  /** Whether a commit did exactly what was approved, on top of the commit it was to go on. */
  private async exact(a: Attempt, sha: string): Promise<boolean> {
    const facts = await this.remote.commit(a.slug, sha);
    if (facts.parents.length !== 1 || facts.parents[0] !== a.parent || !facts.message.includes(a.marker)) return false;
    const delta = treeDelta(await this.treeAt(a.slug, a.parent), await this.treeAt(a.slug, sha));
    return delta.size === a.files.length && a.files.every((f) => delta.has(f.path) && (f.text === null ? delta.get(f.path) === undefined : delta.get(f.path)?.oid === blobOid(f.text) && delta.get(f.path)?.mode === f.mode));
  }

  /** The batch's own commit in a branch's history, by what it did and not by its marker alone. */
  private async find(a: Attempt, head: string): Promise<string | undefined> {
    for (let at = head, i = 0; i < MAX_HISTORY && at !== a.parent; i += 1) {
      const facts = await this.remote.commit(a.slug, at);
      if (facts.message.includes(a.marker) && facts.parents[0] === a.parent) return (await this.exact(a, at)) ? at : undefined;
      if (facts.parents[0] === undefined) return undefined;
      at = facts.parents[0];
    }
    return undefined;
  }

  private async commit(a: Attempt): Promise<Attempt> {
    const head = await this.remote.head(a.slug, a.branch);
    let sha: string | undefined;
    if (head === a.parent) {
      this.unlessRefused(a);
      for (const m of a.members) {
        const item = this.item(m)!;
        const problem = this.localProblem(item);
        // The branch may be there by now, empty; nothing of the change is.
        if (problem !== undefined) this.drop(a, { ref: m, change: { phase: "blocked", reason: problem } });
      }
      await this.stillAllowed(a);
      try {
        sha = await this.remote.commitOn(a.slug, { branch: a.branch, expected: a.parent, headline: a.headline, body: this.body(a), files: a.files });
      } catch (error) {
        // The branch moved first. Whether by this very commit, with its answer lost, is looked at next.
        if (!(error instanceof RemoteError) || error.kind !== "stale") throw error;
      }
      if (sha !== undefined && !(await this.exact(a, sha))) return this.orphaned(a, "conflict", UNEXPECTED);
    }
    sha ??= await this.ours(a);
    if (sha === undefined) {
      if (a.createsBranch) return this.orphaned(a, "conflict", UNEXPECTED);
      if (a.route !== "direct" && !(await this.remote.contains(a.slug, a.branch, a.parent))) return this.orphaned(a);
      this.drop(a);
    }
    // All of it or none: a stop in between would leave members that never learn of their commit.
    return this.store.inTransaction(() => {
      const next = this.step(a, { phase: "committed", commit: sha });
      for (const m of a.members) this.queue.move(m, { phase: "committed", reason: null, branch: a.branch, commit: sha, owned: true, ...(a.pull === null ? {} : { pull: a.pull }) }, this.now());
      if (a.route === "related") this.queue.advance(a.repoId, a.branch, sha);
      return next;
    });
  }

  /** Who publishes, who can read it, the pull request and, for a direct commit, the owner's setting: as they are at the moment it is sent. */
  private async stillAllowed(a: Attempt): Promise<void> {
    const items = a.members.map((m) => this.item(m)!);
    const facts = await this.facts(items[0]!.project);
    const direct = a.route !== "direct" || (await this.remote.direct(a.slug, a.target)).state === "allowed";
    // It may have been closed or turned elsewhere since the batch was made, with its head where it was.
    if (a.pull !== null) {
      const pull = await this.remote.pull(a.slug, a.pull);
      if (this.pullProblem(pull, { branch: a.branch, base: this.baseOf(a, items[0]!), slug: a.slug }) !== undefined || pull.headSha !== a.parent) this.drop(a);
    }
    // The daemon's own answers last, so that nothing is awaited between them and the commit.
    const small = a.route !== "direct" || (items.every((i) => this.directly(i)) && policyProblem(this.d.policy(a.repoId, a.target), items.flatMap((i) => i.project.patch.files)) === undefined);
    if (!direct || !small || items.some((i) => this.bindingProblem(i.project, facts) !== undefined || this.localProblem(i) !== undefined)) this.drop(a);
    this.dropUnruly(a);
  }

  /** GitHub turned it down: the same request is not made again before the owner says to try. */
  private unlessRefused(a: Attempt): void {
    if (a.members.some((m) => this.queue.get(m)?.reason === "refused")) throw new Hold();
  }

  private async ours(a: Attempt): Promise<string | undefined> {
    const head = await this.remote.head(a.slug, a.branch);
    return head === null || head === a.parent ? undefined : this.find(a, head);
  }

  /** Stops short of the next step while a rule or a look at it stands in the way. What is there stays. */
  private stuck(a: Attempt, reason: string): never {
    for (const m of a.members) this.queue.move(m, { phase: "blocked", reason, branch: a.branch, retryAt: null }, this.now());
    throw new Hold();
  }

  private async orphaned(a: Attempt, reason = "orphaned", why = "its branch was rewritten and the commit is gone"): Promise<never> {
    this.queue.end(a, this.now());
    // Only where the commit is gone: one that sits on a pull request going elsewhere is still the worker's to keep.
    if (reason === "orphaned" && a.commit !== null) this.queue.unadvance(a.repoId, a.branch, a.commit);
    for (const m of a.members) await this.review(m, reason, why);
    throw new Hold();
  }

  /** What is published says only what changed: no reason, person or Clot is named. */
  private body(a: Attempt): string {
    const lines = a.members.flatMap((m) => this.item(m)?.project.patch.headline ?? []);
    return [...(lines.length > 1 ? [lines.map((line) => `- ${line}`).join("\n")] : []), a.marker].join("\n\n");
  }

  private async committed(a: Attempt): Promise<Attempt> {
    if (a.createsBranch) return this.step(a, { phase: "pull" });
    return this.step(a, { phase: "watching" });
  }

  /** The pull request for a new branch. It names no commit, so what the branch holds is looked at before and right after. */
  private async openPull(a: Attempt): Promise<Attempt> {
    const known = (await this.remote.pullsOf(a.slug, a.branch)).filter((p) => p.base === a.target).sort((x, y) => y.number - x.number);
    const there = known.find((p) => p.state === "open") ?? known[0];
    if (there) return this.adopt(a, there);
    const head = await this.remote.head(a.slug, a.branch);
    if (head === null) return this.orphaned(a, "gone", "its branch was deleted before a pull request was open");
    if (head !== a.commit) return this.orphaned(a, "conflict", UNEXPECTED);
    this.unlessRefused(a);
    const stopped = this.unruly(a);
    if (stopped) return this.stuck(a, stopped.reason);
    if (a.members.some((m) => this.localProblem(this.item(m)!) !== undefined)) return this.stuck(a, this.localProblem(this.item(a.members[0]!)!) ?? "unreadable");
    return this.adopt(a, await this.remote.openPull(a.slug, { branch: a.branch, base: a.target, title: a.headline, body: this.body(a) }));
  }

  private async adopt(a: Attempt, pull: Pull): Promise<Attempt> {
    if (pull.headRepo !== a.slug || pull.branch !== a.branch || pull.base !== a.target || (pull.state === "open" && !(await this.onlyOurs(a, pull.headSha)))) return this.orphaned(a, "conflict", UNEXPECTED);
    return this.store.inTransaction(() => {
      const next = this.step(a, { phase: "watching", pull: pull.number });
      for (const m of a.members) this.queue.move(m, { pull: pull.number, ...(pull.state === "open" ? { phase: "pr_open" as const, reason: null } : {}) }, this.now());
      return next;
    });
  }

  /** The change is on the branch it is for. */
  private arrived(ref: ProposalRef, owned: boolean): void {
    this.store.inTransaction(() => {
      if (!this.queue.move(ref, { phase: "available", reason: null, owned, retryAt: null }, this.now())) return;
      this.store.improvements.applied(ref, this.now());
      const of = this.d.service.get(ref)?.project?.inverse?.of;
      if (of) this.queue.move(of, { phase: "cancelled", reason: "undone" }, this.now());
      if (of) this.store.improvements.ended(of, "undone");
    });
  }

  private over(ref: ProposalRef, phase: "closed", reason: string | null): void {
    this.store.inTransaction(() => {
      if (this.queue.move(ref, { phase, reason, retryAt: null }, this.now())) this.store.improvements.ended(ref, phase);
    });
  }

  /** What became of a commit since: on its pull request, or on the branch it is for. */
  private async watch(a: Attempt): Promise<void> {
    const open = this.queue.members(a.id).filter((m) => !TERMINAL.includes(m.phase));
    if (open.length === 0) return this.queue.end(a, this.now());
    if (a.pull === null) return this.landed(a, open);
    const pull = await this.remote.pull(a.slug, a.pull);
    const base = this.baseOf(a, this.item(open[0]!)!);
    if (pull.state === "open") {
      if (pull.base !== base || pull.branch !== a.branch || pull.headRepo !== a.slug) return this.orphaned(a, "route", `pull request #${a.pull} goes somewhere else now`);
      if (!(await this.remote.contains(a.slug, a.branch, a.commit!))) return this.orphaned(a);
      // A branch of the daemon's own holds its commits and nothing else, unless one of them is only now being accounted for.
      const settling = this.queue.attempts(a.repoId, a.target).some((o) => o.branch === a.branch && o.phase === "commit");
      if (a.lane === "batch" && !settling && !(await this.onlyOurs(a, pull.headSha))) return this.orphaned(a, "conflict", UNEXPECTED);
      const checks = await this.remote.checks(a.slug, pull.headSha);
      // An answer about a head that moved meanwhile is about nothing any more.
      if ((await this.remote.head(a.slug, a.branch)) !== pull.headSha) return;
      const failed = checks.state === "failed";
      for (const m of open) this.queue.move(m, { phase: failed ? "blocked" : "pr_open", reason: failed ? "checks" : checks.state === "unknown" ? "checks_unknown" : null, retryAt: null, retries: 0 }, this.now());
      return;
    }
    if (!pull.merged) {
      for (const m of open) this.over(m, "closed", null);
      return this.queue.end(a, this.now());
    }
    if (pull.base !== base) return this.orphaned(a, "route", `pull request #${a.pull} was merged somewhere else`);
    for (const m of open) this.queue.move(m, { phase: "merged", reason: null, retryAt: null }, this.now());
    return this.landed(a, open);
  }

  /** Looks at the branch itself: a merge that was reported, squashed or not, proves nothing about what it holds. */
  private async landed(a: Attempt, open: Publication[]): Promise<void> {
    const tip = await this.remote.head(a.slug, a.target);
    if (tip === null) throw new RemoteError("incomplete", "the branch is gone");
    const tree = await this.treeAt(a.slug, tip);
    for (const m of open) {
      const { project } = this.item(m)!;
      if (standing(tree, project.patch) === "done") {
        this.arrived(m, true);
        continue;
      }
      // Taken back in the same pull request: the commit that did so says what became of both.
      if (this.queue.open(a.repoId, a.target).some((o) => o.pull === a.pull && this.item(o)?.project.inverse && sameRef(this.item(o)!.project.inverse!.of, m))) continue;
      await this.review(m, "changed", "it was published, but the branch holds something else in its place now");
    }
    if (this.queue.members(a.id).every((m) => TERMINAL.includes(m.phase))) this.queue.end(a, this.now());
  }

  // ---- after a restore

  /**
   * What a restored backup left unfinished, looked at without sending anything: what turns out to be published is taken up
   * from there, and everything else needs a new card. Why nothing goes on by itself: the copy cannot say what was cancelled
   * after it was made. False while that look is not finished.
   */
  private async restored(repoId: string, target: string): Promise<boolean> {
    const held = this.queue.open(repoId, target).filter((p) => p.reason === "restored");
    if (held.length === 0) return true;
    try {
      for (const a of this.queue.attempts(repoId, target)) {
        const mine = held.filter((p) => p.attempt === a.id);
        if (mine.length === 0) continue;
        const found = a.phase === "frozen" ? undefined : await this.trace(a);
        if (!found) {
          this.queue.abandon(a, this.now(), () => ({ phase: "blocked", reason: "restored" }));
          continue;
        }
        this.step(a, { phase: found.pull !== null || !a.createsBranch ? "watching" : "pull", commit: found.commit, pull: found.pull });
        for (const m of mine) this.queue.move(m, { phase: "committed", reason: null, branch: a.branch, commit: found.commit, pull: found.pull, owned: true }, this.now());
      }
      const rest = this.queue.open(repoId, target).filter((p) => p.reason === "restored");
      if (rest.length === 0) return true;
      const first = this.item(rest[0]!)!;
      const tip = await this.remote.head(first.project.binding.slug, target);
      if (tip === null) return false;
      const tree = await this.treeAt(first.project.binding.slug, tip);
      for (const at of rest) {
        if (standing(tree, this.item(at)!.project.patch) === "done") this.arrived(at, false);
        else await this.review(at, "restored", "Clots was restored from a backup, which cannot say what you decided after it was made");
      }
      return true;
    } catch (error) {
      if (error instanceof Hold) return false;
      if (!(error instanceof RemoteError)) throw error;
      // Still held, as nothing is known: looked at again with the next refresh.
      if (error.kind === "throttled") this.failed(error, []);
      return false;
    }
  }

  /** The commit and the pull request a batch made, found by what they are. */
  private async trace(a: Attempt): Promise<{ commit: string; pull: number | null } | undefined> {
    const pulls = a.pull !== null ? [await this.remote.pull(a.slug, a.pull)] : a.createsBranch ? (await this.remote.pullsOf(a.slug, a.branch)).filter((p) => p.base === a.target) : [];
    const pull = pulls.find((p) => p.state === "open") ?? pulls.find((p) => p.merged) ?? pulls[0];
    for (const head of new Set([await this.remote.head(a.slug, a.branch), pull?.headSha])) {
      const commit = head == null ? undefined : await this.find(a, head);
      if (commit) return { commit, pull: pull?.number ?? null };
    }
    return undefined;
  }

  // ---- what is said

  /** Tells each chat what became of its change, once for each step, and only the latest of several. */
  private async say(): Promise<void> {
    const unsaid = this.queue.unsaid();
    for (const [i, m] of unsaid.entries()) {
      const later = unsaid.slice(i + 1).some((o) => sameRef(o.ref, m.ref));
      const p = this.d.service.get(m.ref);
      const status = p && this.d.projects.status(p, this.queue.get(m.ref));
      if (!later && p?.project && status && this.d.clots().includes(m.clot)) {
        const shown = this.d.projects.visible(m.clot, p.project);
        const text = `${shown ? `“${p.text.title}”` : "A project change"}: ${status.text}${status.action ? ` ${status.action}` : ""}`;
        // The chat keeps one message by this id, so a stop between the two says nothing twice.
        await this.d.post(m.clot, m.id, text, m.ref);
        this.store.inTransaction(() => {
          this.store.improvements.queueOrigin(m.clot, p.id, p.revision, this.store.nextCounter("proposal-transition"), `Your project proposal #${p.id}${shown ? ` (${this.d.projects.named(p)})` : ""}: ${status.text}`);
          this.queue.said(m.id);
        });
      } else this.queue.said(m.id);
    }
  }
}
