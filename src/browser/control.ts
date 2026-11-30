import type { ControlView } from "@clots/ui-api-schemas";
import { PANE_CLOSE_RELEASE_MS, TAKEOVER_LAPSE_MS } from "./limits.js";
import type { BrowserManager, Clock } from "./manager.js";
import { realClock } from "./manager.js";
import type { BrowserStore } from "./store.js";
import { type Caller, ownerKey } from "./tabs.js";
import { GIVE_BACK_NOTE, USER_HAS_CONTROL } from "./tools.js";

export type ControlVia = "takeover" | "intervention" | "teach";

/** An intervention a Clot opened: the user presses Open browser on its card, then Done. */
export interface Intervention {
  caller: Caller;
  tabId: string;
  instruction: string;
  /** The ask's id, known once the user opens it. */
  askId?: number;
  /** Open browser was pressed: the ask's deadline no longer applies. */
  opened: boolean;
}

interface UserState {
  since: number;
  via: ControlVia;
  askId?: number;
  instruction?: string;
  /** Every caller that was told "the user has control", resumed once when control comes back. */
  refused: Map<string, Caller>;
}

interface Slot {
  user?: UserState;
  intervention?: Intervention;
  sockets: number;
  lapse?: unknown;
  socketTimer?: unknown;
}

export interface ControlDeps {
  manager: Pick<BrowserManager, "hold" | "release" | "notify" | "show" | "touch">;
  store: Pick<BrowserStore, "getControl" | "setControl" | "controlRows">;
  /** Tells a caller the user is done: a note in front of the main session's next turn and a queued turn, or a worker's message. Once per caller. */
  resume(clot: string, caller: Caller, text: string): Promise<void> | void;
  clock?: Clock;
  /** Runs when control returns to the Clot, whatever the reason (Teach stops its recording here). */
  /** `intervention` is true when the user had the browser for an open intervention and gave it up without Done: its ask is withdrawn. */
  onRelease?(clot: string, reason: string, intervention: boolean): void;
  log?(line: string): void;
}

const HOLD = "control";

/**
 * Who has the browser, per Clot: the Clot, or the user (taking over, answering an intervention, or teaching). While it is the user's,
 * every browser tool answers "the user has control of the browser" and remembers who asked. Give back, Done, 30 minutes without input,
 * the pane being closed, or no stream for 30 seconds all end it through `release`, which resumes each caller that was refused, once.
 */
export class BrowserControl {
  private slots = new Map<string, Slot>();
  private clock: Clock;

  constructor(private d: ControlDeps) {
    this.clock = d.clock ?? realClock;
  }

  private slot(clot: string): Slot {
    let s = this.slots.get(clot);
    if (!s) this.slots.set(clot, (s = { sockets: 0 }));
    return s;
  }

  view(clot: string): ControlView {
    const u = this.slots.get(clot)?.user;
    if (!u) return { mode: "clot" };
    return { mode: "user", via: u.via, ...(u.instruction ? { instruction: u.instruction } : {}), ...(u.askId !== undefined ? { askId: String(u.askId) } : {}) };
  }

  isUser(clot: string): boolean {
    return this.slots.get(clot)?.user !== undefined;
  }

  /** The tools' check: the fixed answer when the user has control, with the caller remembered. */
  refuse(clot: string, caller: Caller): string | undefined {
    const u = this.slots.get(clot)?.user;
    if (!u) return undefined;
    u.refused.set(ownerKey(caller), caller);
    this.save(clot);
    return USER_HAS_CONTROL;
  }

  intervention(clot: string): Intervention | undefined {
    return this.slots.get(clot)?.intervention;
  }

  // ---- takeover ------------------------------------------------------------------------------------------------------

  /** Turns the stream's input on. Not while an intervention is open: the user already has control, or is about to. */
  takeover(clot: string): { ok: true } | { ok: false; reason: string } {
    const s = this.slot(clot);
    if (s.intervention) return { ok: false, reason: "an intervention is open: use Open browser on its card" };
    if (!s.user) this.begin(clot, { since: this.clock.now(), via: "takeover", refused: new Map() });
    return { ok: true };
  }

  /** Teach's recording keeps control the user's from its start until it stops. */
  beginTeach(clot: string): void {
    const s = this.slot(clot);
    if (s.user) s.user.via = "teach";
    else this.begin(clot, { since: this.clock.now(), via: "teach", refused: new Map() });
    this.save(clot);
    this.d.manager.notify(clot);
  }

  giveBack(clot: string): boolean {
    const s = this.slots.get(clot);
    if (!s?.user || s.user.via === "intervention") return false;
    this.release(clot, "give back");
    return true;
  }

  // ---- intervention --------------------------------------------------------------------------------------------------

  /** A Clot asked for the user's hands. One at a time: false when one is open already. */
  openIntervention(clot: string, i: Omit<Intervention, "opened" | "askId">): boolean {
    const s = this.slot(clot);
    if (s.intervention) return false;
    s.intervention = { ...i, opened: false };
    this.save(clot);
    return true;
  }

  /** The user pressed Open browser: control is theirs at once, and the ask's deadline no longer applies. */
  async openBrowser(clot: string, askId: number): Promise<{ ok: true; tabId: string } | { ok: false; reason: string }> {
    const s = this.slot(clot);
    const i = s.intervention;
    if (!i) return { ok: false, reason: "that request is no longer open" };
    i.askId = askId;
    i.opened = true;
    if (s.user) {
      s.user.via = "intervention";
      s.user.instruction = i.instruction;
      s.user.askId = askId;
    } else {
      this.begin(clot, { since: this.clock.now(), via: "intervention", askId, instruction: i.instruction, refused: new Map() });
    }
    this.save(clot);
    await this.d.manager.show(clot, i.tabId).catch(() => undefined);
    this.d.manager.notify(clot);
    return { ok: true, tabId: i.tabId };
  }

