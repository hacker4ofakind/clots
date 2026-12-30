import type Database from "better-sqlite3";
import type { ProposalRef } from "../types.js";
import { TERMINAL, UNSENT, type Phase, type ProjectRevision, type RouteKind, type Visibility } from "./types.js";

/**
 * The durable side of project changes: what each approved one is waiting for or came to, the batches with what they were
 * about to do, the owner's yes to a permission rule, and what the owner said about a subject whichever Clot raised it.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS project_revisions (
  improvement_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  repo_id TEXT NOT NULL,
  target TEXT NOT NULL,
  identity TEXT NOT NULL,
  subjects TEXT NOT NULL,
  PRIMARY KEY (improvement_id, revision)
);
CREATE INDEX IF NOT EXISTS project_revisions_target ON project_revisions (repo_id, target);
CREATE TABLE IF NOT EXISTS project_publications (
  improvement_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  clot TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  target TEXT NOT NULL,
  lane TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'queued',
  reason TEXT,
  approved_at INTEGER NOT NULL,
  first_deferred_at INTEGER,
  due_at INTEGER,
  attempt TEXT,
  branch TEXT,
  commit_sha TEXT,
  pull_number INTEGER,
  owned INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER,
  retries INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (improvement_id, revision)
);
CREATE INDEX IF NOT EXISTS project_publications_phase ON project_publications (phase);
CREATE TABLE IF NOT EXISTS project_groups (
  repo_id TEXT NOT NULL,
  target TEXT NOT NULL,
  first_deferred_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, target)
);
CREATE TABLE IF NOT EXISTS project_attempts (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  target TEXT NOT NULL,
  data TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  ended INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_grants (
  key TEXT PRIMARY KEY,
  improvement_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  attempt TEXT NOT NULL,
  state TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_suppressions (
  repo_id TEXT NOT NULL,
  target TEXT NOT NULL,
  subject TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, target, subject)
);
CREATE TABLE IF NOT EXISTS project_inspections (
  clot TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  path TEXT NOT NULL,
  revision TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (clot, repo_id, path)
);
CREATE TABLE IF NOT EXISTS project_repos (
  repo_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  visibility TEXT NOT NULL,
  all_contributors INTEGER NOT NULL DEFAULT 0,
  review_since INTEGER,
  review_why TEXT
);
CREATE TABLE IF NOT EXISTS project_messages (
  id TEXT PRIMARY KEY,
  improvement_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  phase TEXT NOT NULL,
  clot TEXT NOT NULL,
  posted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS project_advances (
  repo_id TEXT NOT NULL,
  branch TEXT NOT NULL,
  sha TEXT NOT NULL,
  told INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo_id, branch)
);
`;

/** Written into a backup's copy of the database by deploy/backup.sh: the next daemon to open it holds everything back first. */
export const RESTORED_KEY = "project:restored";

type Row = Record<string, any>;

export interface Publication extends ProposalRef {
  clot: string;
  repoId: string;
  target: string;
  /** "batch", or "pr:<number>" for a change that joins one pull request. */
  lane: string;
  phase: Phase;
  reason: string | null;
  approvedAt: number;
  /** When it first had to wait for other work, and when it stops waiting. */
  firstDeferredAt: number | null;
  dueAt: number | null;
  attempt: string | null;
  branch: string | null;
  commit: string | null;
  pull: number | null;
  /** Whether the commit is the daemon's own: what others did is never undone as ours. */
  owned: boolean;
  retryAt: number | null;
  retries: number;
  updatedAt: number;
}

/** What a batch is about to do or did, written before each step on GitHub. Its members and files never change. */
export interface Attempt {
  id: string;
  repoId: string;
  slug: string;
  target: string;
  lane: string;
  route: RouteKind;
  actorId: string;
  /** Whether the branch is one the daemon makes, or made. */
  createsBranch: boolean;
  branch: string;
  /** The commit it goes on top of. */
  parent: string;
  members: ProposalRef[];
  files: { path: string; mode: "100644" | "120000" | null; text: string | null }[];
  digest: string;
  marker: string;
  headline: string;
  phase: "frozen" | "branch" | "commit" | "committed" | "pull" | "watching";
  commit: string | null;
  pull: number | null;
  /** The rules that ask which the owner said yes to for this batch, each as `<proposal>:<rule>`. Any other has to ask first. */
  allowed: string[];
  /** Fences what an earlier process or a slower callback still thinks it may do. */
  generation: number;
}

