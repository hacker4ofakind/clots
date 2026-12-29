import type Database from "better-sqlite3";
import type { DecisionScope, Delivery, DecisionStatus, EffectStatus, Proposal, ProposalRef } from "./types.js";

/**
 * The durable record of memory proposals: every revision with its choices and outcome, the owner's suppressions, the
 * Clots' own versions of global memories, the notes waiting to reach a Clot, and what a restart needs to finish a
 * `/memory undo`.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS improvements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  clot TEXT NOT NULL,
  session_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  action TEXT NOT NULL,
  reverses INTEGER,
  reversed_by INTEGER,
  reversed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS improvement_revisions (
  improvement_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  text TEXT NOT NULL,
  recommended TEXT NOT NULL,
  sources TEXT NOT NULL,
  variants TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT 'pending',
  effect TEXT NOT NULL DEFAULT 'none',
  chosen TEXT,
  failure TEXT,
  feedback TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  applied_at INTEGER,
  PRIMARY KEY (improvement_id, revision)
);
CREATE TABLE IF NOT EXISTS improvement_suppressions (
  clot TEXT NOT NULL,
  topic TEXT NOT NULL,
  message_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (clot, topic)
);
CREATE TABLE IF NOT EXISTS memory_overrides (
  clot TEXT NOT NULL,
  file TEXT NOT NULL,
  text TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (clot, file)
);
CREATE TABLE IF NOT EXISTS improvement_deliveries (
  id TEXT PRIMARY KEY,
  recipient TEXT NOT NULL,
  target TEXT NOT NULL,
  revision INTEGER NOT NULL,
  text TEXT NOT NULL,
  input_id TEXT,
  acked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS memory_commands (
  command_id TEXT PRIMARY KEY,
  change_id INTEGER,
  reply TEXT
);
CREATE TABLE IF NOT EXISTS memory_quarantine (
  clot TEXT NOT NULL,
  file TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (clot, file, text)
);
`;

type Row = Record<string, any>;

function toProposal(r: Row): Proposal {
  return {
    id: r.improvement_id,
    revision: r.revision,
    clot: r.clot,
    sessionId: r.session_id,
    topic: r.topic,
    action: r.action,
    text: JSON.parse(r.text),
    recommended: r.recommended,
    sources: JSON.parse(r.sources),
    variants: JSON.parse(r.variants),
    plans: r.plans ? JSON.parse(r.plans).plans : [],
    intent: r.plans ? JSON.parse(r.plans).intent : null,
    project: r.project ? JSON.parse(r.project) : null,
    decision: r.decision,
    effect: r.effect,
    chosen: r.chosen,
    failure: r.failure,
    reverses: r.reverses,
    reversedBy: r.reversed_by,
    reversedAt: r.reversed_at,
    feedback: r.feedback,
    createdAt: r.created_at,
    decidedAt: r.decided_at,
    appliedAt: r.applied_at,
  };
}

const SELECT = "SELECT r.*, i.clot, i.session_id, i.topic, i.action, i.reverses, i.reversed_by, i.reversed_at FROM improvement_revisions r JOIN improvements i ON i.id = r.improvement_id";

/** `action` is given when a revision turns a proposal from saving into removing, or back. */
export type NewRevision = Pick<Proposal, "text" | "recommended" | "sources" | "variants" | "createdAt"> & Partial<Pick<Proposal, "plans" | "intent" | "project">> & { action?: Proposal["action"]; /** Made by the daemon, not asked for by the Clot: it is no part of the Clot's rate. */ daemon?: boolean };

export class ImprovementStore {
  private listeners = new Set<() => void>();

  constructor(private db: Database.Database) {
    db.exec(SCHEMA);
  }

  /** Called after a decision on any proposal changed, or a newer revision took its place. Returns what stops it. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** After the transaction the change is part of has ended, so that a listener reads what was committed. */
  private changed(yes: boolean): boolean {
    if (yes) queueMicrotask(() => this.listeners.forEach((listener) => listener()));
    return yes;
  }

  /** Whether a proposal's latest revision waits for an answer it has never had: one that failed to apply has had one. */
  undecided(id: number): boolean {
    const p = this.latest(id);
    return p?.decision === "pending" && p.decidedAt === null;
  }

