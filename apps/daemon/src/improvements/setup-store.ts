import type Database from "better-sqlite3";

/**
 * What SQLite is the one writer of: the guidance Clots and the user add, the private replacements and exclusions over shared
 * or imported things, the extensions of shipped skills, and what the reviews need to know of them.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS setup_guidance (
  id TEXT NOT NULL,
  layer TEXT NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  paths TEXT NOT NULL,
  PRIMARY KEY (id, layer)
);
CREATE TABLE IF NOT EXISTS setup_overlays (
  layer TEXT NOT NULL,
  family TEXT NOT NULL,
  base_id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (layer, family, base_id)
);
CREATE TABLE IF NOT EXISTS setup_extensions (
  layer TEXT NOT NULL,
  parent TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (layer, parent)
);
CREATE TABLE IF NOT EXISTS setup_reads (
  owner TEXT NOT NULL,
  item TEXT NOT NULL,
  revision TEXT NOT NULL,
  ranges TEXT NOT NULL,
  PRIMARY KEY (owner, item)
);
CREATE TABLE IF NOT EXISTS setup_observations (
  id TEXT PRIMARY KEY,
  clot TEXT NOT NULL,
  family TEXT NOT NULL,
  item TEXT NOT NULL,
  revision TEXT NOT NULL,
  fault TEXT NOT NULL,
  at INTEGER NOT NULL
);
`;

export interface GuidanceRow {
  id: string;
  layer: string;
  title: string;
  text: string;
  paths: string[];
}

/** A layer's own version of something below it: what it says instead, or hidden. `base` is the revision it was made against. */
export interface Overlay {
  mode: "replace" | "hide";
  base: string;
  value: unknown;
}

/** A fault the daemon itself found, which maintenance may cite in place of something the user said. */
export interface Observation {
  id: string;
  clot: string;
  family: string;
  item: string;
  revision: string;
  fault: string;
  at: number;
}

export class SetupStore {
  constructor(private db: Database.Database) {
    db.exec(SCHEMA);
  }

  guidance(layer?: string): GuidanceRow[] {
    const rows = (layer === undefined ? this.db.prepare("SELECT * FROM setup_guidance ORDER BY layer, id").all() : this.db.prepare("SELECT * FROM setup_guidance WHERE layer = ? ORDER BY id").all(layer)) as (Omit<GuidanceRow, "paths"> & { paths: string })[];
    return rows.map((r) => ({ ...r, paths: JSON.parse(r.paths) as string[] }));
  }

  setGuidance(id: string, layer: string, value: Omit<GuidanceRow, "id" | "layer"> | null): void {
    if (value === null) this.db.prepare("DELETE FROM setup_guidance WHERE id = ? AND layer = ?").run(id, layer);
    else this.db.prepare("INSERT OR REPLACE INTO setup_guidance (id, layer, title, text, paths) VALUES (?, ?, ?, ?, ?)").run(id, layer, value.title, value.text, JSON.stringify(value.paths));
  }

  overlay(layer: string, family: string, baseId: string): Overlay | undefined {
    const v = this.db.prepare("SELECT value FROM setup_overlays WHERE layer = ? AND family = ? AND base_id = ?").pluck().get(layer, family, baseId) as string | undefined;
    return v === undefined ? undefined : (JSON.parse(v) as Overlay);
  }

  overlays(family: string, layer?: string): { layer: string; baseId: string; overlay: Overlay }[] {
    const rows = this.db.prepare("SELECT layer, base_id AS baseId, value FROM setup_overlays WHERE family = ? ORDER BY layer, base_id").all(family) as { layer: string; baseId: string; value: string }[];
    return rows.filter((r) => layer === undefined || r.layer === layer).map((r) => ({ layer: r.layer, baseId: r.baseId, overlay: JSON.parse(r.value) as Overlay }));
  }

  setOverlay(layer: string, family: string, baseId: string, overlay: Overlay | null): void {
    if (overlay === null) this.db.prepare("DELETE FROM setup_overlays WHERE layer = ? AND family = ? AND base_id = ?").run(layer, family, baseId);
    else this.db.prepare("INSERT OR REPLACE INTO setup_overlays (layer, family, base_id, value) VALUES (?, ?, ?, ?)").run(layer, family, baseId, JSON.stringify(overlay));
  }

  extension<T>(layer: string, parent: string): T | undefined {
    const v = this.db.prepare("SELECT value FROM setup_extensions WHERE layer = ? AND parent = ?").pluck().get(layer, parent) as string | undefined;
    return v === undefined ? undefined : (JSON.parse(v) as T);
  }

  extensions<T>(): { layer: string; parent: string; value: T }[] {
    return (this.db.prepare("SELECT layer, parent, value FROM setup_extensions ORDER BY parent, layer").all() as { layer: string; parent: string; value: string }[]).map((r) => ({ layer: r.layer, parent: r.parent, value: JSON.parse(r.value) as T }));
  }

  setExtension(layer: string, parent: string, value: unknown): void {
    if (value === null) this.db.prepare("DELETE FROM setup_extensions WHERE layer = ? AND parent = ?").run(layer, parent);
    else this.db.prepare("INSERT OR REPLACE INTO setup_extensions (layer, parent, value) VALUES (?, ?, ?)").run(layer, parent, JSON.stringify(value));
  }

  /** The ranges of an item's text that have been read, for this revision; another revision starts from nothing. */
  read(owner: string, item: string, revision: string): [number, number][] {
    const row = this.db.prepare("SELECT revision, ranges FROM setup_reads WHERE owner = ? AND item = ?").get(owner, item) as { revision: string; ranges: string } | undefined;
    return row && row.revision === revision ? (JSON.parse(row.ranges) as [number, number][]) : [];
  }

  /** Adds a range that was handed over in full. */
  acknowledge(owner: string, item: string, revision: string, from: number, to: number): [number, number][] {
    const all = [...this.read(owner, item, revision), [from, to] as [number, number]].sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const [a, b] of all) {
      const last = merged.at(-1);
      if (last && a <= last[1]) last[1] = Math.max(last[1], b);
      else merged.push([a, b]);
    }
    this.db.prepare("INSERT OR REPLACE INTO setup_reads (owner, item, revision, ranges) VALUES (?, ?, ?, ?)").run(owner, item, revision, JSON.stringify(merged));
    return merged;
  }

  observe(o: Observation): void {
    this.db.prepare("INSERT OR IGNORE INTO setup_observations (id, clot, family, item, revision, fault, at) VALUES (@id, @clot, @family, @item, @revision, @fault, @at)").run(o);
  }

  observation(id: string): Observation | undefined {
    return this.db.prepare("SELECT * FROM setup_observations WHERE id = ?").get(id) as Observation | undefined;
  }
}
