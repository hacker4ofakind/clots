import type Database from "better-sqlite3";
import type { Phase } from "../improvements/project/types.js";
import type { Store } from "../store.js";
import type { SeedReason } from "../types.js";

/**
 * The durable record of session handoffs: what replaces a session, how far it has got and what it has already done, so that
 * a restart goes on from there and nothing is done twice. All transitions are conditional on the phase they leave.
 */

/** Why a session is being replaced, when the replacement may be audited. A move, onto a repository or to another engine, is not one of these. */
export type HandoffCause = Exclude<SeedReason, "move" | "engine" | "lost">;

export type HandoffPhase = "ready" | "auditing" | "waiting" | "recap" | "complete";

export type AuditOutcome = "completed" | "interrupted" | "failed" | "budget" | "limited" | "skipped";

export interface Handoff {
  /** The session being replaced. */
  sessionId: string;
  generation: number;
  clot: string;
  cause: HandoffCause;
  /** Whether the successor starts from a recap. */
  summary: boolean;
  /** The turn that called for it carried an outsider's text. */
  outsider: boolean;
  /** The inbox row of the `/close` that asked for it, owned until it is settled. */
  closeRowId: string | null;
  /** The reset (ms) of the usage window it rolls over for. */
  usageReset: number | null;
  phase: HandoffPhase;
  /** Its recap failed: the session goes on, and it is retried at the next full context or close. */
  parked: boolean;
  /** The token of the audit attempt that may act now; null when none may. */
  attempt: string | null;
  audit: AuditOutcome | null;
  /** When the decision window ends (ms). Set once. */
  deadline: number | null;
  /** The proposals the window waits for, by number. */
  batch: number[];
  /** The recap, once written and before the successor is committed. */
  recap: string | null;
  /** The last of the daemon's notes the recap was given. */
  notesUpTo: number;
  successorId: string;
  createdAt: number;
  /** What became of the session's proposals, as its recap was told. */
  outcomes: Outcomes | null;
}

/** What became of one proposal, as a recap is told of it. */
export interface Outcome {
  id: number;
  revision: number;
  title: string;
  state: "applied" | "denied" | "pending" | "failed" | "applying" | "reversed" | "withdrawn";
  scope: "clot" | "all" | "project" | null;
  /** How far an approved project change had come at the cut. */
  phase?: Phase;
}

export interface Outcomes {
  /** The last transition of any proposal that the list reflects. */
  watermark: number;
  items: Outcome[];
}

export interface HandoffInput {
  clot: string;
  cause: HandoffCause;
  summary: boolean;
  outsider: boolean;
  closeRowId?: string;
  usageReset?: number;
  successorId: string;
  now: number;
}

export type HandoffPatch = Partial<Pick<Handoff, "phase" | "parked" | "attempt" | "audit" | "deadline" | "batch" | "recap" | "notesUpTo" | "summary" | "cause" | "closeRowId" | "usageReset">>;

const COLUMNS: Record<keyof HandoffPatch, string> = {
  phase: "phase",
  parked: "parked",
  attempt: "attempt",
  audit: "audit",
  deadline: "deadline",
  batch: "batch",
  recap: "recap",
  notesUpTo: "notes_up_to",
  summary: "summary",
  cause: "cause",
  closeRowId: "close_row",
  usageReset: "usage_reset",
};

