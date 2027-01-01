import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS engine_sessions (
  session_id TEXT PRIMARY KEY,
  clot TEXT NOT NULL,
  engine_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  cost REAL NOT NULL DEFAULT 0,
  -- When it was first seen that nothing uses it any more; null while something does.
  ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS engine_messages (
  message_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  prompt_id TEXT,
  sent_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS engine_messages_prompt ON engine_messages (session_id, prompt_id);
CREATE TABLE IF NOT EXISTS engine_steps (
  step_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL
);`;

/** How long the engine keeps a session nothing uses any more. */
const KEEP_MS = 30 * 24 * 3600 * 1000;

/** An ID as OpenCode makes its own: the time in twelve hex digits, then chance. A session's run backwards, so that the newest is first. */
let last = 0;
export function engineIdentifier(prefix: "msg" | "ses", now = Date.now()): string {
  // One for each call, in the order they are made.
  last = Math.max(last + 1, now * 0x1000);
  const mask = BigInt("0xffffffffffff");
  const time = BigInt(last) & mask;
  const value = prefix === "ses" ? mask - time : time;
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  return `${prefix}_${value.toString(16).padStart(12, "0")}${Array.from(randomBytes(14), (byte) => chars[byte % 62]).join("")}`;
}

export interface EngineSessionRow {
  sessionId: string;
  clot: string;
  engineId: string;
  createdAt: number;
  cost: number;
}

/** Which of the engine's sessions and messages are which of the daemon's. */
export class EngineSessions {
  constructor(private db: Database.Database) {
    db.exec(SCHEMA);
  }

  private row = (r: any): EngineSessionRow | undefined => r && { sessionId: r.session_id, clot: r.clot, engineId: r.engine_id, createdAt: r.created_at, cost: r.cost };

  get(sessionId: string): EngineSessionRow | undefined {
    return this.row(this.db.prepare("SELECT * FROM engine_sessions WHERE session_id = ?").get(sessionId));
  }

  /** Gives a session of the daemon's an ID in the engine: a new one each time, for one that begins again. Its cost goes on. */
  begin(sessionId: string, clot: string, now = Date.now()): EngineSessionRow {
    const engineId = engineIdentifier("ses");
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO engine_sessions (session_id, clot, engine_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET engine_id = excluded.engine_id, created_at = excluded.created_at").run(sessionId, clot, engineId, now);
      this.db.prepare("DELETE FROM engine_messages WHERE session_id = ?").run(sessionId);
    })();
    return this.get(sessionId)!;
  }

  /**
   * For a session that is to begin again under its ID: it gets a new one in the engine, and the one it had stays on record under a name
   * nothing uses, so that it is deleted with the others. Its cost goes on.
   */
  setAside(sessionId: string, now = Date.now()): void {
    const old = this.get(sessionId);
    if (!old) return;
    this.db.transaction(() => {
      this.db.prepare("UPDATE engine_sessions SET session_id = ?, cost = 0 WHERE session_id = ?").run(`${sessionId}~${old.engineId}`, sessionId);
      this.db.prepare("DELETE FROM engine_messages WHERE session_id = ?").run(sessionId);
      this.db.prepare("INSERT INTO engine_sessions (session_id, clot, engine_id, created_at, cost) VALUES (?, ?, ?, ?, ?)").run(sessionId, old.clot, engineIdentifier("ses"), now, old.cost);
    })();
  }

  all(): EngineSessionRow[] {
    return this.db.prepare("SELECT * FROM engine_sessions").all().map((r) => this.row(r)!);
  }

  remove(sessionId: string): void {
    this.db.transaction(() => {
      for (const table of ["engine_steps", "engine_messages", "engine_sessions"]) this.db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId);
    })();
  }

  /**
   * Deletes from the engine, with their subagents', the sessions that ended more than 30 days ago: a main session that was replaced, or a
   * closed worker's. `used` says whether one is still a Clot's or a listed worker's. Called once a day.
   */
  async tidy(o: { now: number; used(sessionId: string): boolean; remove(engineId: string): Promise<void> }): Promise<number> {
    let removed = 0;
    const rows = this.db.prepare("SELECT session_id, engine_id, ended_at FROM engine_sessions").all() as { session_id: string; engine_id: string; ended_at: number | null }[];
    const mark = (id: string, at: number | null) => this.db.prepare("UPDATE engine_sessions SET ended_at = ? WHERE session_id = ?").run(at, id);
    for (const { session_id: id, engine_id: engineId, ended_at: endedAt } of rows) {
      if (o.used(id)) {
        if (endedAt !== null) mark(id, null);
      } else if (endedAt === null) mark(id, o.now);
      else if (o.now - endedAt > KEEP_MS) {
        // A failure leaves it for the next day.
        const gone = await o.remove(engineId).then(() => true, () => false);
        if (!gone || o.used(id)) continue;
        this.remove(id);
        removed += 1;
      }
    }
    return removed;
  }

  /** Writes a message down before it is sent, under the ID it is sent with. */
  message(sessionId: string, promptId: string | undefined, now = Date.now()): string {
    const id = engineIdentifier("msg");
    this.db.prepare("INSERT INTO engine_messages (message_id, session_id, prompt_id, sent_at) VALUES (?, ?, ?, ?)").run(id, sessionId, promptId ?? null, now);
    return id;
  }

  /** The messages sent for a prompt, the first one first. */
  sent(sessionId: string, promptId: string): string[] {
    return this.db.prepare("SELECT message_id FROM engine_messages WHERE session_id = ? AND prompt_id = ? ORDER BY rowid").pluck().all(sessionId, promptId) as string[];
  }

  known(messageId: string): boolean {
    return this.db.prepare("SELECT 1 FROM engine_messages WHERE message_id = ?").get(messageId) !== undefined;
  }

  /** Whether a message is one the daemon sent for no prompt: what a stop hook had to say. */
  unprompted(messageId: string): boolean {
    return this.db.prepare("SELECT 1 FROM engine_messages WHERE message_id = ? AND prompt_id IS NULL").get(messageId) !== undefined;
  }

  /** A message that never reached the session. */
  drop(messageId: string): void {
    this.db.prepare("DELETE FROM engine_messages WHERE message_id = ?").run(messageId);
  }

  /** Raises a session's cost by a step's, once however often it is told. Never lowered: a rewind takes no cost back. */
  addCost(sessionId: string, stepId: string, usd: number): void {
    this.db.transaction(() => {
      if (this.db.prepare("INSERT OR IGNORE INTO engine_steps (step_id, session_id) VALUES (?, ?)").run(stepId, sessionId).changes === 1) this.db.prepare("UPDATE engine_sessions SET cost = cost + ? WHERE session_id = ?").run(usd, sessionId);
    })();
  }

  cost(sessionId: string): number {
    return this.get(sessionId)?.cost ?? 0;
  }
}
