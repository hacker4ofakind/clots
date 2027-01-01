import { randomUUID } from "node:crypto";
import type { EngineName } from "../config.js";
import type { InboxRow, Store } from "../store.js";
import type { SeedReason } from "../types.js";
import type { AuditOutcome, Handoff } from "./store.js";

/**
 * Drives a persisted handoff through its phases: ready → auditing → waiting → recap → complete. Every step is recorded
 * before the next starts, so a restart goes on where it was. The Clot's drain runs it, which keeps the session its own.
 */

export const HANDOFF_TEXT: Record<Exclude<SeedReason, "lost" | "engine">, { notice: string; failed: string; intro: string }> = {
  context: {
    notice: "This session is full. Writing a recap for the next one...",
    failed: "The recap could not be written. This session stays open; I'll try again after the next message.",
    intro: "New session. This is the recap of the previous one. Correct anything that is wrong before I continue.",
  },
  user: {
    notice: "Closing this session at your request. Writing a recap...",
    failed: "The recap could not be written, so this session stays open. Send `/close` to try again, or `/close nosummary` to start without one.",
    intro: "New session, started at your request. This is the recap of the previous one. Correct anything that is wrong before I continue.",
  },
  move: {
    notice: "Moving to a repository. Writing a recap for the new session...",
    failed: "The recap could not be written, so nothing was moved.",
    intro: "New session, started because I was moved onto a repository. This is the recap of the previous one. Correct anything that is wrong before I continue.",
  },
  usage: {
    notice: "Your 5-hour usage is at 90%, so I'm starting a fresh session, which will be cheaper to carry on from. Writing a recap...",
    failed: "Your 5-hour usage is at 90%, but the recap for a fresh session could not be written, so this session stays open. Send `/close` to try again.",
    intro: "New session, started because your 5-hour usage was at 90%. This is the recap of the previous one. Correct anything that is wrong before I continue.",
  },
};

/** What a chat is told of its Clot's move to an engine. `stays`: that engine could not be started. */
export const ENGINE_TEXT: Record<EngineName, { notice: string; intro: string; stays: string; waits: (time: string) => string }> = {
  opencode: {
    notice: "Moving to the new engine. Writing a recap…",
    intro: "New session on the new engine. This is the recap of the previous one.",
    stays: "The new engine could not be started, so this session goes on with the old one. Nothing was lost.",
    waits: (time) => `The move to the new engine waits until the usage limit resets at ${time}.`,
  },
  "claude-code": {
    notice: "Moving back to the old engine. Writing a recap…",
    intro: "New session on the old engine. This is the recap of the previous one.",
    stays: "The old engine could not be started, so this session goes on with the new one. Nothing was lost.",
    waits: (time) => `The move back to the old engine waits until the usage limit resets at ${time}.`,
  },
};
export const NOT_SUMMED_UP = "This Clot's session could not be summed up, so it starts again from its last messages.";

/** How long a recap waits, once every card is answered, for the approved writes to reach memory. Never past the deadline. */
export const SETTLE_MS = 10_000;

/** The note the chat gets before an audit. */
export const auditNotice = (cause: Handoff["cause"]): string => `Before we ${cause === "user" ? "close" : "roll over"}, I'm going to see what we can improve in your setup. I'll ask you before changing anything.`;

export type RecapResult = { kind: "written"; recap: string; notesUpTo: number } | { kind: "failed" } | { kind: "limited"; resetsAt: number };

/** An audit turn that may be dispatched: undefined from `plan` when its budget cannot be kept. */
export interface AuditTurn {
  run(): Promise<{ outcome: AuditOutcome; resetsAt?: number }>;
}

/** What auditing adds to a handoff. Absent (no audit support): handoffs go straight to their recap. */
export interface HandoffAudit {
  plan(h: Handoff, attempt: string): Promise<AuditTurn | undefined>;
  /** Frees what an attempt claimed and did not finish. */
  release(sessionId: string): void;
  /** Runs one message about a proposal of the window, on the session. It does not come up again. */
  discuss(h: Handoff, row: InboxRow): Promise<void>;
  /** Resolves once none of the session's approved changes is being written; undefined when none is now. */
  writing(h: Handoff): Promise<unknown> | undefined;
  /** The attempt is over, however it ended. */
  ended(): void;
  /** What became of the session's proposals, for its recap. */
  outcomes(h: Handoff): Promise<string | undefined>;
}

export interface HandoffHost {
  readonly clot: string;
  readonly store: Store;
  now(): number;
  /** Whether the usage limit keeps any turn from running. */
  paused(): boolean;
  /** Whether a rewind is waiting for the drain. */
  held(): boolean;
  post(text: string, o?: { recap?: boolean; id?: string; kind?: "clot" | "note" }): Promise<void>;
  /** Writes the recap with a turn of the session, after posting `notice`. */
  recap(h: Handoff, notice: string, extra: string | undefined): Promise<RecapResult>;
  limited(resetsAt: number): Promise<void>;
  /** The successor is committed. */
  replaced(): Promise<void>;
  /** The next pending message about one of the window's proposals. */
  discussion(h: Handoff): InboxRow | undefined;
  /** The window is over: what waits for it now waits for the successor. */
  closeWindow(): void;
  /** Waits until `ms` have passed or something changed. */
  sleep(ms: number): Promise<void>;
  wake(): void;
  audit?: HandoffAudit;
}

/** "done": the drain goes on. "stopped": it must not start anything now, and the handoff is taken up again later. */
export type DriveResult = "done" | "stopped";