  /** The intervention's ask closed (answered, blocked, withdrawn): control returns, and every caller but its own is resumed. */
  interventionClosed(clot: string, reason: string): void {
    const s = this.slots.get(clot);
    if (!s?.intervention) return;
    const owner = ownerKey(s.intervention.caller);
    s.intervention = undefined;
    this.save(clot);
    if (s.user?.via === "intervention") this.release(clot, reason, owner);
    else this.d.manager.notify(clot);
  }

  // ---- release -------------------------------------------------------------------------------------------------------

  /** Control goes back to the Clot, and each caller that was refused is resumed once with the note. */
  release(clot: string, reason: string, except?: string): void {
    const s = this.slots.get(clot);
    const u = s?.user;
    if (!s || !u) return;
    const handedOver = s.intervention?.opened === true;
    // The withdrawal tells the intervention's caller how it ended: the generic note would reach it first.
    if (handedOver) except = ownerKey(s.intervention!.caller);
    s.user = undefined;
    this.cancelTimers(s);
    this.d.manager.release(clot, HOLD);
    this.save(clot);
    this.d.manager.notify(clot);
    this.d.log?.(`[browser] ${clot}: control back to the Clot (${reason})`);
    this.d.onRelease?.(clot, reason, handedOver);
    for (const [key, caller] of u.refused) {
      if (key === except) continue;
      void Promise.resolve(this.d.resume(clot, caller, GIVE_BACK_NOTE)).catch(() => undefined);
    }
  }

  private begin(clot: string, u: UserState): void {
    const s = this.slot(clot);
    s.user = u;
    this.d.manager.hold(clot, HOLD);
    this.armLapse(clot);
    if (s.sockets === 0) this.armSocketTimer(clot, PANE_CLOSE_RELEASE_MS);
    this.save(clot);
    this.d.manager.notify(clot);
  }

  private cancelTimers(s: Slot): void {
    if (s.lapse !== undefined) this.clock.clearTimeout(s.lapse);
    if (s.socketTimer !== undefined) this.clock.clearTimeout(s.socketTimer);
    s.lapse = s.socketTimer = undefined;
  }

  // ---- input, sockets, the pane --------------------------------------------------------------------------------------

  private armLapse(clot: string): void {
    const s = this.slot(clot);
    if (s.lapse !== undefined) this.clock.clearTimeout(s.lapse);
    s.lapse = this.clock.setTimeout(() => this.release(clot, "30 minutes without input"), TAKEOVER_LAPSE_MS);
  }

  private armSocketTimer(clot: string, ms: number): void {
    const s = this.slot(clot);
    if (s.socketTimer !== undefined) this.clock.clearTimeout(s.socketTimer);
    s.socketTimer = this.clock.setTimeout(() => {
      s.socketTimer = undefined;
      if (s.sockets === 0) this.release(clot, "the live view was closed");
    }, ms);
  }

  /** Real input from the user (keys or pointer on the stream, reported by the client at most every 10 s): never stream traffic. */
  input(clot: string): void {
    if (this.slots.get(clot)?.user) this.armLapse(clot);
  }

  /** The relay's live sockets for a Clot: the browser stays up while any is open; control lapses 30 s after the last one closes. */
  socketOpened(clot: string): void {
    const s = this.slot(clot);
    s.sockets += 1;
    if (s.socketTimer !== undefined) this.clock.clearTimeout(s.socketTimer);
    s.socketTimer = undefined;
    this.d.manager.hold(clot, "stream");
  }

  socketClosed(clot: string): void {
    const s = this.slot(clot);
    s.sockets = Math.max(0, s.sockets - 1);
    if (s.sockets > 0) return;
    this.d.manager.release(clot, "stream");
    if (s.user) this.armSocketTimer(clot, PANE_CLOSE_RELEASE_MS);
  }

  /** The user closed the pane (an explicit request): control returns at once. */
  paneClosed(clot: string): void {
    this.release(clot, "the live view was closed");
  }

  // ---- surviving a restart -------------------------------------------------------------------------------------------

  private save(clot: string): void {
    const s = this.slots.get(clot);
    if (!s?.user && !s?.intervention) {
      this.d.store.setControl(clot, undefined);
      return;
    }
    this.d.store.setControl(
      clot,
      JSON.stringify({
        user: s.user && { ...s.user, refused: [...s.user.refused.values()] },
        intervention: s.intervention,
      }),
    );
  }

  /** At boot: control and an open intervention are read back, with fresh timers (the lapse restarts, and 30 s without a stream releases). */
  restore(): void {
    for (const row of this.d.store.controlRows()) {
      try {
        const saved = JSON.parse(row.state) as { user?: Omit<UserState, "refused"> & { refused: Caller[] }; intervention?: Intervention };
        const s = this.slot(row.clot);
        s.intervention = saved.intervention;
        if (saved.user) {
          const refused = new Map(saved.user.refused.map((c) => [ownerKey(c), c] as const));
          this.begin(row.clot, { ...saved.user, refused });
        }
      } catch {
        this.d.store.setControl(row.clot, undefined);
      }
    }
  }

  /** For tests and the idle check. */
  sockets(clot: string): number {
    return this.slots.get(clot)?.sockets ?? 0;
  }
}

