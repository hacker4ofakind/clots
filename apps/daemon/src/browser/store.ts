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
CREATE TABLE IF NOT EXISTS teach_recordings (
  id TEXT PRIMARY KEY,
  clot TEXT NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL,
  worker_id TEXT,
  skill_name TEXT,
  summary TEXT,
  skill_md TEXT,
  report TEXT,
  problem TEXT,
  steps INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS teach_recordings_worker ON teach_recordings (worker_id);
`;

/** Where a taught task stands: recorded, being written up by the Teach worker, ready for the user, or ended. */
export type TeachStatus = "recording" | "writing" | "ready" | "failed" | "saved" | "discarded" | "redone" | "lost";

/** One Teach recording, and its card in the chat. */
export interface TeachRow {
  id: string;
  clot: string;
  scope: "clot" | "all";
  status: TeachStatus;
  workerId: string | null;
  skillName: string | null;
  summary: string | null;
  skillMd: string | null;
  /** What the writer said when it finished: the dry run's outcome in its own words. */
  report: string | null;
  /** Why the skill cannot be saved, or why the recording failed. */
  problem: string | null;
  steps: number;
  createdAt: number;
  updatedAt: number;
}

export type TeachPatch = Partial<Pick<TeachRow, "workerId" | "skillName" | "summary" | "skillMd" | "report" | "problem" | "steps">>;

const TEACH_COLUMNS: Record<keyof TeachPatch, string> = { workerId: "worker_id", skillName: "skill_name", summary: "summary", skillMd: "skill_md", report: "report", problem: "problem", steps: "steps" };

const teachRow = (r: Record<string, unknown>): TeachRow => ({
  id: r.id as string,
  clot: r.clot as string,
  scope: r.scope as "clot" | "all",
  status: r.status as TeachStatus,
  workerId: (r.worker_id as string | null) ?? null,
  skillName: (r.skill_name as string | null) ?? null,
  summary: (r.summary as string | null) ?? null,
  skillMd: (r.skill_md as string | null) ?? null,
  report: (r.report as string | null) ?? null,
  problem: (r.problem as string | null) ?? null,
  steps: r.steps as number,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
});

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

  // ---- Teach ---------------------------------------------------------------------------------------------------------

  createTeach(row: Pick<TeachRow, "id" | "clot" | "scope">): TeachRow {
    const at = this.now();
    this.db.prepare("INSERT INTO teach_recordings (id, clot, scope, status, created_at, updated_at) VALUES (?, ?, ?, 'recording', ?, ?)").run(row.id, row.clot, row.scope, at, at);
    return this.getTeach(row.id)!;
  }

  getTeach(id: string): TeachRow | undefined {
    const r = this.db.prepare("SELECT * FROM teach_recordings WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r && teachRow(r);
  }

  teachByWorker(workerId: string): TeachRow | undefined {
    const r = this.db.prepare("SELECT * FROM teach_recordings WHERE worker_id = ?").get(workerId) as Record<string, unknown> | undefined;
    return r && teachRow(r);
  }

  teachWithStatus(...statuses: TeachStatus[]): TeachRow[] {
    const marks = statuses.map(() => "?").join(",");
    return (this.db.prepare(`SELECT * FROM teach_recordings WHERE status IN (${marks}) ORDER BY created_at`).all(...statuses) as Record<string, unknown>[]).map(teachRow);
  }

  /**
   * Moves a recording from one of the `from` states to `to` in one statement, so two clicks (Save twice, Save and Discard) cannot both
   * win: false when it was not in one of them. `patch` fields are written with the change.
   */
  moveTeach(id: string, from: TeachStatus[], to: TeachStatus, patch: TeachPatch = {}): boolean {
    const sets = ["status = ?", "updated_at = ?"];
    const args: unknown[] = [to, this.now()];
    for (const [key, value] of Object.entries(patch) as [keyof TeachPatch, unknown][]) {
      sets.push(`${TEACH_COLUMNS[key]} = ?`);
      args.push(value ?? null);
    }
    args.push(id, ...from);
    const r = this.db.prepare(`UPDATE teach_recordings SET ${sets.join(", ")} WHERE id = ? AND status IN (${from.map(() => "?").join(",")})`).run(...args);
    return r.changes > 0;
  }
}