type Change = Partial<Omit<Publication, "id" | "revision" | "clot" | "repoId" | "target" | "lane" | "approvedAt" | "updatedAt">>;
const COLUMN: Record<keyof Change, string> = { phase: "phase", reason: "reason", firstDeferredAt: "first_deferred_at", dueAt: "due_at", attempt: "attempt", branch: "branch", commit: "commit_sha", pull: "pull_number", owned: "owned", retryAt: "retry_at", retries: "retries" };

const toPublication = (r: Row): Publication => ({
  id: r.improvement_id,
  revision: r.revision,
  clot: r.clot,
  repoId: r.repo_id,
  target: r.target,
  lane: r.lane,
  phase: r.phase,
  reason: r.reason,
  approvedAt: r.approved_at,
  firstDeferredAt: r.first_deferred_at,
  dueAt: r.due_at,
  attempt: r.attempt,
  branch: r.branch,
  commit: r.commit_sha,
  pull: r.pull_number,
  owned: r.owned === 1,
  retryAt: r.retry_at,
  retries: r.retries,
  updatedAt: r.updated_at,
});

const list = (phases: readonly Phase[]) => phases.map((p) => `'${p}'`).join(", ");

export type GrantState = "asked" | "granted" | "declined" | "expired" | "used";

export class ProjectStore {
  private listeners = new Set<(p: Publication) => void>();
  private voided = new Set<(attempt: string) => void>();

  constructor(
    private db: Database.Database,
    private s: { getState(key: string): string | undefined; deleteState(key: string): void; nextCounter(key: string): number },
  ) {
    db.exec(SCHEMA);
    this.quarantine();
  }

  /**
   * A database copied out of a backup says nothing of what happened after it was made: a change may have been published,
   * cancelled or turned down since. Before anything can resume, all of it is held for a look at GitHub and a new card, and
   * no yes to a permission rule stands.
   */
  private quarantine(): void {
    if (this.s.getState(RESTORED_KEY) === undefined) return;
    this.db.transaction(() => {
      this.db.prepare(`UPDATE project_publications SET phase = 'blocked', reason = 'restored', retry_at = NULL WHERE phase NOT IN (${list(TERMINAL)})`).run();
      this.db.prepare("DELETE FROM project_grants").run();
      this.db.prepare("UPDATE project_attempts SET generation = generation + 1, data = json_set(data, '$.allowed', json('[]'))").run();
      this.s.deleteState(RESTORED_KEY);
    })();
  }

