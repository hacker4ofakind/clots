import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { slugOf } from "../clot-name.js";

export interface FileRow {
  id: string;
  clot: string;
  sha256: string;
  /** The name the file is downloaded under. */
  name: string;
  size: number;
  mime: string;
  createdAt: number;
}

/** The largest file a Clot may hand over. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  clot TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS files_clot_sha ON files (clot, sha256);
`;

const MIME: Record<string, string> = {
  csv: "text/csv", txt: "text/plain", md: "text/markdown", json: "application/json", pdf: "application/pdf", zip: "application/zip",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", mp4: "video/mp4", webm: "video/webm",
  sql: "application/sql", html: "text/plain", svg: "text/plain", xml: "text/plain",
};

/** A type to download a file as: from its extension, never one that a browser would run. */
export function mimeOf(name: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  return MIME[ext] ?? "application/octet-stream";
}

/** How long a copied file is safe from the sweep while whatever names it is still being stored. */
export const GC_GRACE_MS = 5 * 60_000;

/**
 * The files Clots handed to the user, kept by their content's hash under `<dir>/<clot slug>/<sha256>`: the same file named
 * twice is stored once, whatever the names. A file is kept as long as something names it: a message's widget, or a kept
 * version of a Clapboard (what asks for that is registered with `keepIf`).
 */
export class FileStore {
  private keeps: ((id: string) => boolean)[] = [];

  private ownDir: string | undefined;

  /** `dir` is where the blobs go; without one a temporary folder is made when the first file is stored (a database in memory, for tests). */
  constructor(
    private db: Database.Database,
    dir?: string,
    private now: () => number = Date.now,
  ) {
    this.ownDir = dir;
    db.exec(SCHEMA);
  }

  get dir(): string {
    this.ownDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "clots-files-"));
    return this.ownDir;
  }

  /** Registers a question the store asks before it deletes a file: whether something still names it. */
  keepIf(fn: (id: string) => boolean): void {
    this.keeps.push(fn);
  }

  blobPath(clot: string, sha256: string): string {
    return path.join(this.dir, slugOf(clot), sha256);
  }

  /** Stores a copy. The bytes go to disk once per content; the row says what it is called. `mime` is for a type the caller sniffed itself; otherwise it follows the name. */
  put(clot: string, name: string, bytes: Buffer, mime?: string): FileRow {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const target = this.blobPath(clot, sha256);
    if (!fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // Written beside it and renamed, so a download never reads half a file.
      const tmp = `${target}.${randomUUID()}.tmp`;
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, target);
    }
    const row: FileRow = { id: randomUUID(), clot, sha256, name, size: bytes.length, mime: mime ?? mimeOf(name), createdAt: this.now() };
    this.db.prepare("INSERT INTO files (id, clot, sha256, name, size, mime, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(row.id, row.clot, row.sha256, row.name, row.size, row.mime, row.createdAt);
    return row;
  }

  get(id: string): FileRow | undefined {
    const r: any = this.db.prepare("SELECT * FROM files WHERE id = ?").get(id);
    return r && { id: r.id, clot: r.clot, sha256: r.sha256, name: r.name, size: r.size, mime: r.mime, createdAt: r.created_at };
  }

  /** The stored bytes, or undefined when the blob is gone. */
  read(row: FileRow): Buffer | undefined {
    try {
      return fs.readFileSync(this.blobPath(row.clot, row.sha256));
    } catch {
      return undefined;
    }
  }

  /** Deletes the files nothing names any more, and the blobs no file row uses. Returns how many rows went. */
  gc(at: number = this.now()): number {
    let removed = 0;
    // A file copied in the last minutes may belong to a widget or Clapboard that is still being published: its reference is not stored yet.
    const fresh = at - GC_GRACE_MS;
    for (const r of this.db.prepare("SELECT id FROM files WHERE created_at <= ?").all(fresh) as { id: string }[]) {
      if (this.keeps.some((keep) => keep(r.id))) continue;
      this.db.prepare("DELETE FROM files WHERE id = ?").run(r.id);
      removed += 1;
    }
    const used = new Set((this.db.prepare("SELECT clot, sha256 FROM files").all() as { clot: string; sha256: string }[]).map((r) => this.blobPath(r.clot, r.sha256)));
    if (fs.existsSync(this.dir)) {
      for (const clotDir of fs.readdirSync(this.dir)) {
        const full = path.join(this.dir, clotDir);
        if (!fs.statSync(full).isDirectory()) continue;
        for (const blob of fs.readdirSync(full)) if (!used.has(path.join(full, blob))) fs.rmSync(path.join(full, blob), { force: true });
      }
    }
    return removed;
  }
}
