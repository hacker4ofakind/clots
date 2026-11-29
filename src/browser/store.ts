import type Database from "better-sqlite3";

/** What the browser keeps across a daemon restart: which tab belongs to whom, whether a browser runs, who has control. */
export const BROWSER_SCHEMA = `
CREATE TABLE IF NOT EXISTS browser_tabs (
  clot TEXT NOT NULL,
  tab_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  owner_label TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  last_action_at INTEGER NOT NULL,
  PRIMARY KEY (clot, tab_id)
);
CREATE TABLE IF NOT EXISTS browser_status (
  clot TEXT PRIMARY KEY,
  running INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS browser_control (
  clot TEXT PRIMARY KEY,
  state TEXT NOT NULL
);
`;

export interface StoredTab {
  clot: string;
  tabId: string;
  /** "main" or a worker's id. */
  owner: string;
  ownerLabel: string;
  openedAt: number;
  lastActionAt: number;
}

/** The browser's tables, given the Store's database handle so that src/store.ts does not grow. */
export class BrowserStore {
  constructor(
    private db: Database.Database,
    private now: () => number = Date.now,
  ) {
    db.exec(BROWSER_SCHEMA);
  }

  putTab(tab: StoredTab): void {
    this.db
      .prepare(
        `INSERT INTO browser_tabs (clot, tab_id, owner, owner_label, opened_at, last_action_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (clot, tab_id) DO UPDATE SET owner = excluded.owner, owner_label = excluded.owner_label, last_action_at = excluded.last_action_at`,
      )
      .run(tab.clot, tab.tabId, tab.owner, tab.ownerLabel, tab.openedAt, tab.lastActionAt);
  }

  touchTab(clot: string, tabId: string, at: number): void {
    this.db.prepare("UPDATE browser_tabs SET last_action_at = ? WHERE clot = ? AND tab_id = ?").run(at, clot, tabId);
  }

  deleteTab(clot: string, tabId: string): void {
    this.db.prepare("DELETE FROM browser_tabs WHERE clot = ? AND tab_id = ?").run(clot, tabId);
  }

  clearTabs(clot: string): void {
    this.db.prepare("DELETE FROM browser_tabs WHERE clot = ?").run(clot);
  }

  tabs(clot: string): StoredTab[] {
    const rows = this.db.prepare("SELECT * FROM browser_tabs WHERE clot = ? ORDER BY opened_at").all(clot) as Record<string, unknown>[];
    return rows.map((r) => ({
      clot: r.clot as string,
      tabId: r.tab_id as string,
      owner: r.owner as string,
      ownerLabel: r.owner_label as string,
      openedAt: r.opened_at as number,
      lastActionAt: r.last_action_at as number,
    }));
  }

  hasTab(clot: string, tabId: string): boolean {
    return this.db.prepare("SELECT 1 FROM browser_tabs WHERE clot = ? AND tab_id = ?").get(clot, tabId) !== undefined;
  }

  /** Records that a Clot's browser runs or has stopped. */
  setRunning(clot: string, running: boolean): void {
    this.db
      .prepare("INSERT INTO browser_status (clot, running, updated_at) VALUES (?, ?, ?) ON CONFLICT (clot) DO UPDATE SET running = excluded.running, updated_at = excluded.updated_at")
      .run(clot, running ? 1 : 0, this.now());
  }

  /** Whether the browser was last recorded as running; undefined when it never was. */
  running(clot: string): boolean | undefined {
    const row = this.db.prepare("SELECT running FROM browser_status WHERE clot = ?").get(clot) as { running: number } | undefined;
    return row === undefined ? undefined : row.running === 1;
  }

  getControl(clot: string): string | undefined {
    return (this.db.prepare("SELECT state FROM browser_control WHERE clot = ?").get(clot) as { state: string } | undefined)?.state;
  }

  setControl(clot: string, state: string | undefined): void {
    if (state === undefined) this.db.prepare("DELETE FROM browser_control WHERE clot = ?").run(clot);
    else this.db.prepare("INSERT INTO browser_control (clot, state) VALUES (?, ?) ON CONFLICT (clot) DO UPDATE SET state = excluded.state").run(clot, state);
  }

  /** Every Clot with a control row, for the restart. */
  controlRows(): { clot: string; state: string }[] {
    return this.db.prepare("SELECT clot, state FROM browser_control").all() as { clot: string; state: string }[];
  }
}