  /** Told of every publication that moved on, once it is committed. */
  onChange(listener: (p: Publication) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Told of a batch whose unanswered questions no longer stand. */
  onVoided(listener: (attempt: string) => void): void {
    this.voided.add(listener);
  }

  /** A batch that ended takes no answer any more. */
  private void(attempt: string): void {
    if (this.db.prepare("DELETE FROM project_grants WHERE attempt = ? AND state = 'asked'").run(attempt).changes === 0) return;
    queueMicrotask(() => {
      // What ended it may have been rolled back with the rest of its transaction, and then the question still stands.
      if (this.db.prepare("SELECT ended FROM project_attempts WHERE id = ?").pluck().get(attempt) !== 1) return;
      for (const listener of this.voided) listener(attempt);
    });
  }

  // ---- revisions, and what stands against a subject

  record(ref: ProposalRef, r: ProjectRevision, identity: string): void {
    this.db.prepare("INSERT OR REPLACE INTO project_revisions (improvement_id, revision, repo_id, target, identity, subjects) VALUES (?, ?, ?, ?, ?, ?)").run(ref.id, ref.revision, r.binding.repoId, r.binding.target, identity, JSON.stringify(r.patch.subjects));
  }

  /** A proposal, of any Clot, for exactly this change that is still open or on its way. */
  equivalent(identity: string, except?: number): { id: number; revision: number; clot: string } | undefined {
    return this.db
      .prepare(
        `SELECT p.improvement_id AS id, p.revision, i.clot FROM project_revisions p JOIN improvement_revisions r ON r.improvement_id = p.improvement_id AND r.revision = p.revision JOIN improvements i ON i.id = p.improvement_id
         WHERE p.identity = ? AND p.improvement_id != ? AND (r.decision = 'pending' OR (r.decision = 'approved' AND r.effect = 'applying')) LIMIT 1`,
      )
      .get(identity, except ?? -1) as { id: number; revision: number; clot: string } | undefined;
  }

  /** The proposals of any Clot about one of these subjects, for what the owner said to them. */
  about(repoId: string, target: string, subjects: string[]): ProposalRef[] {
    const rows = this.db.prepare("SELECT improvement_id AS id, revision, subjects FROM project_revisions WHERE repo_id = ? AND target = ? ORDER BY improvement_id, revision").all(repoId, target) as (ProposalRef & { subjects: string })[];
    return rows.filter((r) => (JSON.parse(r.subjects) as string[]).some((s) => subjects.includes(s))).map(({ id, revision }) => ({ id, revision }));
  }

  suppress(repoId: string, target: string, subjects: string[], at: number): void {
    const add = this.db.prepare("INSERT OR REPLACE INTO project_suppressions (repo_id, target, subject, at) VALUES (?, ?, ?, ?)");
    for (const subject of subjects) add.run(repoId, target, subject, at);
  }

  suppression(repoId: string, target: string, subjects: string[]): { at: number } | undefined {
    const rows = this.db.prepare("SELECT subject, at FROM project_suppressions WHERE repo_id = ? AND target = ?").all(repoId, target) as { subject: string; at: number }[];
    const at = rows.filter((r) => subjects.includes(r.subject)).map((r) => r.at);
    return at.length === 0 ? undefined : { at: Math.max(...at) };
  }

  rescind(repoId: string, target: string, subjects: string[]): void {
    const drop = this.db.prepare("DELETE FROM project_suppressions WHERE repo_id = ? AND target = ? AND subject = ?");
    for (const subject of subjects) drop.run(repoId, target, subject);
  }

  // ---- the queue

  /** Whether the owner has ever approved a change to a project. */
  approvedAny(): boolean {
    return this.db.prepare("SELECT 1 FROM project_publications LIMIT 1").get() !== undefined;
  }

  enqueue(ref: ProposalRef, r: ProjectRevision, clot: string, now: number): void {
    const lane = r.offer.primary === "related" ? `pr:${r.offer.pull!.number}` : "batch";
    this.db.prepare("INSERT INTO project_publications (improvement_id, revision, clot, repo_id, target, lane, approved_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(ref.id, ref.revision, clot, r.binding.repoId, r.binding.target, lane, now, now);
    this.told(ref);
  }

  /** Whether a change was refused as a direct commit before: it goes on the way its card gave for that. */
  triedDirect(ref: ProposalRef): boolean {
    return (this.db.prepare("SELECT data FROM project_attempts WHERE ended = 1 AND data LIKE '%\"route\":\"direct\"%'").pluck().all() as string[]).some((data) => (JSON.parse(data) as Attempt).members.some((m) => m.id === ref.id && m.revision === ref.revision));
  }

  get(ref: ProposalRef): Publication | undefined {
    const r = this.db.prepare("SELECT * FROM project_publications WHERE improvement_id = ? AND revision = ?").get(ref.id, ref.revision) as Row | undefined;
    return r && toPublication(r);
  }

  /** The newest publication of a proposal, whichever of its revisions was approved. */
  latest(id: number): Publication | undefined {
    const r = this.db.prepare("SELECT * FROM project_publications WHERE improvement_id = ? ORDER BY revision DESC LIMIT 1").get(id) as Row | undefined;
    return r && toPublication(r);
  }

  /** What is not over, in the order it was approved. */
  open(repoId?: string, target?: string): Publication[] {
    const all = (this.db.prepare(`SELECT * FROM project_publications WHERE phase NOT IN (${list(TERMINAL)}) ORDER BY approved_at, improvement_id`).all() as Row[]).map(toPublication);
    return all.filter((p) => (repoId === undefined || p.repoId === repoId) && (target === undefined || p.target === target));
  }

  members(attempt: string): Publication[] {
    return (this.db.prepare("SELECT * FROM project_publications WHERE attempt = ? ORDER BY improvement_id").all(attempt) as Row[]).map(toPublication);
  }

  /**
   * Moves a publication on, with the message its chat gets for it in the same commit. Nothing is said of a change that
   * is none; `say` overrules that for a reason the line has already, or is to have without a message. False when it was over
   * already.
   */
  move(ref: ProposalRef, change: Change, now: number, say?: boolean): boolean {
    return this.db.transaction(() => {
      const was = this.get(ref);
      if (!was || TERMINAL.includes(was.phase)) return false;
      const entries = Object.entries(change).filter(([key, value]) => was[key as keyof Change] !== value) as [keyof Change, unknown][];
      if (entries.length === 0) return true;
      this.db
        .prepare(`UPDATE project_publications SET ${entries.map(([key]) => `${COLUMN[key]} = ?`).join(", ")}, updated_at = ? WHERE improvement_id = ? AND revision = ?`)
        .run(...entries.map(([, value]) => (typeof value === "boolean" ? (value ? 1 : 0) : value)), now, ref.id, ref.revision);
      const phase = change.phase ?? was.phase;
      const said = phase !== was.phase || (change.reason !== undefined && change.reason !== was.reason);
      // Being taken into a batch, or put back in the queue, is the daemon's own business; so is a reason that went away.
      const silent = phase === "claimed" || (change.reason == null && (phase === "queued" || phase === was.phase));
      if ((say ?? said) && !silent) this.db.prepare("INSERT INTO project_messages (id, improvement_id, revision, phase, clot) VALUES (?, ?, ?, ?, ?)").run(`project:${ref.id}:${ref.revision}:${this.s.nextCounter("project-message")}`, ref.id, ref.revision, phase, was.clot);
      if (said) this.told(ref);
      return true;
    })();
  }

  private told(ref: ProposalRef): void {
    queueMicrotask(() => {
      const p = this.get(ref);
      if (p) for (const listener of this.listeners) listener(p);
    });
  }

  /** Whether nothing of it can be on GitHub: no batch holds it, or one that has not written its first intent. */
  unsent(p: Publication): boolean {
    if (p.attempt === null) return UNSENT.includes(p.phase) && p.reason !== "restored";
    return this.attempt(p.attempt)?.phase === "frozen" && p.reason !== "restored";
  }

  /** Takes back a change nothing of which is out. Only one of this and the batch's first intent can win. */
  cancel(ref: ProposalRef, now: number): boolean {
    return this.db.transaction(() => {
      const p = this.get(ref);
      if (!p || !this.unsent(p)) return false;
      const held = p.attempt === null ? undefined : this.attempt(p.attempt);
      if (held) this.abandon(held, now);
      return this.move(ref, { phase: "cancelled", reason: null }, now);
    })();
  }

  /** What is yet to be said in the chats, oldest first. */
  unsaid(): { id: string; ref: ProposalRef; phase: Phase; clot: string }[] {
    return (this.db.prepare("SELECT * FROM project_messages WHERE posted = 0 ORDER BY rowid").all() as Row[]).map((r) => ({ id: r.id, ref: { id: r.improvement_id, revision: r.revision }, phase: r.phase, clot: r.clot }));
  }

  said(id: string): void {
    this.db.prepare("UPDATE project_messages SET posted = 1 WHERE id = ?").run(id);
  }

  // ---- when a group stops waiting

  /** The group's own time, set by its first deferral and never moved by a later one, a restart or a retry. */
  defer(repoId: string, target: string, firstAt: number, wait: number): { firstDeferredAt: number; dueAt: number } {
    this.db.prepare("INSERT OR IGNORE INTO project_groups (repo_id, target, first_deferred_at, due_at) VALUES (?, ?, ?, ?)").run(repoId, target, firstAt, firstAt + wait);
    return this.group(repoId, target)!;
  }

  group(repoId: string, target: string): { firstDeferredAt: number; dueAt: number } | undefined {
    return this.db.prepare("SELECT first_deferred_at AS firstDeferredAt, due_at AS dueAt FROM project_groups WHERE repo_id = ? AND target = ?").get(repoId, target) as { firstDeferredAt: number; dueAt: number } | undefined;
  }

  /** The group is empty: the next deferral starts a time of its own. */
  settleGroup(repoId: string, target: string): void {
    if (!this.open(repoId, target).some((p) => p.lane === "batch" && p.attempt === null)) this.db.prepare("DELETE FROM project_groups WHERE repo_id = ? AND target = ?").run(repoId, target);
  }

  // ---- batches

  /** Freezes a batch: its members are claimed in the same commit, all of them or none. */
  freeze(a: Attempt, now: number): boolean {
    return this.db.transaction(() => {
      for (const ref of a.members) {
        const p = this.get(ref);
        if (!p || p.attempt !== null || !UNSENT.includes(p.phase)) return false;
      }
      this.db.prepare("INSERT INTO project_attempts (id, repo_id, target, data, generation, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(a.id, a.repoId, a.target, JSON.stringify(a), a.generation, now);
      for (const ref of a.members) this.move(ref, { attempt: a.id }, now);
      return true;
    })();
  }

  attempt(id: string): Attempt | undefined {
    const r = this.db.prepare("SELECT data, generation FROM project_attempts WHERE id = ?").get(id) as Row | undefined;
    return r && { ...(JSON.parse(r.data) as Attempt), generation: r.generation };
  }

  attempts(repoId: string, target: string, o: { ended?: boolean } = {}): Attempt[] {
    return (this.db.prepare("SELECT data, generation FROM project_attempts WHERE repo_id = ? AND target = ? AND (ended = 0 OR ?) ORDER BY rowid").all(repoId, target, o.ended ? 1 : 0) as Row[]).map((r) => ({ ...(JSON.parse(r.data) as Attempt), generation: r.generation }));
  }

  /** Writes what the batch does next, unless someone else has taken it over since it was read. */
  step(a: Attempt, change: Partial<Pick<Attempt, "phase" | "commit" | "pull" | "branch" | "parent" | "allowed">>, now: number): Attempt | undefined {
    const next = { ...a, ...change };
    return this.db.prepare("UPDATE project_attempts SET data = ?, updated_at = ? WHERE id = ? AND generation = ? AND ended = 0").run(JSON.stringify(next), now, a.id, a.generation).changes === 1 ? next : undefined;
  }

  end(a: Attempt, now: number): void {
    this.db.prepare("UPDATE project_attempts SET ended = 1, updated_at = ? WHERE id = ?").run(now, a.id);
    this.void(a.id);
  }

  /** Whether the batch is still this caller's: not ended, and not taken over since it was read. */
  active(a: Attempt): boolean {
    return this.db.prepare("SELECT 1 FROM project_attempts WHERE id = ? AND generation = ? AND ended = 0").get(a.id, a.generation) !== undefined;
  }

  /** Every batch belongs to this process from here on, and a start is a fresh try for what was waiting one out. */
  takeOver(): void {
    this.db.prepare("UPDATE project_publications SET retry_at = NULL").run();
    this.db.prepare("UPDATE project_attempts SET generation = generation + 1 WHERE ended = 0").run();
  }

  /** Lets go of a batch of which nothing went out: its members are queued again, with the time they had. */
  abandon(a: Attempt, now: number, back: (p: Publication) => Change = () => ({ phase: "queued", reason: null })): boolean {
    return this.db.transaction(() => {
      if (this.db.prepare("UPDATE project_attempts SET ended = 1, updated_at = ? WHERE id = ? AND generation = ? AND ended = 0").run(now, a.id, a.generation).changes !== 1) return false;
      this.void(a.id);
      for (const p of this.members(a.id)) this.move(p, { ...back(p), attempt: null, branch: null }, now);
      return true;
    })();
  }

  // ---- the owner's yes to a rule

  grant(key: string): GrantState | undefined {
    return this.db.prepare("SELECT state FROM project_grants WHERE key = ?").pluck().get(key) as GrantState | undefined;
  }

  asked(key: string, ref: ProposalRef, attempt: string, at: number): void {
    this.db.prepare("INSERT OR IGNORE INTO project_grants (key, improvement_id, revision, attempt, state, at) VALUES (?, ?, ?, ?, 'asked', ?)").run(key, ref.id, ref.revision, attempt, at);
  }

  answer(key: string, state: "granted" | "declined" | "expired", at: number): boolean {
    return this.db.prepare("UPDATE project_grants SET state = ?, at = ? WHERE key = ? AND state = 'asked'").run(state, at, key).changes === 1;
  }

  /** Spends the yeses one step needs, all of them or none, once. */
  use(keys: string[]): boolean {
    return this.db.transaction(() => {
      if (!keys.every((key) => this.grant(key) === "granted")) return false;
      const spend = this.db.prepare("UPDATE project_grants SET state = 'used' WHERE key = ?");
      for (const key of keys) spend.run(key);
      return true;
    })();
  }

  /** The owner asked for another try: what was turned down or ran out may be asked again. */
  forgetAnswers(ref: ProposalRef): void {
    this.db.prepare("DELETE FROM project_grants WHERE improvement_id = ? AND revision = ?").run(ref.id, ref.revision);
  }

  // ---- what a Clot was given to read, and what is known of a repository

  inspected(clot: string, repoId: string, path: string, revision: string, size: number): void {
    this.db.prepare("INSERT OR REPLACE INTO project_inspections (clot, repo_id, path, revision, size) VALUES (?, ?, ?, ?, ?)").run(clot, repoId, path, revision, size);
  }

  inspection(clot: string, repoId: string, path: string): { revision: string; size: number } | undefined {
    return this.db.prepare("SELECT revision, size FROM project_inspections WHERE clot = ? AND repo_id = ? AND path = ?").get(clot, repoId, path) as { revision: string; size: number } | undefined;
  }

  repo(repoId: string): { slug: string; visibility: Visibility; allContributors: boolean; reviewSince: number | null; reviewWhy: string | null } | undefined {
    const r = this.db.prepare("SELECT * FROM project_repos WHERE repo_id = ?").get(repoId) as Row | undefined;
    return r && { slug: r.slug, visibility: r.visibility, allContributors: r.all_contributors === 1, reviewSince: r.review_since, reviewWhy: r.review_why };
  }

  /** The repository known by a name, by GitHub's id. */
  repoId(slug: string): string | undefined {
    return this.db.prepare("SELECT repo_id FROM project_repos WHERE slug = ? ORDER BY rowid DESC LIMIT 1").pluck().get(slug) as string | undefined;
  }

  /** Keeps what GitHub said of a repository. A wider audience than before puts its guidance up for review. */
  seen(repoId: string, slug: string, visibility: Visibility, now: number): void {
    const was = this.repo(repoId);
    this.db.prepare("INSERT INTO project_repos (repo_id, slug, visibility) VALUES (?, ?, ?) ON CONFLICT(repo_id) DO UPDATE SET slug = excluded.slug, visibility = excluded.visibility").run(repoId, slug, visibility);
    if (was?.visibility === "private" && visibility !== "private" && !was.allContributors) this.reviewAudience(repoId, "the repository is not private any more, so what is meant for Clots needs a label", now);
  }

  setAllContributors(repoId: string, on: boolean, now: number): void {
    const was = this.repo(repoId);
    this.db.prepare("UPDATE project_repos SET all_contributors = ? WHERE repo_id = ?").run(on ? 1 : 0, repoId);
    if (was?.allContributors && !on && was.visibility !== "private") this.reviewAudience(repoId, "not every contributor uses Clots, so what is meant for Clots needs a label", now);
  }

  private reviewAudience(repoId: string, why: string, now: number): void {
    this.db.prepare("UPDATE project_repos SET review_since = ?, review_why = ? WHERE repo_id = ?").run(now, why, repoId);
  }

  // ---- a worker's branch that moved under it

  advance(repoId: string, branch: string, sha: string): void {
    this.db.prepare("INSERT INTO project_advances (repo_id, branch, sha) VALUES (?, ?, ?) ON CONFLICT(repo_id, branch) DO UPDATE SET sha = excluded.sha, told = 0").run(repoId, branch, sha);
  }

  /** The branch lost that commit, so nothing is to be brought in any more. */
  unadvance(repoId: string, branch: string, sha: string): void {
    this.db.prepare("DELETE FROM project_advances WHERE repo_id = ? AND branch = ? AND sha = ?").run(repoId, branch, sha);
  }

  advanced(repoId: string, branch: string): string | undefined {
    return this.db.prepare("SELECT sha FROM project_advances WHERE repo_id = ? AND branch = ?").pluck().get(repoId, branch) as string | undefined;
  }
}
