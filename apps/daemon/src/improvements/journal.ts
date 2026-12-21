import type Database from "better-sqlite3";
import { keyOf, SHARED_LAYER, type Observed, type ResourceAdapter } from "./resources.js";
import type { ProposalRef, ResourceKey, ScopePlan, Step } from "./types.js";

/**
 * One journal for every change that spans writers. Cross-store writes cannot share a transaction, so what is meant is
 * kept first, each write is verified by looking, and the source is retired only after the destination is seen to hold what
 * it should. After a stop, reality is looked at before anything is tried again.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS improvement_steps (
  improvement_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  op_id TEXT NOT NULL,
  state TEXT NOT NULL,
  note TEXT,
  PRIMARY KEY (improvement_id, revision, idx)
);
CREATE TABLE IF NOT EXISTS improvement_claims (
  key TEXT PRIMARY KEY,
  improvement_id INTEGER NOT NULL
);
`;

/** The counter and the marker a backup looks at, before it copies the database and after its last volume. */
export const MOVES_KEY = "setup:moves";
export const MOVING_KEY = "setup:moving";

export type StepState = "intent" | "verified" | "waiting";

/** The operation of one step: the same however often it is taken up again. */
export const opIdOf = (ref: ProposalRef, scope: string, idx: number): string => `${ref.id}:${ref.revision}:${scope}:${idx}`;

export interface JournalStore {
  db: Database.Database;
  getState(key: string): string | undefined;
  setState(key: string, value: string): void;
  deleteState(key: string): void;
  inTransaction<T>(step: () => T): T;
}

export class Journal {
  constructor(private s: JournalStore) {
    s.db.exec(SCHEMA);
  }

  /** Takes every key for a proposal, all or none. Returns the proposal that holds one of them instead. */
  claim(id: number, keys: ResourceKey[]): number | undefined {
    const names = [...new Set(keys.map(keyOf))].sort();
    return this.s.inTransaction(() => {
      for (const name of names) {
        const holder = this.holder(name);
        if (holder !== undefined && holder !== id) return holder;
      }
      for (const name of names) this.s.db.prepare("INSERT OR IGNORE INTO improvement_claims (key, improvement_id) VALUES (?, ?)").run(name, id);
      return undefined;
    });
  }

  holder(key: string): number | undefined {
    return this.s.db.prepare("SELECT improvement_id FROM improvement_claims WHERE key = ?").pluck().get(key) as number | undefined;
  }

  release(id: number): void {
    this.s.db.prepare("DELETE FROM improvement_claims WHERE improvement_id = ?").run(id);
  }

  states(ref: ProposalRef): Map<number, StepState> {
    const rows = this.s.db.prepare("SELECT idx, state FROM improvement_steps WHERE improvement_id = ? AND revision = ?").all(ref.id, ref.revision) as { idx: number; state: StepState }[];
    return new Map(rows.map((r) => [r.idx, r.state]));
  }

  set(ref: ProposalRef, idx: number, opId: string, state: StepState): void {
    this.s.db.prepare("INSERT OR REPLACE INTO improvement_steps (improvement_id, revision, idx, op_id, state) VALUES (?, ?, ?, ?, ?)").run(ref.id, ref.revision, idx, opId, state);
  }

  /** Takes the writes already verified over to a new revision of the same choice, whose steps keep their places. */
  carry(ref: ProposalRef, scope: string, states: Map<number, StepState>): void {
    for (const [i, state] of states) if (state === "verified") this.set(ref, i, opIdOf(ref, scope, i), state);
  }

  /** Records the outcome and lets go in one commit: a stop between would leave an applied change holding its claims. */
  finish(id: number, record: () => void): void {
    this.s.inTransaction(() => {
      record();
      this.release(id);
      this.moving(id, false);
    });
  }

  /** Whether any write of a proposal, under any of its revisions, is made or waiting. */
  started(id: number): boolean {
    return this.s.db.prepare("SELECT 1 FROM improvement_steps WHERE improvement_id = ? AND state IN ('verified', 'waiting') LIMIT 1").get(id) !== undefined;
  }

  /** Marks a change of several writers as under way, or done. Waiting on a provider alone does not hold the mark. */
  moving(id: number, on: boolean): void {
    this.s.inTransaction(() => {
      const now = new Set(JSON.parse(this.s.getState(MOVING_KEY) ?? "[]") as number[]);
      if (now.has(id) === on) return;
      if (on) now.add(id);
      else now.delete(id);
      if (now.size === 0) this.s.deleteState(MOVING_KEY);
      else this.s.setState(MOVING_KEY, JSON.stringify([...now]));
      this.s.setState(MOVES_KEY, String(Number(this.s.getState(MOVES_KEY) ?? 0) + 1));
    });
  }
}

export type RunResult =
  | { status: "applied" }
  | { status: "waiting"; note: string }
  /** Nothing was written and what it rested on changed. */
  | { status: "stale" }
  /** `partial`: some steps are made and verified, and stay. `changed`: the rest is different now, and needs a fresh yes. */
  | { status: "failed"; reason: string; partial: boolean; changed?: boolean };

