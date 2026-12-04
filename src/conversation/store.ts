import type Database from "better-sqlite3";
import type { AskResult, FileRefView, WidgetBlock } from "@clots/ui-api-schemas";

/**
 * What each row of a Clot's chat is. `user` and `clot` are the two sides of the conversation; `activity`
 * is a tool-activity line or the turn's summary; `note` is the daemon speaking (a rollover, the outcome of
 * an ask, a notice); `ask` points at an ask by its ID; `workers` points at a turn's workers; `onboarding` is a
 * Clot's setup checklist and `setup` a card of the scripted onboarding chat.
 */
export type MessageKind = "user" | "clot" | "activity" | "note" | "ask" | "workers" | "teach" | "onboarding" | "setup";

export interface MessageRow {
  /** Rows are ordered by this. */
  seq: number;
  id: string;
  clot: string;
  /** The Clot's session when it was stored: the UI marks a rollover where it changes. */
  sessionId: string | null;
  kind: MessageKind;
  text: string;
  /** An ask's ID for `ask`; a turn's ID for `workers`; a recording's ID for `teach`. */
  ref: string | null;
  /** Extra structure: an activity line's icon, a turn summary's files and commands, a note's recap flag. */
  data: Record<string, unknown> | null;
  createdAt: number;
  /** How many images are attached. */
  images: number;
}

export interface ImageRow {
  mediaType: string;
  data: Buffer;
}

/** What is kept of an ask after it closes, so its card can still be shown and a late answer can be told how it ended. */
export interface AskHistoryRow {
  id: number;
  clot: string;
  kind: string;
  summary: string;
  /** What the card showed, as JSON. */
  view: unknown;
  outcome: string;
  /** How it ended; null for a row closed before this was kept. */
  result: AskResult | null;
  closedAt: number;
  /** The idempotency key of the answer that closed it, if it had one. */
  answerKey: string | null;
}

/** The Clot, as the UI keeps it: what has been read, and its place in the list. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  clot TEXT NOT NULL,
  session_id TEXT,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  ref TEXT,
  data TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_clot ON messages (clot, seq);
CREATE TABLE IF NOT EXISTS message_images (
  message_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (message_id, n)
);
CREATE TABLE IF NOT EXISTS ask_history (
  id INTEGER PRIMARY KEY,
  clot TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  view TEXT NOT NULL,
  outcome TEXT NOT NULL,
  result TEXT,
  closed_at INTEGER NOT NULL,
  answer_key TEXT
);
CREATE TABLE IF NOT EXISTS read_marks (
  clot TEXT PRIMARY KEY,
  seq INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ui_prefs (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS widget_blocks (
  message_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  status TEXT NOT NULL,
  errors TEXT,
  files TEXT,
  PRIMARY KEY (message_id, idx)
);
CREATE TABLE IF NOT EXISTS widget_submissions (
  message_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  vals TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (message_id, idx)
);
`;

/** A widget of a message as stored: its fence's index, and how the checker left it. */
export type BlockRow = Omit<WidgetBlock, "submitted">;

/** How many closed asks are remembered. */
export const ASK_HISTORY_LIMIT = 500;

function toMessage(r: any): MessageRow {
  return {
    seq: r.seq,
    id: r.id,
    clot: r.clot,
    sessionId: r.session_id,
    kind: r.kind,
    text: r.text,
    ref: r.ref,
    data: r.data === null ? null : JSON.parse(r.data),
    createdAt: r.created_at,
    images: r.images ?? 0,
  };
}

const SELECT = "SELECT messages.*, (SELECT COUNT(*) FROM message_images WHERE message_id = messages.id) AS images FROM messages";

/** The conversation tables: every Clot's chat, the images in it, the history of closed asks and the UI's own preferences. */
export class ConversationStore {
  constructor(private db: Database.Database) {
    db.exec(SCHEMA);
    // A database from before an ask's result was kept.
    if (!(db.prepare("PRAGMA table_info(ask_history)").all() as { name: string }[]).some((c) => c.name === "result")) db.exec("ALTER TABLE ask_history ADD COLUMN result TEXT");
  }