export class HandoffDriver {
  constructor(private host: HandoffHost) {}

  /** What a restart finds half done: an audit that was running is spent, and what it had claimed is free. */
  recover(): void {
    const { store, clot, audit } = this.host;
    const h = store.audit.current(clot);
    if (h?.phase !== "auditing") return;
    audit?.release(h.sessionId);
    store.audit.openWindow(h.sessionId, this.host.now(), "interrupted");
  }

  async drive(): Promise<DriveResult> {
    const { store, clot } = this.host;
    let h = store.audit.current(clot);
    while (h && !h.parked) {
      if (this.host.held() || this.host.paused()) return "stopped";
      if (h.phase === "ready") await this.ready(h);
      else if (h.phase === "auditing") this.recover();
      else if (h.phase === "waiting") {
        if (!(await this.wait(h))) return "stopped";
      } else await this.recap(h);
      h = store.audit.current(clot);
    }
    return "done";
  }

  private async ready(h: Handoff): Promise<void> {
    const { store, audit } = this.host;
    // A usage rollover is the existing handoff only: what waits on a card stays there.
    if (h.cause === "usage" || audit === undefined) {
      store.audit.advance(h.sessionId, "ready", { phase: "recap", audit: "skipped" });
      return;
    }
    const attempt = randomUUID();
    // Owned before anything is dispatched: an attempt that was started is never started again.
    if (!store.audit.advance(h.sessionId, "ready", { phase: "auditing", attempt })) return;
    let ended: { outcome: AuditOutcome; resetsAt?: number };
    try {
      const turn = await audit.plan(store.audit.get(h.sessionId)!, attempt);
      if (turn === undefined) ended = { outcome: "budget" };
      else {
        // The Clot speaks here, so it is drawn as its own message and not as a notice.
        await this.host.post(auditNotice(h.cause), { kind: "clot" });
        ended = await turn.run();
      }
    } catch (error) {
      console.error(`[${h.clot}] the audit failed:`, error instanceof Error ? error.message : error);
      ended = { outcome: "failed" };
    }
    audit.release(h.sessionId);
    store.audit.openWindow(h.sessionId, this.host.now(), ended.outcome);
    audit.ended();
    if (ended.resetsAt !== undefined) await this.host.limited(ended.resetsAt);
  }

  /** The decision window. False when the drain has to let go before it is over. */
  private async wait(h: Handoff): Promise<boolean> {
    const { store } = this.host;
    const open = () => h.batch.some((id) => store.improvements.undecided(id));
    // Listened for before looking, so that no decision falls between the two.
    const unsubscribe = store.improvements.onChange(() => this.host.wake());
    try {
      while (h.deadline !== null && this.host.now() < h.deadline && open()) {
        if (this.host.held() || this.host.paused()) return false;
        const row = this.host.discussion(h);
        if (row && this.host.audit) await this.host.audit.discuss(h, row);
        else await this.host.sleep(h.deadline - this.host.now());
      }
      await this.settle(h);
    } finally {
      unsubscribe();
    }
    store.audit.advance(h.sessionId, "waiting", { phase: "recap", attempt: null });
    this.host.closeWindow();
    return true;
  }

  /**
   * A yes counts as answered at once, while its write is still on its way. A memory write takes a moment, and a recap made
   * before it lands would carry over what the successor is about to find in memory anyway. A slow one is not waited out.
   */
  private async settle(h: Handoff): Promise<void> {
    const writing = h.summary ? this.host.audit?.writing(h) : undefined;
    if (!writing) return;
    let written = false;
    void writing.then(() => {
      written = true;
      this.host.wake();
    });
    const until = Math.min(h.deadline ?? Number.MAX_SAFE_INTEGER, this.host.now() + SETTLE_MS);
    while (!written && this.host.now() < until && !this.host.held()) await this.host.sleep(until - this.host.now());
  }

  private async recap(h: Handoff): Promise<void> {
    const { store, audit } = this.host;
    const words = HANDOFF_TEXT[h.cause];
    if (!h.summary) {
      await this.host.post(words.notice.replace(/ Writing a recap.*$/, ""));
      return this.commit(h, null);
    }
    // Written already, and the successor not yet committed: nothing is asked of the session again.
    if (h.recap !== null) return this.commit(h, h.recap);
    const extra = h.cause === "usage" ? undefined : await audit?.outcomes(h);
    const result = await this.host.recap(h, words.notice, extra);
    if (result.kind === "limited") return this.host.limited(result.resetsAt);
    if (result.kind === "failed") {
      store.audit.park(h.sessionId);
      await this.host.post(words.failed);
      return;
    }
    store.audit.advance(h.sessionId, "recap", { recap: result.recap, notesUpTo: result.notesUpTo });
    return this.commit(store.audit.get(h.sessionId)!, result.recap);
  }

  private async commit(h: Handoff, recap: string | null): Promise<void> {
    if (!this.host.store.audit.finish(h.sessionId, { seed: recap })) return;
    await this.host.replaced();
    await this.introduce({ ...h, recap });
  }

  /** Posts the successor's first note under an ID of its own, so a restart between the commit and the post posts it once. */
  async introduce(h: Handoff): Promise<void> {
    const recap = h.recap;
    const intro = recap === null ? "New session, started from scratch at your request. Nothing was carried over." : `${HANDOFF_TEXT[h.cause].intro}\n\n${recap}`;
    await this.host.post(intro, { recap: recap !== null, id: `handoff-intro:${h.sessionId}` }).catch((error) => console.error(`[${h.clot}] handoff: posting the new session's first note failed:`, error));
  }
}
