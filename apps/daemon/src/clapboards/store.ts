import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import type { FileRefView } from "@clots/ui-api-schemas";
import { slugOf } from "../clot-name.js";

/** How many versions of a Clapboard are kept. */
export const KEEP_VERSIONS = 50;
/** A Clapboard's name in its address and on disk. `assets` is taken: it is the folder of its pictures. */
export const SLUG = /^[a-z0-9-]{1,48}$/;
export const RESERVED_SLUGS = new Set(["assets"]);

export const validSlug = (slug: string): boolean => SLUG.test(slug) && !RESERVED_SLUGS.has(slug);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS clapboards (
  clot TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (clot, slug)
);
CREATE TABLE IF NOT EXISTS clapboard_versions (
  clot TEXT NOT NULL,
  slug TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  files TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (clot, slug, version)
);
CREATE TABLE IF NOT EXISTS clapboard_state (
  clot TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (clot, slug, name)
);
`;

export interface ClapboardRow {
  clot: string;
  slug: string;
  title: string;
  version: number;
  updatedAt: number;
}

export interface VersionRow {
  version: number;
  title: string;
  files: FileRefView[];
  createdAt: number;
}

/** Most variables a Clapboard may keep, and the longest value of one. */
export const MAX_STATE_VARIABLES = 200;
export const MAX_STATE_BYTES = 64 * 1024;

/**
 * The Clapboards a Clot published: the newest version of each (its source is a file under `<dir>/<clot slug>/<slug>/<n>.clap`), a
 * list of the versions kept, and the `stored()` values the user's devices saved. A new version keeps the values of variables it
 * still has, and so does a version that drops one: the value stays for when it comes back.
 */
export class ClapboardStore {
  private ownDir: string | undefined;

  constructor(
    private db: Database.Database,
    dir?: string,
    private now: () => number = Date.now,
  ) {
    this.ownDir = dir;
    db.exec(SCHEMA);
  }

  /** Where the sources go; without a folder a temporary one is made when the first version is stored (tests). */
  get dir(): string {
    this.ownDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "clots-clapboards-"));
    return this.ownDir;
  }

  private folder(clot: string, slug: string): string {
    return path.join(this.dir, slugOf(clot), slug);
  }

  list(clot: string): ClapboardRow[] {
    return (this.db.prepare("SELECT * FROM clapboards WHERE clot = ? ORDER BY updated_at DESC").all(clot) as any[]).map(toRow);
  }

  get(clot: string, slug: string): ClapboardRow | undefined {
    const r = this.db.prepare("SELECT * FROM clapboards WHERE clot = ? AND slug = ?").get(clot, slug);
    return r ? toRow(r) : undefined;
  }

  /** The source of a version (the newest by default). */
  source(clot: string, slug: string, version?: number): string | undefined {
    const v = version ?? this.get(clot, slug)?.version;
    if (v === undefined) return undefined;
    try {
      return fs.readFileSync(path.join(this.folder(clot, slug), `${v}.clap`), "utf8");
    } catch {
      return undefined;
    }
  }

  /** Stores a new version: the first when the Clapboard is new. The oldest beyond fifty are dropped. */
  saveVersion(clot: string, slug: string, v: { source: string; title: string; files: FileRefView[] }): { version: number; created: boolean } {
    const before = this.get(clot, slug);
    const version = (before?.version ?? 0) + 1;
    fs.mkdirSync(this.folder(clot, slug), { recursive: true });
    fs.writeFileSync(path.join(this.folder(clot, slug), `${version}.clap`), v.source);
    const at = this.now();
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO clapboard_versions (clot, slug, version, title, files, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(clot, slug, version, v.title, v.files.length === 0 ? null : JSON.stringify(v.files), at);
      this.db.prepare("INSERT INTO clapboards (clot, slug, title, version, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(clot, slug) DO UPDATE SET title = excluded.title, version = excluded.version, updated_at = excluded.updated_at").run(clot, slug, v.title, version, at);
    })();
    this.prune(clot, slug);
    return { version, created: before === undefined };
  }

  private prune(clot: string, slug: string): void {
    const old = this.db.prepare("SELECT version FROM clapboard_versions WHERE clot = ? AND slug = ? ORDER BY version DESC LIMIT -1 OFFSET ?").all(clot, slug, KEEP_VERSIONS) as { version: number }[];
    for (const { version } of old) {
      this.db.prepare("DELETE FROM clapboard_versions WHERE clot = ? AND slug = ? AND version = ?").run(clot, slug, version);
      fs.rmSync(path.join(this.folder(clot, slug), `${version}.clap`), { force: true });
    }
  }

  versions(clot: string, slug: string): VersionRow[] {
    return (this.db.prepare("SELECT * FROM clapboard_versions WHERE clot = ? AND slug = ? ORDER BY version DESC").all(clot, slug) as any[]).map((r) => ({ version: r.version, title: r.title, files: r.files === null ? [] : JSON.parse(r.files), createdAt: r.created_at }));
  }

  /** The files a Clapboard's newest version names, to show them in its cards. */
  files(clot: string, slug: string): FileRefView[] {
    const version = this.get(clot, slug)?.version;
    return version === undefined ? [] : (this.versions(clot, slug).find((v) => v.version === version)?.files ?? []);
  }

  /** Whether a kept version of any Clapboard names this file. */
  usesFile(fileId: string): boolean {
    return (this.db.prepare("SELECT COUNT(*) FROM clapboard_versions WHERE files LIKE ?").pluck().get(`%"id":"${fileId}"%`) as number) > 0;
  }

  /** Takes a Clapboard down: its versions, its saved values and its folder. */
  remove(clot: string, slug: string): boolean {
    // A name that is not a plain slug never reaches the file system, and neither does one with no board.
    if (!validSlug(slug) || this.get(clot, slug) === undefined) return false;
    this.db.transaction(() => {
      for (const table of ["clapboards", "clapboard_versions", "clapboard_state"]) this.db.prepare(`DELETE FROM ${table} WHERE clot = ? AND slug = ?`).run(clot, slug);
    })();
    // The board is already gone from the database: a folder that cannot be removed now is an orphan, never a reason to keep the board or hide its removal.
    try {
      fs.rmSync(this.folder(clot, slug), { recursive: true, force: true });
    } catch (error) {
      console.error(`[clapboards] could not remove the folder of ${clot}/${slug}:`, error);
    }
    return true;
  }

  /** The values the user's devices saved, by variable. */
  state(clot: string, slug: string): Record<string, { value: unknown; at: number }> {
    const out: Record<string, { value: unknown; at: number }> = {};
    for (const r of this.db.prepare("SELECT name, value, at FROM clapboard_state WHERE clot = ? AND slug = ?").all(clot, slug) as any[]) out[r.name] = { value: JSON.parse(r.value), at: r.at };
    return out;
  }

  /** Saves one value. The newest write of a variable wins, by the time its device made it. False when an older write lost, or it is too much. */
  setState(clot: string, slug: string, name: string, value: unknown, at: number): boolean {
    const json = JSON.stringify(value) ?? "null";
    if (json.length > MAX_STATE_BYTES) return false;
    const known = this.db.prepare("SELECT at FROM clapboard_state WHERE clot = ? AND slug = ? AND name = ?").get(clot, slug, name) as { at: number } | undefined;
    if (known && known.at > at) return false;
    if (!known && (this.db.prepare("SELECT COUNT(*) FROM clapboard_state WHERE clot = ? AND slug = ?").pluck().get(clot, slug) as number) >= MAX_STATE_VARIABLES) return false;
    this.db.prepare("INSERT INTO clapboard_state (clot, slug, name, value, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(clot, slug, name) DO UPDATE SET value = excluded.value, at = excluded.at").run(clot, slug, name, json, at);
    return true;
  }
}

function toRow(r: any): ClapboardRow {
  return { clot: r.clot, slug: r.slug, title: r.title, version: r.version, updatedAt: r.updated_at };
}