  /**
   * Stores a message. A row with the same ID is left as it was and `created` is false: the client's
   * message ID is the idempotency key for a send that was retried.
   */
  add(m: { id: string; clot: string; sessionId: string | null; kind: MessageKind; text: string; ref?: string | null; data?: Record<string, unknown> | null; createdAt: number; images?: ImageRow[] }): { row: MessageRow; created: boolean } {
    const insert = this.db.transaction(() => {
      const info = this.db.prepare("INSERT OR IGNORE INTO messages (id, clot, session_id, kind, text, ref, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(m.id, m.clot, m.sessionId, m.kind, m.text, m.ref ?? null, m.data === undefined || m.data === null ? null : JSON.stringify(m.data), m.createdAt);
      if (info.changes === 1) (m.images ?? []).forEach((image, n) => this.db.prepare("INSERT INTO message_images (message_id, n, media_type, data) VALUES (?, ?, ?, ?)").run(m.id, n, image.mediaType, image.data));
      return info.changes === 1;
    });
    const created = insert();
    return { row: this.get(m.id)!, created };
  }

  get(id: string): MessageRow | undefined {
    const r = this.db.prepare(`${SELECT} WHERE id = ?`).get(id);
    return r ? toMessage(r) : undefined;
  }

  /** Whether any Clot's chat holds a message. */
  hasAny(): boolean {
    return this.db.prepare("SELECT 1 FROM messages LIMIT 1").get() !== undefined;
  }

  /** What the UI draws a message from, replaced: a card that is answered or withdrawn. */
  setData(id: string, data: Record<string, unknown>): void {
    this.db.prepare("UPDATE messages SET data = ? WHERE id = ?").run(JSON.stringify(data), id);
  }

  /** A Clot's messages, newest first, `limit` of them, starting before the message `before` (by ID). */
  list(clot: string, before?: string, limit = 50): MessageRow[] {
    const cursor = before === undefined ? undefined : (this.db.prepare("SELECT seq FROM messages WHERE id = ? AND clot = ?").pluck().get(before, clot) as number | undefined);
    const rows = cursor === undefined ? this.db.prepare(`${SELECT} WHERE clot = ? ORDER BY seq DESC LIMIT ?`).all(clot, limit) : this.db.prepare(`${SELECT} WHERE clot = ? AND seq < ? ORDER BY seq DESC LIMIT ?`).all(clot, cursor, limit);
    return rows.map(toMessage);
  }

  /** Every message of a Clot from one sequence number on, oldest first. */
  fromSeq(clot: string, seq: number): MessageRow[] {
    return this.db.prepare(`${SELECT} WHERE clot = ? AND seq >= ? ORDER BY seq`).all(clot, seq).map(toMessage);
  }

  /**
   * Deletes a Clot's messages from a sequence number on, with their pictures and widgets, all or nothing.
   * Returns the rows that were removed, oldest first. The history of closed asks is not touched.
   */
  deleteFrom(clot: string, seq: number): MessageRow[] {
    return this.db.transaction(() => {
      const rows = this.fromSeq(clot, seq);
      const ids = rows.map((r) => r.id);
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const marks = chunk.map(() => "?").join(",");
        this.db.prepare(`DELETE FROM message_images WHERE message_id IN (${marks})`).run(...chunk);
        this.db.prepare(`DELETE FROM widget_blocks WHERE message_id IN (${marks})`).run(...chunk);
        this.db.prepare(`DELETE FROM widget_submissions WHERE message_id IN (${marks})`).run(...chunk);
        this.db.prepare(`DELETE FROM messages WHERE id IN (${marks})`).run(...chunk);
      }
      return rows;
    })();
  }

  /** The last `n` messages of the two sides of the conversation (the user's and the Clot's), oldest first. */
  lastExchange(clot: string, n: number): { role: "user" | "clot"; text: string }[] {
    const rows: any[] = this.db.prepare("SELECT kind, text FROM messages WHERE clot = ? AND kind IN ('user', 'clot') ORDER BY seq DESC LIMIT ?").all(clot, n);
    return rows.reverse().map((r) => ({ role: r.kind, text: r.text }));
  }

  /** The text of a message, replaced: a streamed reply's final text, or a widget rewritten after the checker's errors. */
  setText(id: string, text: string): void {
    this.db.prepare("UPDATE messages SET text = ? WHERE id = ?").run(text, id);
  }

