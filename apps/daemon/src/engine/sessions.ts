import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS engine_sessions (
  session_id TEXT PRIMARY KEY,
  clot TEXT NOT NULL,
  engine_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  cost REAL NOT NULL DEFAULT 0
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

  all(): EngineSessionRow[] {
    return this.db.prepare("SELECT * FROM engine_sessions").all().map((r) => this.row(r)!);
  }

  remove(sessionId: string): void {
    this.db.transaction(() => {
      for (const table of ["engine_steps", "engine_messages", "engine_sessions"]) this.db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId);
    })();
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