/** How long the decision window stays open once an audit's cards are up. */
export const DECISION_WINDOW_MS = 5 * 60_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS session_handoffs (
  session_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  clot TEXT NOT NULL,
  cause TEXT NOT NULL,
  summary INTEGER NOT NULL,
  outsider INTEGER NOT NULL,
  close_row TEXT,
  usage_reset INTEGER,
  phase TEXT NOT NULL DEFAULT 'ready',
  parked INTEGER NOT NULL DEFAULT 0,
  attempt TEXT,
  audit TEXT,
  deadline INTEGER,
  batch TEXT NOT NULL DEFAULT '[]',
  recap TEXT,
  notes_up_to INTEGER NOT NULL DEFAULT 0,
  successor TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_cycles (
  owner TEXT PRIMARY KEY,
  cycle INTEGER NOT NULL,
  cursor TEXT NOT NULL DEFAULT '',
  sealed INTEGER NOT NULL DEFAULT 0,
  completed_at INTEGER
);
CREATE TABLE IF NOT EXISTS audit_manifest (
  owner TEXT NOT NULL,
  file TEXT NOT NULL,
  revision TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  claim_id TEXT,
  claimed_by TEXT,
  claimed_at INTEGER,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (owner, file)
);
CREATE TABLE IF NOT EXISTS audit_reviews (
  owner TEXT NOT NULL,
  file TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL,
  PRIMARY KEY (owner, file)
);
CREATE TABLE IF NOT EXISTS audit_encounters (
  clot TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  input_id TEXT NOT NULL,
  file TEXT NOT NULL,
  PRIMARY KEY (session_id, generation, input_id, file)
);
`;

type Row = Record<string, any>;

function toHandoff(r: Row): Handoff {
  return {
    sessionId: r.session_id,
    generation: r.generation,
    clot: r.clot,
    cause: r.cause,
    summary: r.summary === 1,
    outsider: r.outsider === 1,
    closeRowId: r.close_row,
    usageReset: r.usage_reset,
    phase: r.phase,
    parked: r.parked === 1,
    attempt: r.attempt,
    audit: r.audit,
    deadline: r.deadline,
    batch: JSON.parse(r.batch),
    recap: r.recap,
    notesUpTo: r.notes_up_to,
    successorId: r.successor,
    createdAt: r.created_at,
    outcomes: r.outcomes == null ? null : JSON.parse(r.outcomes),
  };
}

const stored = (value: unknown) => (typeof value === "boolean" ? (value ? 1 : 0) : Array.isArray(value) ? JSON.stringify(value) : value);

export class AuditStore {
  private listeners: ((clot: string) => void)[] = [];

  constructor(
    private db: Database.Database,
    private store: Store,
  ) {
    db.exec(SCHEMA);
  }

  /** Called after a Clot's handoff begins, moves on or ends, once the change is committed. */
  onChange(listener: (clot: string) => void): void {
    this.listeners.push(listener);
  }

  private changed(clot: string | undefined): void {
    if (clot !== undefined) queueMicrotask(() => this.listeners.forEach((listener) => listener(clot)));
  }

  private clotOf(sessionId: string): string | undefined {
    return this.db.prepare("SELECT clot FROM session_handoffs WHERE session_id = ?").pluck().get(sessionId) as string | undefined;
  }

  /** The handoff of the Clot's active session, parked or not; undefined when it has none. */
  current(clot: string): Handoff | undefined {
    const r = this.db.prepare("SELECT h.* FROM session_handoffs h JOIN sessions s ON s.id = h.session_id WHERE h.clot = ? AND s.active = 1 AND h.phase != 'complete'").get(clot) as Row | undefined;
    return r && toHandoff(r);
  }

  /** The handoff that made the Clot's active session, whose first note may not have been posted. */
  introPending(clot: string): Handoff | undefined {
    const r = this.db.prepare("SELECT h.* FROM session_handoffs h JOIN sessions s ON s.id = h.successor WHERE h.clot = ? AND h.phase = 'complete' AND s.active = 1").get(clot) as Row | undefined;
    return r && toHandoff(r);
  }

  get(sessionId: string): Handoff | undefined {
    const r = this.db.prepare("SELECT * FROM session_handoffs WHERE session_id = ?").get(sessionId) as Row | undefined;
    return r && toHandoff(r);
  }

  /**
   * Records that the Clot's active session is to be replaced, and takes the `/close` that asked, in one transaction. A
   * handoff already under way stays as it is and is returned.
   */
  begin(input: HandoffInput): Handoff {
    return this.db.transaction(() => {
      const open = this.current(input.clot);
      if (open) return open;
      const session = this.store.activeSession(input.clot)!;
      // A row left by a completed handoff of this ID would be one of a session that began again.
      this.db.prepare("DELETE FROM session_handoffs WHERE session_id = ?").run(session.id);
      this.db
        .prepare("INSERT INTO session_handoffs (session_id, generation, clot, cause, summary, outsider, close_row, usage_reset, successor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(session.id, session.generation, input.clot, input.cause, input.summary ? 1 : 0, input.outsider ? 1 : 0, input.closeRowId ?? null, input.usageReset ?? null, input.successorId, input.now);
      if (input.closeRowId !== undefined) this.store.setInboxStatus(input.closeRowId, "closing");
      this.changed(input.clot);
      return this.current(input.clot)!;
    })();
  }

  /**
   * Takes up a parked handoff again, for a new trigger: it goes on at its recap, with the audit it had spent. Undefined
   * when the Clot has none parked.
   */
  retry(clot: string, o: { cause: HandoffCause; summary: boolean; closeRowId?: string; usageReset?: number }): Handoff | undefined {
    return this.db.transaction(() => {
      const open = this.current(clot);
      if (!open?.parked) return undefined;
      this.advance(open.sessionId, open.phase, {
        parked: false,
        cause: o.cause,
        summary: o.summary,
        recap: null,
        closeRowId: o.closeRowId ?? null,
        ...(o.usageReset === undefined ? {} : { usageReset: o.usageReset }),
      });
      if (o.closeRowId !== undefined) this.store.setInboxStatus(o.closeRowId, "closing");
      return this.current(clot);
    })();
  }

  /**
   * Ends the audit and opens the decision window, once: the proposals of this session still undecided are its batch, and the
   * deadline starts now. With none, there is no deadline and nothing to wait for. Returns the handoff as it is then.
   */
  openWindow(oldId: string, nowMs: number, outcome: AuditOutcome = "completed"): Handoff | undefined {
    return this.db.transaction(() => {
      const h = this.get(oldId);
      if (!h || (h.phase !== "ready" && h.phase !== "auditing")) return h;
      const batch = this.store.improvements.undecidedOfSession(oldId, h.generation);
      this.advance(oldId, h.phase, { phase: "waiting", audit: outcome, attempt: null, batch, deadline: batch.length === 0 ? null : nowMs + DECISION_WINDOW_MS });
      return this.get(oldId);
    })();
  }

  /**
   * Takes one consistent view of what became of the session's proposals, for its recap: every change committed after it
   * reaches the successor on its own. Only for a handoff at its recap. Returns the handoff as it is then.
   */
  seal(oldId: string): Handoff | undefined {
    return this.db.transaction(() => {
      const h = this.get(oldId);
      if (!h || h.phase !== "recap") return h;
      const items = this.store.improvements.ofSession(oldId, h.generation).map((p): Outcome => {
        const state =
          p.decision === "denied"
            ? "denied"
            : p.decision === "approved"
              ? p.effect === "applied"
                ? p.reversedBy !== null
                  ? "reversed"
                  : "applied"
                : "applying"
              : p.decision === "pending"
                ? p.effect === "failed"
                  ? "failed"
                  : "pending"
                : "withdrawn";
        const phase = p.project && p.decision === "approved" ? this.store.projects.get(p)?.phase : undefined;
        return { id: p.id, revision: p.revision, title: p.text.title, state, scope: p.chosen, ...(phase === undefined ? {} : { phase }) };
      });
      const watermark = Number(this.store.getState("proposal-transition") ?? "0");
      this.db.prepare("UPDATE session_handoffs SET outcomes = ? WHERE session_id = ?").run(JSON.stringify({ watermark, items }), oldId);
      return this.get(oldId);
    })();
  }

  /** Changes a handoff that is still in `expected`. False when it has moved on, and nothing is written. */
  advance(oldId: string, expected: HandoffPhase, patch: HandoffPatch): boolean {
    const entries = Object.entries(patch) as [keyof HandoffPatch, unknown][];
    if (entries.length === 0) return this.get(oldId)?.phase === expected;
    const moved =
      this.db
        .prepare(`UPDATE session_handoffs SET ${entries.map(([key]) => `${COLUMNS[key]} = ?`).join(", ")} WHERE session_id = ? AND phase = ?`)
        .run(...entries.map(([, value]) => stored(value)), oldId, expected).changes === 1;
    if (moved) this.changed(this.clotOf(oldId));
    return moved;
  }

  /**
   * A recap that failed: the handoff waits for a later trigger, its close command is spent, and a usage window is marked as
   * acted on so that it is not tried again and again.
   */
  park(oldId: string): boolean {
    return this.db.transaction(() => {
      const h = this.get(oldId);
      if (!h || h.phase === "complete") return false;
      this.db.prepare("UPDATE session_handoffs SET parked = 1 WHERE session_id = ?").run(oldId);
      this.changed(h.clot);
      if (h.closeRowId !== null) this.store.setInboxStatus(h.closeRowId, "done");
      this.markUsage(h);
      return true;
    })();
  }

  private markUsage(h: Handoff): void {
    if (h.usageReset !== null) this.store.setState(`usage-rollover:${h.clot}`, String(h.usageReset));
  }

  /**
   * Replaces the old session with its successor, seeded with the recap or nothing, and settles everything the handoff held,
   * all in one transaction. False when the handoff was done already, or the session is no longer the active one.
   */
  finish(oldId: string, seed: { seed: string | null }): boolean {
    return this.db.transaction(() => {
      const h = this.get(oldId);
      if (!h || h.phase === "complete" || this.store.activeSession(h.clot)?.id !== oldId) return false;
      this.store.createSession({ id: h.successorId, clot: h.clot, seed: seed.seed, seedReason: h.cause });
      if (h.closeRowId !== null) this.store.setInboxStatus(h.closeRowId, "done");
      this.markUsage(h);
      // A recap carries the notes it was given and what it was told became of the proposals; a start from nothing carries
      // neither, and the proposals' outcomes wait for the successor.
      if (!h.summary) this.store.clearNotes(h.clot);
      else if (h.notesUpTo > 0) this.store.clearNotes(h.clot, h.notesUpTo);
      if (seed.seed !== null && h.outcomes) this.store.improvements.ackOrigin(h.clot, h.outcomes.watermark, h.outcomes.items.map((item) => item.id));
      this.db.prepare("UPDATE session_handoffs SET phase = 'complete', parked = 0, attempt = NULL, recap = ? WHERE session_id = ?").run(seed.seed, oldId);
      this.changed(h.clot);
      return true;
    })();
  }

  // The weekly review: each owner's cycle, its manifest of entries, and what was read.

  cycle(owner: string): { cycle: number; sealed: boolean; completedAt: number | null } | undefined {
    const r = this.db.prepare("SELECT cycle, sealed, completed_at FROM audit_cycles WHERE owner = ?").get(owner) as Row | undefined;
    return r && { cycle: r.cycle, sealed: r.sealed === 1, completedAt: r.completed_at };
  }

  cursor(owner: string): string {
    return (this.db.prepare("SELECT cursor FROM audit_cycles WHERE owner = ?").pluck().get(owner) as string | undefined) ?? "";
  }

  startCycle(owner: string): { cycle: number; sealed: boolean; completedAt: number | null } {
    this.db.prepare("DELETE FROM audit_manifest WHERE owner = ?").run(owner);
    this.db.prepare("INSERT INTO audit_cycles (owner, cycle) VALUES (?, 1) ON CONFLICT(owner) DO UPDATE SET cycle = cycle + 1, cursor = '', sealed = 0, completed_at = NULL").run(owner);
    return this.cycle(owner)!;
  }

  /** Adds a page of entries to the manifest, in file order, and moves the cursor past it. */
  discover(owner: string, entries: { file: string; revision: string }[], last: boolean, now: number): void {
    const add = this.db.prepare("INSERT OR IGNORE INTO audit_manifest (owner, file, revision, changed_at) VALUES (?, ?, ?, ?)");
    for (const entry of entries) add.run(owner, entry.file, entry.revision, now);
    this.db.prepare("UPDATE audit_cycles SET cursor = COALESCE(?, cursor), sealed = ? WHERE owner = ?").run(entries.at(-1)?.file ?? null, last ? 1 : 0, owner);
  }

  manifest(owner: string): { file: string; revision: string; state: string; claimedAt: number | null }[] {
    return this.db.prepare("SELECT file, revision, state, claimed_at AS claimedAt FROM audit_manifest WHERE owner = ? AND state != 'gone'").all(owner) as { file: string; revision: string; state: string; claimedAt: number | null }[];
  }

  /** Puts one entry into the running cycle's manifest, wherever its discovery stands. */
  add(owner: string, file: string, revision: string, now: number): void {
    if (this.db.prepare("INSERT OR IGNORE INTO audit_manifest (owner, file, revision, changed_at) VALUES (?, ?, ?, ?)").run(owner, file, revision, now).changes > 0) this.unfinish(owner);
  }

  retire(owner: string, file: string): void {
    this.db.prepare("UPDATE audit_manifest SET state = 'gone', claim_id = NULL, claimed_by = NULL WHERE owner = ? AND file = ?").run(owner, file);
  }

  requeue(owner: string, file: string, revision: string, now: number): void {
    this.db.prepare("UPDATE audit_manifest SET revision = ?, state = 'open', claim_id = NULL, claimed_by = NULL, changed_at = ? WHERE owner = ? AND file = ?").run(revision, now, owner, file);
    this.unfinish(owner);
  }

  reopen(owner: string, file: string): void {
    this.db.prepare("UPDATE audit_manifest SET state = 'open', claim_id = NULL, claimed_by = NULL WHERE owner = ? AND file = ?").run(owner, file);
    this.unfinish(owner);
  }

  private unfinish(owner: string): void {
    this.db.prepare("UPDATE audit_cycles SET completed_at = NULL WHERE owner = ?").run(owner);
  }

  /** Sets aside an entry that may not be read now: it holds no cycle up. */
  block(owner: string, file: string): void {
    this.db.prepare("UPDATE audit_manifest SET state = 'blocked' WHERE owner = ? AND file = ? AND state = 'open'").run(owner, file);
  }

  /** The open entries: least recently reviewed, then most often read, then latest changed, then by name. */
  openEntries(owner: string): string[] {
    return this.db
      .prepare(
        `SELECT m.file FROM audit_manifest m LEFT JOIN audit_reviews r ON r.owner = m.owner AND r.file = m.file
         WHERE m.owner = @owner AND m.state = 'open'
         ORDER BY r.reviewed_at ASC NULLS FIRST,
           (SELECT COUNT(*) FROM audit_encounters e WHERE e.file = m.file AND (@owner = '*' OR @owner LIKE 'project:%' OR e.clot = @owner)) DESC,
           m.changed_at DESC, m.file ASC`,
      )
      .pluck()
      .all({ owner }) as string[];
  }

  claim(owner: string, file: string, claimId: string, oldId: string, now: number): void {
    this.db.prepare("UPDATE audit_manifest SET state = 'claimed', claim_id = ?, claimed_by = ?, claimed_at = ? WHERE owner = ? AND file = ? AND state = 'open'").run(claimId, oldId, now, owner, file);
  }

  /** Completes a live claim of the revision given. Returns its owner, or undefined when there is none. */
  complete(claimId: string, revision: string, now: number): string | undefined {
    const r = this.db.prepare("SELECT owner, file FROM audit_manifest WHERE claim_id = ? AND revision = ? AND state = 'claimed' AND claimed_at + 90000 > ?").get(claimId, revision, now) as { owner: string; file: string } | undefined;
    if (!r) return undefined;
    this.db.prepare("UPDATE audit_manifest SET state = 'done', claim_id = NULL, claimed_by = NULL WHERE owner = ? AND file = ?").run(r.owner, r.file);
    this.db.prepare("INSERT INTO audit_reviews (owner, file, reviewed_at) VALUES (?, ?, ?) ON CONFLICT(owner, file) DO UPDATE SET reviewed_at = excluded.reviewed_at").run(r.owner, r.file, now);
    return r.owner;
  }

  /** When an entry was last reviewed. */
  reviewedAt(owner: string, file: string): number | undefined {
    return this.db.prepare("SELECT reviewed_at FROM audit_reviews WHERE owner = ? AND file = ?").pluck().get(owner, file) as number | undefined;
  }

  /** A cycle is done once all of it was found and nothing of it is open or claimed. */
  settleCycle(owner: string, now: number): void {
    this.db.prepare("UPDATE audit_cycles SET completed_at = ? WHERE owner = ? AND sealed = 1 AND completed_at IS NULL AND NOT EXISTS (SELECT 1 FROM audit_manifest m WHERE m.owner = audit_cycles.owner AND m.state IN ('open', 'claimed'))").run(now, owner);
  }

  release(oldId: string): void {
    this.db.prepare("UPDATE audit_manifest SET state = 'open', claim_id = NULL, claimed_by = NULL WHERE claimed_by = ? AND state = 'claimed'").run(oldId);
  }

  encounter(clot: string, sessionId: string, generation: number, inputId: string, file: string): void {
    this.db.prepare("INSERT OR IGNORE INTO audit_encounters (clot, session_id, generation, input_id, file) VALUES (?, ?, ?, ?, ?)").run(clot, sessionId, generation, inputId, file);
  }

  sessionEncounters(sessionId: string, generation: number): string[] {
    return this.db.prepare("SELECT DISTINCT file FROM audit_encounters WHERE session_id = ? AND generation = ? ORDER BY file").pluck().all(sessionId, generation) as string[];
  }

  /** Drops what was read for inputs a rewind removed. */
  dropEncounters(clot: string, inputIds: string[]): void {
    const drop = this.db.prepare("DELETE FROM audit_encounters WHERE clot = ? AND input_id = ?");
    for (const id of inputIds) drop.run(clot, id);
  }

  /** Forgets a session's handoff: its session was replaced another way, or began again. */
  drop(oldId: string): void {
    const clot = this.clotOf(oldId);
    this.db.prepare("DELETE FROM session_handoffs WHERE session_id = ? AND phase != 'complete'").run(oldId);
    this.changed(clot);
  }

  /** Forgets what a session read, when a rewind takes it back to its start. */
  forgetSession(sessionId: string): void {
    this.db.prepare("DELETE FROM audit_encounters WHERE session_id = ?").run(sessionId);
  }
}