const nameOf = (s: Step) => `${s.key.family} ${s.key.id}${s.key.layer === SHARED_LAYER ? "" : ` of ${s.key.layer}`}`;

export class Coordinator {
  private adapters = new Map<string, ResourceAdapter>();
  private running = new Map<number, Promise<RunResult>>();

  constructor(private journal: Journal) {}

  register(adapter: ResourceAdapter): void {
    this.adapters.set(adapter.authority, adapter);
  }

  adapter(authority: string): ResourceAdapter {
    const found = this.adapters.get(authority);
    if (!found) throw new Error(`nothing writes ${authority}`);
    return found;
  }

  inspect(key: ResourceKey) {
    return this.adapter(key.authority).inspect(key);
  }

  keys(plan: ScopePlan): ResourceKey[] {
    return [...plan.steps.flatMap((s) => [s.key, ...(this.adapters.get(s.key.authority)?.depends?.(s) ?? [])]), ...plan.reads.map((r) => r.key)];
  }

  /** Makes a choice's steps, or finishes them. `finalise` records the outcome, in one transaction with letting go. */
  run(ref: ProposalRef, clot: string, plan: ScopePlan, finalise: () => void): Promise<RunResult> {
    const already = this.running.get(ref.id);
    if (already) return already;
    const run = this.make(ref, clot, plan, finalise).finally(() => this.running.delete(ref.id));
    this.running.set(ref.id, run);
    return run;
  }

  private async observe(s: Step, opId: string): Promise<Observed> {
    const adapter = this.adapter(s.key.authority);
    if (adapter.observe) return adapter.observe(s, opId);
    const now = await adapter.inspect(s.key);
    return now.revision === s.after.revision ? "after" : now.revision === s.before.revision ? "before" : "conflict";
  }

  private async make(ref: ProposalRef, clot: string, plan: ScopePlan, finalise: () => void): Promise<RunResult> {
    const opOf = (i: number) => opIdOf(ref, plan.scope, i);
    const states = this.journal.states(ref);
    const made = () => [...states.values()].filter((s) => s === "verified").length;
    const fail = (reason: string): RunResult => {
      this.journal.moving(ref.id, false);
      const done = plan.steps.filter((_, i) => states.get(i) === "verified").map(nameOf);
      if (done.length === 0) this.journal.release(ref.id);
      const left = plan.steps.filter((_, i) => states.get(i) !== "verified").map(nameOf);
      return { status: "failed", partial: done.length > 0, reason: done.length === 0 ? reason : `${reason}. Done already: ${done.join(", ")}. Still as before: ${left.join(", ")}. Confirming again finishes it` };
    };
    const stale = (): RunResult => {
      if (made() > 0) return { ...(fail("part of what it would change is different now") as Extract<RunResult, { status: "failed" }>), changed: true };
      this.journal.moving(ref.id, false);
      this.journal.release(ref.id);
      return { status: "stale" };
    };
    try {
      if (this.journal.claim(ref.id, this.keys(plan)) !== undefined) return fail("another approved change to the same thing is still being made");
      for (const s of plan.steps) {
        const refused = this.adapter(s.key.authority).refusal?.(clot, s);
        if (refused !== undefined) return fail(`a permission rule refuses it (${refused})`);
      }
      // What the plan rested on is looked at before its first write; after that each step is judged by what it finds.
      for (const read of states.size === 0 ? plan.reads : []) {
        if (plan.steps.some((s) => keyOf(s.key) === keyOf(read.key))) continue;
        if ((await this.inspect(read.key)).revision !== read.revision) return stale();
      }
      // Looked at before the first write, so that a change nothing can be made of leaves nothing half done.
      if (made() === 0) {
        for (const [i, s] of plan.steps.entries()) if ((await this.observe(s, opOf(i))) === "conflict") return stale();
      }
      // Two writes may be in two stores even with one writer: a backup between them would hold only one.
      if (plan.steps.length > 1) this.journal.moving(ref.id, true);
      for (const [i, s] of plan.steps.entries()) {
        if (states.get(i) === "verified") continue;
        const opId = opOf(i);
        let seen = await this.observe(s, opId);
        if (seen === "before") {
          this.journal.set(ref, i, opId, "intent");
          try {
            await this.adapter(s.key.authority).apply(s, opId, clot);
          } catch (error) {
            // A write refused because the target moved asks again; any other failure is one.
            if ((await this.observe(s, opId)) === "conflict") return stale();
            throw error;
          }
          seen = await this.observe(s, opId);
          if (seen === "before") return fail(`the ${nameOf(s)} did not take the change`);
        }
        if (seen === "waiting") {
          this.journal.set(ref, i, opId, "waiting");
          this.journal.moving(ref.id, false);
          return { status: "waiting", note: plan.activation ?? "It waits for the service to take it." };
        }
        if (seen === "conflict") return stale();
        if (typeof seen === "object") return fail(seen.failed);
        this.journal.set(ref, i, opId, "verified");
        states.set(i, "verified");
      }
      this.journal.finish(ref.id, finalise);
      return { status: "applied" };
    } catch (error) {
      console.error(`[${clot}] making a change failed:`, error instanceof Error ? error.message : error);
      return fail("it could not be written");
    }
  }
}