  /** The widgets of a message: every one it has, replacing what was stored. */
  setBlocks(messageId: string, blocks: BlockRow[]): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM widget_blocks WHERE message_id = ?").run(messageId);
      for (const b of blocks) this.setBlock(messageId, b);
    })();
  }

  setBlock(messageId: string, b: BlockRow): void {
    this.db
      .prepare("INSERT INTO widget_blocks (message_id, idx, status, errors, files) VALUES (?, ?, ?, ?, ?) ON CONFLICT(message_id, idx) DO UPDATE SET status = excluded.status, errors = excluded.errors, files = excluded.files")
      .run(messageId, b.index, b.status, b.errors === undefined || b.errors.length === 0 ? null : JSON.stringify(b.errors), b.files === undefined || b.files.length === 0 ? null : JSON.stringify(b.files));
  }

  /** The widgets of some messages, with what was submitted in each, by message ID. A message with none is not in the map. */
  blocksFor(ids: string[]): Map<string, WidgetBlock[]> {
    const out = new Map<string, WidgetBlock[]>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const marks = chunk.map(() => "?").join(",");
      const submitted = new Map<string, Record<string, string>>();
      for (const r of this.db.prepare(`SELECT message_id, idx, vals FROM widget_submissions WHERE message_id IN (${marks})`).all(...chunk) as any[]) submitted.set(`${r.message_id}:${r.idx}`, JSON.parse(r.vals));
      for (const r of this.db.prepare(`SELECT * FROM widget_blocks WHERE message_id IN (${marks}) ORDER BY message_id, idx`).all(...chunk) as any[]) {
        const block: WidgetBlock = {
          index: r.idx,
          status: r.status,
          ...(r.errors === null ? {} : { errors: JSON.parse(r.errors) }),
          ...(r.files === null ? {} : { files: JSON.parse(r.files) as FileRefView[] }),
          ...(submitted.has(`${r.message_id}:${r.idx}`) ? { submitted: submitted.get(`${r.message_id}:${r.idx}`) } : {}),
        };
        const list = out.get(r.message_id);
        if (list) list.push(block);
        else out.set(r.message_id, [block]);
      }
    }
    return out;
  }

  blocksOf(messageId: string): WidgetBlock[] {
    return this.blocksFor([messageId]).get(messageId) ?? [];
  }

  /** Records what a widget was submitted with. False when it already was: a widget is submitted once. */
  addSubmission(messageId: string, index: number, values: Record<string, string>, at: number): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO widget_submissions (message_id, idx, vals, at) VALUES (?, ?, ?, ?)").run(messageId, index, JSON.stringify(values), at).changes === 1;
  }

  hasSubmission(messageId: string, index: number): boolean {
    return this.db.prepare("SELECT 1 FROM widget_submissions WHERE message_id = ? AND idx = ?").get(messageId, index) !== undefined;
  }

  /** How many widgets name this file (by the ID in their `files`), to know whether anything still needs it. File IDs are UUIDs, so they hold no LIKE wildcard. */
  blocksWithFile(fileId: string): number {
    return this.db.prepare("SELECT COUNT(*) FROM widget_blocks WHERE files LIKE ?").pluck().get(`%"id":"${fileId}"%`) as number;
  }

  /** An image attached to a message. */
  image(messageId: string, n: number): ImageRow | undefined {
    const r: any = this.db.prepare("SELECT media_type, data FROM message_images WHERE message_id = ? AND n = ?").get(messageId, n);
    return r && { mediaType: r.media_type, data: r.data };
  }

  /** Every image of a message, in order. */
  imagesOf(messageId: string): ImageRow[] {
    return (this.db.prepare("SELECT media_type, data FROM message_images WHERE message_id = ? ORDER BY n").all(messageId) as any[]).map((r) => ({ mediaType: r.media_type, data: r.data }));
  }

  /** The newest message of a Clot of a kind, or undefined. */
  latest(clot: string, kind: MessageKind): MessageRow | undefined {
    const r = this.db.prepare(`${SELECT} WHERE clot = ? AND kind = ? ORDER BY seq DESC LIMIT 1`).get(clot, kind);
    return r ? toMessage(r) : undefined;
  }

  /** Marks everything in a Clot's chat as read. */
  markRead(clot: string): void {
    const seq = (this.db.prepare("SELECT MAX(seq) FROM messages WHERE clot = ?").pluck().get(clot) as number | null) ?? 0;
    this.db.prepare("INSERT INTO read_marks (clot, seq) VALUES (?, ?) ON CONFLICT(clot) DO UPDATE SET seq = excluded.seq").run(clot, seq);
  }

  /** How many replies the Clot has written that the user has not looked at. */
  unread(clot: string): number {
    const read = (this.db.prepare("SELECT seq FROM read_marks WHERE clot = ?").pluck().get(clot) as number | undefined) ?? 0;
    return this.db.prepare("SELECT COUNT(*) FROM messages WHERE clot = ? AND kind = 'clot' AND seq > ?").pluck().get(clot, read) as number;
  }

  /** The newest ask-message ID of a Clot's chat for an ask, so the UI can scroll to its card. */
  askMessage(askId: number): MessageRow | undefined {
    const r = this.db.prepare(`${SELECT} WHERE kind = 'ask' AND ref = ? ORDER BY seq DESC LIMIT 1`).get(String(askId));
    return r ? toMessage(r) : undefined;
  }

  /** Remembers how an ask ended. Only the newest are kept. */
  recordAskOutcome(a: Omit<AskHistoryRow, "result"> & { result: AskResult }): void {
    this.db.prepare("INSERT OR REPLACE INTO ask_history (id, clot, kind, summary, view, outcome, result, closed_at, answer_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(a.id, a.clot, a.kind, a.summary, JSON.stringify(a.view), a.outcome, a.result, a.closedAt, a.answerKey);
    this.db.prepare("DELETE FROM ask_history WHERE id <= (SELECT id FROM ask_history ORDER BY id DESC LIMIT 1 OFFSET ?)").run(ASK_HISTORY_LIMIT);
  }

  askOutcome(id: number): AskHistoryRow | undefined {
    const r: any = this.db.prepare("SELECT * FROM ask_history WHERE id = ?").get(id);
    return r && { id: r.id, clot: r.clot, kind: r.kind, summary: r.summary, view: JSON.parse(r.view), outcome: r.outcome, result: r.result ?? null, closedAt: r.closed_at, answerKey: r.answer_key };
  }

  /** The UI's preferences, one JSON value by key. */
  pref(key: string): unknown {
    const v = this.db.prepare("SELECT value FROM ui_prefs WHERE key = ?").pluck().get(key) as string | undefined;
    return v === undefined ? undefined : JSON.parse(v);
  }

  setPref(key: string, value: unknown): void {
    this.db.prepare("INSERT INTO ui_prefs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, JSON.stringify(value));
  }
}