  /** The proposals made in a session, as it was before any rewind to its start, that are still undecided. */
  undecidedOfSession(sessionId: string, generation: number): number[] {
    return (this.db.prepare("SELECT id FROM improvements WHERE session_id = ? AND session_generation = ? ORDER BY id").pluck().all(sessionId, generation) as number[]).filter((id) => this.undecided(id));
  }

  /** A new proposal with its first revision. */
  create(p: { clot: string; sessionId: string; topic: string; action: "save" | "remove"; reverses?: number }, first: NewRevision): ProposalRef {
    return this.db.transaction(() => {
      const id = Number(this.db.prepare("INSERT INTO improvements (clot, session_id, session_generation, topic, action, reverses, created_at) VALUES (?, ?, COALESCE((SELECT generation FROM sessions WHERE id = ?), 0), ?, ?, ?, ?)").run(p.clot, p.sessionId, p.sessionId, p.topic, p.action, p.reverses ?? null, first.createdAt).lastInsertRowid);
      this.insertRevision(id, 1, first);
      return { id, revision: 1 };
    })();
  }

  private insertRevision(id: number, revision: number, r: NewRevision): void {
    this.db
      .prepare("INSERT INTO improvement_revisions (improvement_id, revision, text, recommended, sources, variants, plans, project, created_at, by_daemon) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, revision, JSON.stringify(r.text), r.recommended, JSON.stringify(r.sources), JSON.stringify(r.variants), r.plans === undefined || r.plans.length === 0 ? null : JSON.stringify({ v: 1, intent: r.intent ?? null, plans: r.plans }), r.project ? JSON.stringify(r.project) : null, r.createdAt, r.daemon ? 1 : 0);
  }

  /**
   * Replaces a revision with a new one, all or nothing. `from` says what the old one must still be: pending (a revision by
   * the Clot) or approved with a stale effect (the target changed under the owner's yes). Undefined when it no longer is.
   */
  supersede(ref: ProposalRef, next: NewRevision, from: "pending" | "stale"): ProposalRef | undefined {
    return this.db.transaction(() => {
      const where = from === "pending" ? "decision = 'pending'" : "decision = 'approved' AND effect = 'applying'";
      const set = from === "pending" ? "decision = 'superseded'" : "effect = 'stale'";
      if (this.db.prepare(`UPDATE improvement_revisions SET ${set} WHERE improvement_id = ? AND revision = ? AND ${where}`).run(ref.id, ref.revision).changes !== 1) return undefined;
      // A new revision of an approved change whose target moved is the daemon's own.
      this.insertRevision(ref.id, ref.revision + 1, from === "stale" ? { ...next, daemon: true } : next);
      if (next.action !== undefined) this.db.prepare("UPDATE improvements SET action = ? WHERE id = ?").run(next.action, ref.id);
      this.changed(true);
      return { id: ref.id, revision: ref.revision + 1 };
    })();
  }

  get(ref: ProposalRef): Proposal | undefined {
    const r = this.db.prepare(`${SELECT} WHERE r.improvement_id = ? AND r.revision = ?`).get(ref.id, ref.revision) as Row | undefined;
    return r && toProposal(r);
  }

  /** The latest revision of a proposal. */
  latest(id: number): Proposal | undefined {
    const r = this.db.prepare(`${SELECT} WHERE r.improvement_id = ? ORDER BY r.revision DESC LIMIT 1`).get(id) as Row | undefined;
    return r && toProposal(r);
  }

  /** Every revision of a Clot's proposals about a topic, oldest first. */
  ofTopic(clot: string, topic: string): Proposal[] {
    return (this.db.prepare(`${SELECT} WHERE i.clot = ? AND i.topic = ? ORDER BY r.improvement_id, r.revision`).all(clot, topic) as Row[]).map(toProposal);
  }

  /** The latest revision of each of a Clot's proposals, newest first. */
  recent(clot: string, limit: number): Proposal[] {
    return (
      this.db.prepare(`${SELECT} WHERE i.clot = ? AND r.revision = (SELECT MAX(revision) FROM improvement_revisions WHERE improvement_id = i.id) ORDER BY r.improvement_id DESC LIMIT ?`).all(clot, limit) as Row[]
    ).map(toProposal);
  }

  /** Revisions of any Clot with a status, oldest first. */
  where(o: { decision: DecisionStatus; effect?: EffectStatus; clot?: string }): Proposal[] {
    const conditions = ["r.decision = ?"];
    const values: unknown[] = [o.decision];
    if (o.effect !== undefined) (conditions.push("r.effect = ?"), values.push(o.effect));
    if (o.clot !== undefined) (conditions.push("i.clot = ?"), values.push(o.clot));
    return (this.db.prepare(`${SELECT} WHERE ${conditions.join(" AND ")} ORDER BY r.improvement_id, r.revision`).all(...values) as Row[]).map(toProposal);
  }

  /**
   * How many proposals and revisions a Clot has made since a time: the rate at which it volunteers them. What the user asked for
   * (an undo) and what the daemon made itself (a card shown again over a target that moved) are not the Clot's.
   */
  createdSince(clot: string, since: number): number {
    return this.db.prepare("SELECT COUNT(*) FROM improvement_revisions r JOIN improvements i ON i.id = r.improvement_id WHERE i.clot = ? AND r.created_at > ? AND r.by_daemon = 0 AND i.reverses IS NULL").pluck().get(clot, since) as number;
  }

  /** Claims a pending revision for the owner's yes. Only the caller that gets true goes on. */
  approve(ref: ProposalRef, scope: DecisionScope, at: number): boolean {
    return this.changed(this.db.prepare("UPDATE improvement_revisions SET decision = 'approved', chosen = ?, decided_at = ?, effect = 'applying', failure = NULL WHERE improvement_id = ? AND revision = ? AND decision = 'pending'").run(scope, at, ref.id, ref.revision).changes === 1);
  }

  deny(ref: ProposalRef, at: number): boolean {
    return this.changed(this.db.prepare("UPDATE improvement_revisions SET decision = 'denied', decided_at = ? WHERE improvement_id = ? AND revision = ? AND decision = 'pending'").run(at, ref.id, ref.revision).changes === 1);
  }

  /** A pending revision taken back without a denial: a rewind, or an effect that another proposal brought about. */
  withdraw(ref: ProposalRef): boolean {
    return this.changed(this.db.prepare("UPDATE improvement_revisions SET decision = 'withdrawn' WHERE improvement_id = ? AND revision = ? AND decision = 'pending'").run(ref.id, ref.revision).changes === 1);
  }

  applied(ref: ProposalRef, at: number): void {
    this.changed(this.db.prepare("UPDATE improvement_revisions SET effect = 'applied', applied_at = ?, failure = NULL WHERE improvement_id = ? AND revision = ? AND effect = 'applying'").run(at, ref.id, ref.revision).changes === 1);
    const p = this.get(ref);
    if (p?.reverses !== null && p?.reverses !== undefined) this.db.prepare("UPDATE improvements SET reversed_by = ?, reversed_at = ? WHERE id = ?").run(ref.id, at, p.reverses);
  }

  /** An application that failed: the revision is pending again, for the same scope only, with why. */
  failed(ref: ProposalRef, failure: string): void {
    this.changed(this.db.prepare("UPDATE improvement_revisions SET decision = 'pending', effect = 'failed', failure = ? WHERE improvement_id = ? AND revision = ? AND decision = 'approved'").run(failure, ref.id, ref.revision).changes === 1);
  }

  /** An approved project change that will not come about: its yes stands as what was said, and no card opens again for it. */
  ended(ref: ProposalRef, failure: string): void {
    this.changed(this.db.prepare("UPDATE improvement_revisions SET effect = 'failed', failure = ? WHERE improvement_id = ? AND revision = ? AND decision = 'approved' AND effect = 'applying'").run(failure, ref.id, ref.revision).changes === 1);
  }

  /** `/memory undo` reverted the change this proposal made; 0 stands for the command, which is no proposal. */
  reversedByCommand(id: number, at: number): void {
    this.db.prepare("UPDATE improvements SET reversed_by = 0, reversed_at = ? WHERE id = ?").run(at, id);
  }

  feedback(ref: ProposalRef, text: string): void {
    this.db.prepare("UPDATE improvement_revisions SET feedback = ? WHERE improvement_id = ? AND revision = ?").run(text, ref.id, ref.revision);
  }

  suppress(clot: string, topic: string, messageId: string, at: number): void {
    this.db.prepare("INSERT OR REPLACE INTO improvement_suppressions (clot, topic, message_id, at) VALUES (?, ?, ?, ?)").run(clot, topic, messageId, at);
  }

  rescind(clot: string, topic: string): boolean {
    return this.db.prepare("DELETE FROM improvement_suppressions WHERE clot = ? AND topic = ?").run(clot, topic).changes > 0;
  }

  suppression(clot: string, topic: string): { at: number } | undefined {
    return this.db.prepare("SELECT at FROM improvement_suppressions WHERE clot = ? AND topic = ?").get(clot, topic) as { at: number } | undefined;
  }

  suppressions(clot: string): { topic: string; at: number }[] {
    return this.db.prepare("SELECT topic, at FROM improvement_suppressions WHERE clot = ? ORDER BY at").all(clot) as { topic: string; at: number }[];
  }

  /** A Clot's own versions of global memories: file to text, null for one it does not see. */
  overrides(clot: string): Map<string, string | null> {
    const rows = this.db.prepare("SELECT file, text FROM memory_overrides WHERE clot = ? ORDER BY file").all(clot) as Row[];
    return new Map(rows.map((r) => [r.file, r.text]));
  }

  /** Sets a Clot's own version of a global memory, or with undefined takes it away, so the shared one is seen again. */
  setOverride(clot: string, file: string, text: string | null | undefined, at: number): void {
    if (text === undefined) this.db.prepare("DELETE FROM memory_overrides WHERE clot = ? AND file = ?").run(clot, file);
    else this.db.prepare("INSERT OR REPLACE INTO memory_overrides (clot, file, text, at) VALUES (?, ?, ?, ?)").run(clot, file, text, at);
  }

  /** Every text any Clot's own version of a file has: a folder holding one is only behind, not edited. */
  overrideTexts(file: string): string[] {
    return this.db.prepare("SELECT text FROM memory_overrides WHERE file = ? AND text IS NOT NULL").pluck().all(file) as string[];
  }

  /** Queues a note for a Clot, replacing an earlier one about the same thing that no input holds yet. */
  queue(recipient: string, target: string, revision: number, text: string): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM improvement_deliveries WHERE recipient = ? AND target = ? AND revision < ? AND acked = 0 AND input_id IS NULL").run(recipient, target, revision);
      this.db.prepare("INSERT OR IGNORE INTO improvement_deliveries (id, recipient, target, revision, text) VALUES (?, ?, ?, ?, ?)").run(`${recipient}:${target}:${revision}`, recipient, target, revision, text);
    })();
  }

  /**
   * Queues what became of a Clot's own proposal. `seq` numbers the transition in the order they are committed, so that each
   * has an ID of its own: a failure that was read does not stand for the success that follows it on the same revision.
   */
  queueOrigin(recipient: string, id: number, revision: number, seq: number, text: string): void {
    const target = `proposal:${id}`;
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM improvement_deliveries WHERE recipient = ? AND target = ? AND acked = 0 AND input_id IS NULL").run(recipient, target);
      this.db.prepare("INSERT OR IGNORE INTO improvement_deliveries (id, recipient, target, revision, text, seq) VALUES (?, ?, ?, ?, ?, ?)").run(`${recipient}:${target}:${revision}:${seq}`, recipient, target, revision, text, seq);
    })();
  }

  /** What a recap was told of a Clot's own proposals, up to a transition, is done with once its successor exists. */
  ackOrigin(recipient: string, upTo: number, proposals: number[]): void {
    // Only the proposals the recap named: a late decision on a card of an earlier session is still to be told.
    const ack = this.db.prepare("UPDATE improvement_deliveries SET acked = 1 WHERE recipient = ? AND target = ? AND seq IS NOT NULL AND seq <= ? AND acked = 0");
    for (const id of proposals) ack.run(recipient, `proposal:${id}`, upTo);
  }

  /** The latest revision of each proposal made in a session, as it was before any rewind to its start. */
  ofSession(sessionId: string, generation: number): Proposal[] {
    return (this.db.prepare("SELECT id FROM improvements WHERE session_id = ? AND session_generation = ? ORDER BY id").pluck().all(sessionId, generation) as number[]).map((id) => this.latest(id)!);
  }

  /** Gives an input the notes waiting for its Clot; the same input gets the same ones again. */
  bind(recipient: string, inputId: string): Delivery[] {
    this.db.prepare("UPDATE improvement_deliveries SET input_id = ? WHERE recipient = ? AND acked = 0 AND input_id IS NULL").run(inputId, recipient);
    return this.db.prepare("SELECT id, recipient, target, revision, text FROM improvement_deliveries WHERE recipient = ? AND acked = 0 AND input_id = ? ORDER BY rowid").all(recipient, inputId) as Delivery[];
  }

  /** The input was consumed: its notes are done. */
  ack(inputId: string): void {
    this.db.prepare("UPDATE improvement_deliveries SET acked = 1 WHERE input_id = ? AND acked = 0").run(inputId);
  }

  /** The input was not consumed: its notes wait for the next one. */
  release(inputId: string): void {
    this.db.prepare("UPDATE improvement_deliveries SET input_id = NULL WHERE input_id = ? AND acked = 0").run(inputId);
  }

  /** Whether notes wait that no input holds. */
  waiting(recipient: string): boolean {
    return this.db.prepare("SELECT 1 FROM improvement_deliveries WHERE recipient = ? AND acked = 0 AND input_id IS NULL LIMIT 1").get(recipient) !== undefined;
  }

  /** The notes a rewound message's turn and the turns after it were given go again, unless a newer one took their place. */
  reopenAfter(recipient: string, inputId: string): void {
    const removed = "input_id IN (SELECT id FROM inbox WHERE clot = @clot AND rowid >= (SELECT rowid FROM inbox WHERE id = @input))";
    const params = { clot: recipient, input: inputId };
    this.db.transaction(() => {
      this.db
        .prepare(`DELETE FROM improvement_deliveries WHERE recipient = @clot AND ${removed} AND EXISTS (SELECT 1 FROM improvement_deliveries newer WHERE newer.recipient = improvement_deliveries.recipient AND newer.target = improvement_deliveries.target AND (newer.revision > improvement_deliveries.revision OR (newer.revision = improvement_deliveries.revision AND newer.seq > improvement_deliveries.seq)))`)
        .run(params);
      this.db.prepare(`UPDATE improvement_deliveries SET input_id = NULL, acked = 0 WHERE recipient = @clot AND ${removed}`).run(params);
    })();
  }

  /** Releases notes held by an input that is gone: a rewound message, or one finished without them. */
  releaseOrphans(recipient: string): void {
    this.db
      .prepare("UPDATE improvement_deliveries SET input_id = NULL WHERE recipient = ? AND acked = 0 AND input_id IS NOT NULL AND input_id NOT IN (SELECT id FROM inbox WHERE status IN ('pending', 'running'))")
      .run(recipient);
  }

  pending(recipient: string): Delivery[] {
    return this.db.prepare("SELECT id, recipient, target, revision, text FROM improvement_deliveries WHERE recipient = ? AND acked = 0 ORDER BY rowid").all(recipient) as Delivery[];
  }

  command(commandId: string): { changeId: number | null; reply: string | null } | undefined {
    const r = this.db.prepare("SELECT change_id, reply FROM memory_commands WHERE command_id = ?").get(commandId) as Row | undefined;
    return r && { changeId: r.change_id, reply: r.reply };
  }

  /** Writes down what a command chose to do before doing it; a second call keeps the first choice. */
  journalCommand(commandId: string, changeId: number | null): void {
    this.db.prepare("INSERT OR IGNORE INTO memory_commands (command_id, change_id) VALUES (?, ?)").run(commandId, changeId);
  }

  finishCommand(commandId: string, reply: string): void {
    this.db.prepare("UPDATE memory_commands SET reply = ? WHERE command_id = ?").run(reply, commandId);
  }

  /** Keeps a text that was found in a folder and that no one approved. Returns false when it was kept before. */
  quarantine(clot: string, file: string, text: string, at: number): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO memory_quarantine (clot, file, text, at) VALUES (?, ?, ?, ?)").run(clot, file, text, at).changes === 1;
  }

  quarantined(clot: string): { file: string; text: string }[] {
    return this.db.prepare("SELECT file, text FROM memory_quarantine WHERE clot = ? ORDER BY rowid").all(clot) as { file: string; text: string }[];
  }
}
