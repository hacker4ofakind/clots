import type { Conversation } from "./conversation/conversation.js";
import type { AskRow, InboxInsert, Store } from "./store.js";
import type { AskResult, ProjectCard } from "@clots/ui-api-schemas";
import type { UiEventType } from "./ui-api/events.js";

export type { AskRow } from "./store.js";
export type { AskResult } from "@clots/ui-api-schemas";

export type AskKindName = "rule" | "email" | "merge" | "choice" | "memory" | "composio" | "config" | "restart" | "browser" | "intervention" | "skill" | "plugin-update" | "mcp" | "tool" | "permission" | "improvement" | "publication";

/** The inbox row an ask's close hands to its Clot, stored in the same transaction as the close. */
export interface HandOver {
  id: string;
  text: string;
  kind: "message" | "choice";
  outsider: boolean;
}

/**
 * What the user answers an ask with. A choice's answer is the options taken in each question, by index. A memory proposal's names
 * the revision it answers, and for a yes whom it reaches.
 */
export type AskAnswer =
  | { action: "allow" }
  | { action: "block" }
  | { action: "edit"; body: string }
  | { action: "pick"; picks: number[][] }
  | { action: "apply"; scope: "clot" | "all" | "project"; revision: number }
  | { action: "deny"; revision: number };

export type AskTimer = "calm" | "calling" | "urgent";

/** What a card shows of an ask. The web app lays it out; the daemon only says what is in it. */
export interface AskView {
  /** "Send an email from Home?" */
  heading: string;
  /** The same on a phone: "Allow sending an email?" */
  shortHeading: string;
  /** Labelled details, shown as a two-column list. */
  rows: { label: string; value: string; href?: string }[];
  /** A longer text under the details (an email's body, a rule's text, a JSON value). */
  body?: string;
  /** The body is words to read, not code, so it is not set in the mono face. */
  bodyProse?: boolean;
  /** What the body replaces, shown before it: a configuration key's value now, a memory's text in force. */
  previous?: string;
  /** The body can be changed before answering. */
  bodyEditable?: boolean;
  /** The buttons' words, when they are not Approve and Decline. */
  labels?: { allow: string; block: string };
  /** A choice's questions, each with its options and the Clot's picks (by index), and how the picks are labelled ("Nadia's pick"). */
  questions?: { question: string; multiSelect: boolean; options: { punchline: string; description?: string }[]; picks: number[] }[];
  pickLabel?: string;
  /** The card has an Open browser button (an intervention): it opens the live view with control already the user's. */
  openBrowser?: boolean;
  /** A line above the card's details, such as "From an outsider's report.". */
  warning?: string;
  /** A picture above the details: a stored file's id, and what it shows in words. */
  image?: { file: string; alt: string };
  /** A memory proposal: why, whom it is recommended for, and what each choice does before it is made. */
  proposal?: {
    revision: number;
    reason: string;
    recommended: "clot" | "all" | "project";
    recommendedWhy: string;
    /** Part of the change is already written (a move made halfway): declining leaves that as it is. */
    partly?: boolean;
    /** Which proposal the card is of, and the memory's name, for a message about it. */
    id: number;
    title: string;
    /** What declining leaves, where that is not what the card says otherwise. */
    deny?: string;
    /** A change to a repository: where it goes, how and when, and every file as it is on both sides. */
    project?: ProjectCard;
    choices: {
      scope: "clot" | "all" | "project";
      label: string;
      consequence: string;
      file: string;
      listed: string;
      body: string;
      previous?: string;
      /** A change across formats: what each thing it writes holds before and after. */
      changes?: { title: string; where?: string; before?: string; after?: string; code?: boolean }[];
      coverage?: { covered: string[]; uncovered: string[] };
      activation?: string;
    }[];
  };
}

/** What a kind can do with its ask. Every close goes through `close`, which closes it exactly once. */
export interface AskIo<P> {
  /**
   * Closes the ask, saying how it `result`ed (the card's icon follows it, never the words), with the note for its Clot (and the inbox row, in the same transaction), shows the
   * outcome `line` in the chat and on the card, tells the UI, and kicks the Clot when a row was handed
   * over. `outcome` is what the card says when it differs from the line (or there is no line). Returns false
   * when the ask was closed already: then nothing was done.
   */
  close(result: AskResult, note: string | null, line: string | null, then?: { inbox: HandOver }, outcome?: string): Promise<boolean>;
  /** Says something in the Clot's chat, as a note. */
  say(text: string): Promise<void>;
  /** Moves the ask from open to busy, with a new payload if given. False when it was not open. */
  setBusy(payload?: P): boolean;
  /** Moves it back from busy to open, with a new payload if given. */
  reopen(payload?: P): void;
}

export interface AskKind<P> {
  kind: AskKindName;
  /** What the card shows. */
  view(clot: string, payload: P, ask: { deadline: number | null }): AskView;
  /** What the tool tells the Clot: put to the user, already with the user, too many open, or not asked (with the reason when one is known). */
  texts: { filed: string; already: string; full(open: number): string; notAsked(reason?: string): string };
  /** Which answers this kind takes. */
  answers: AskAnswer["action"][];
  /** Why an answer of a kind it takes cannot be used (a choice's picks that do not fit its questions); undefined when it can. */
  check?(ask: AskRow<P>, answer: AskAnswer): string | undefined;
  /** Called when the user answers with a button. */
  onAnswer(ask: AskRow<P>, answer: AskAnswer, io: AskIo<P>): Promise<void>;
  /**
   * Called for a message the user types in the Clot's chat while this ask is open: the kind's "any other
   * reply", handed to the Clot as feedback. A kind without it leaves the message to the Clot.
   */
  onFeedback?(ask: AskRow<P>, text: string, io: AskIo<P>): Promise<void>;
  /** Which asks of the kind take a typed reply; all of them when this is absent. */
  feedbackFor?(payload: P): boolean;
  /** Asks of this kind wait for the user however long that takes: no deadline, no timer, and no sweep decides them. */
  persistent?: boolean;
  /** When its deadline passes. */
  onDeadline(ask: AskRow<P>, io: AskIo<P>): Promise<void>;
  /** At startup, for an ask left in "busy" by a stop: close it with what is known. */
  interrupted?(ask: AskRow<P>, io: AskIo<P>): Promise<void>;
  /** Hourly, at startup and before an answer is carried out: a reason withdraws it. */
  stale?(ask: AskRow<P>, now: number): string | undefined;
  /** Store writes that go with a withdrawal, in its transaction: a stop cannot fall between them. */
  withdrawn?(ask: AskRow<P>, reason: string): void;
  /**
   * Someone other than the main session's next turn waits on the ask (a worker, or a tool call held open): no note is left for the
   * session when it closes, and `closed` tells the one waiting.
   */
  forWorker?: boolean | ((payload: P) => boolean);
  /**
   * Once, after the ask closed, however it did (answered, a typed reply, a deadline, a withdrawal, a restart). `told` is the note the
   * closing gave, or the outcome line: what the one waiting on it is told.
   */
  closed?(ask: AskRow<P>, how: { result: AskResult; outcome: string; told: string | null }): Promise<void> | void;
}

/** An ask as the API and the stream show it. */
export interface AskSnapshot {
  id: number;
  clot: string;
  kind: AskKindName;
  summary: string;
  view: AskView;
  /** Unix milliseconds; null for an ask that waits for the user however long that takes. */
  deadline: number | null;
  timer: AskTimer;
  /** "busy" while the answer is being carried out. */
  state: "open" | "busy";
  openedAt: number;
  outsider: boolean;
}

export interface AsksDeps {
  store: Store;
  conv: Conversation;
  now: () => number;
  /** Starts the Clot's drain, so a row handed over runs. Does nothing for a Clot not loaded yet: it drains when it starts. */
  kick: (clot: string) => void;
  /** A one-off timer; returns its cancel. */
  after: (ms: number, fn: () => void) => () => void;
  kinds: AskKind<any>[];
  /** Sends an event to the UI. */
  emit: (type: UiEventType, data: unknown) => void;
  /** How long an ask waits for its answer, in milliseconds. Read each time: the setting changes while the daemon runs. */
  timeoutMs: () => number;
}

/** How many asks opened from outsiders' turns a Clot may have open of one kind: outsiders cannot fill the user's slots. */
export const OUTSIDER_MAX = 2;

/** The timer's calm, calling and urgent thresholds, in milliseconds before the deadline. */
export const CALLING_MS = 5 * 60_000;
export const URGENT_MS = 60_000;

export const timerState = (deadline: number, now: number): AskTimer => (deadline - now <= URGENT_MS ? "urgent" : deadline - now <= CALLING_MS ? "calling" : "calm");

const INTERRUPTED = "This was being carried out when the daemon stopped; whether it finished is not known. Check before asking again.";

/** What answering an ask told the caller. */
export type AnswerResult =
  /** The answer was carried out, or is being: `outcome` is how it ended (null when it is still going). */
  | { status: "answered"; outcome: string | null; result: AskResult | null }
  /** It had closed before: how it ended. */
  | { status: "closed"; outcome: string; result: AskResult | null }
  /** It is being carried out for an answer already given. */
  | { status: "busy"; outcome: "in progress" }
  /** No such ask. */
  | { status: "missing" }
  /** The answer is not one this kind takes. */
  | { status: "invalid"; reason: string };

/**
 * The name of the inbox row that hands an ask's outcome to its Clot. Ask numbers can start again (a database rebuilt by an update), and
 * an old row under the same name would make a close do nothing and leave the ask busy for good: so it also names when the ask was opened.
 */
export const handOverRowId = (id: string, ask: { openedAt: number }): string => `${id}@${ask.openedAt}`;

/**
 * Every question put to the user: a rule change, an email to send, a merge, a choice, a global memory. Each is a
 * card in the Clot's chat and a row in Waiting for you, answered with buttons. This owns opening them, answering
 * and closing each exactly once, withdrawal, the startup and hourly sweeps, deadlines (which block an ask,
 * except a choice, which goes with the Clot's pick) and telling the UI what changed. The kinds own what an answer does.
 */
export class Asks {
  /** Asks are opened one at a time, so a limit and the check for a repeat cannot be raced. */
  private opening: Promise<unknown> = Promise.resolve();
  private kinds: Map<string, AskKind<any>>;
  private listeners: (() => void)[] = [];
  private timers = new Map<number, (() => void)[]>();
  /** The idempotency key of the answer being carried out, by ask. */
  private keys = new Map<number, string>();

  constructor(private d: AsksDeps) {
    this.kinds = new Map(d.kinds.map((kind) => [kind.kind, kind]));
  }

  /** Called after every open, close and withdrawal. */
  onChange(fn: () => void): void {
    this.listeners.push(fn);
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }

  /** What the card of an ask shows, and where it stands. */
  snapshot(ask: AskRow): AskSnapshot | undefined {
    const kind = this.kinds.get(ask.kind);
    if (!kind) return undefined;
    const deadline = ask.persistent ? null : (ask.deadline ?? this.d.now() + this.d.timeoutMs());
    return { id: ask.id, clot: ask.clot, kind: ask.kind as AskKindName, summary: ask.summary, view: kind.view(ask.clot, ask.payload, { deadline }), deadline, timer: deadline === null ? "calm" : timerState(deadline, this.d.now()), state: ask.state, openedAt: ask.openedAt, outsider: ask.outsider };
  }

  /** Every ask waiting for the user, oldest first. */
  list(): AskSnapshot[] {
    return this.d.store.openAsks().flatMap((ask) => this.snapshot(ask) ?? []);
  }

  /** Puts something to the user. Returns what the tool tells the Clot. */
  open<P>(kind: AskKind<P>, clot: string, payload: P, o: { summary: string; dedupe: string; max: number; deadline?: number; outsider?: boolean }): Promise<string> {
    const result = this.opening.then(() => this.openOne(kind, clot, payload, o));
    this.opening = result.catch(() => undefined);
    return result;
  }

  private async openOne<P>(kind: AskKind<P>, clot: string, payload: P, o: { summary: string; dedupe: string; max: number; deadline?: number; outsider?: boolean }): Promise<string> {
    const { store } = this.d;
    if (!store.getClot(clot)) return kind.texts.notAsked();
    const open = store.openAsks(clot).filter((ask) => ask.kind === kind.kind);
    if (open.some((ask) => ask.dedupe === o.dedupe)) return kind.texts.already;
    if (open.length >= o.max) return kind.texts.full(open.length);
    const fromOutsiders = open.filter((ask) => ask.outsider).length;
    if (o.outsider && fromOutsiders >= OUTSIDER_MAX) return kind.texts.full(fromOutsiders);

    const deadline = kind.persistent ? null : (o.deadline ?? this.d.now() + this.d.timeoutMs());
    const id = store.createAsk({ kind: kind.kind, clot, payload, summary: oneLine(o.summary), openedAt: this.d.now(), deadline, dedupe: o.dedupe, outsider: o.outsider === true, persistent: kind.persistent === true });
    try {
      await this.d.conv.postAsk(clot, id);
    } catch {
      store.closeAsk(id, clot, null);
      return kind.texts.notAsked();
    }
    this.schedule(store.askById(id)!);
    const snapshot = this.snapshot(store.askById(id)!);
    if (snapshot) this.d.emit("ask.opened", snapshot);
    this.changed();
    return kind.texts.filed;
  }

  /** Posts the card of an open ask that has none: a stop fell between the two. */
  async repost(id: number): Promise<void> {
    const ask = this.d.store.askById(id);
    if (!ask || this.d.store.conversation.askMessage(id)) return;
    await this.d.conv.postAsk(ask.clot, id);
    const snapshot = this.snapshot(ask);
    if (snapshot) this.d.emit("ask.opened", snapshot);
    this.changed();
  }

  /**
   * Handles a message the user typed in a Clot's chat: when one of its open asks takes feedback, the
   * message goes to it (the newest such ask) and the ask closes. Returns false when the message is the
   * Clot's to read.
   */
  async onUserMessage(clot: string, text: string): Promise<boolean> {
    const { store } = this.d;
    for (const ask of store.openAsks(clot).reverse()) {
      if (ask.state !== "open") continue;
      const kind = this.kinds.get(ask.kind);
      if (!kind?.onFeedback || kind.feedbackFor?.(ask.payload) === false) continue;
      const reason = kind.stale?.(ask, this.d.now());
      if (reason !== undefined) {
        await this.withdraw(ask.id, reason);
        continue;
      }
      await kind.onFeedback(ask, text, this.io(ask));
      return true;
    }
    return false;
  }

  /** Answers an ask with a button. `key` makes a retry of the same answer harmless. */
  async answer(id: number, answer: AskAnswer, key?: string): Promise<AnswerResult> {
    const { store } = this.d;
    const ask = store.askById(id);
    if (!ask) {
      const past = store.conversation.askOutcome(id);
      if (!past) return { status: "missing" };
      if (key !== undefined && past.answerKey === key) return { status: "answered", outcome: past.outcome, result: past.result };
      return { status: "closed", outcome: past.outcome, result: past.result };
    }
    if (ask.state !== "open") return { status: "busy", outcome: "in progress" };
    const kind = this.kinds.get(ask.kind);
    if (!kind) return { status: "missing" };
    if (!kind.answers.includes(answer.action)) return { status: "invalid", reason: "That answer is not available for this question." };
    const wrong = kind.check?.(ask, answer);
    if (wrong !== undefined) return { status: "invalid", reason: wrong };
    const reason = kind.stale?.(ask, this.d.now());
    if (reason !== undefined) {
      await this.withdraw(ask.id, reason);
      const past = store.conversation.askOutcome(id);
      return { status: "closed", outcome: past?.outcome ?? `Withdrawn: ${reason}`, result: past?.result ?? "withdrawn" };
    }
    if (key !== undefined) this.keys.set(id, key);
    try {
      await kind.onAnswer(ask, answer, this.io(ask));
    } finally {
      this.keys.delete(id);
    }
    const done = store.conversation.askOutcome(id);
    return { status: "answered", outcome: done?.outcome ?? null, result: done?.result ?? null };
  }

  /** Withdraws an open ask: what it would act on changed, or it can no longer be answered. A busy one is never withdrawn. */
  async withdraw(id: number, reason: string): Promise<boolean> {
    const ask = this.d.store.askById(id);
    if (!ask || ask.state !== "open") return false;
    const kind = this.kinds.get(ask.kind);
    return this.finish(ask, "withdrawn", `Withdrawn: ${ask.summary} (${reason}). Ask again if it still makes sense.`, `Withdrawn: ${ask.summary} (${reason})`, { onlyOpen: true, also: () => kind?.withdrawn?.(ask, reason) });
  }

  /** Withdraws every ask still open of a kind that is gone for good, one being carried out included, with words of its own. */
  async retire(kind: string, say: (ask: AskRow) => { note: string; line: string }): Promise<void> {
    for (const ask of this.d.store.openAsks()) {
      if (ask.kind !== kind) continue;
      const { note, line } = say(ask);
      await this.finish(ask, "withdrawn", note, line, {});
    }
  }

  /** Withdraws every open ask of a kind whose payload matches. */
  async withdrawWhere<P>(kind: AskKindName, match: (payload: P) => boolean, reason: string): Promise<void> {
    for (const ask of this.d.store.openAsks()) {
      if (ask.kind === kind && ask.state === "open" && match(ask.payload as P)) await this.withdraw(ask.id, reason);
    }
  }

  /**
   * Closes what can no longer be answered. Hourly, and at startup with `starting`, which first closes what
   * a stop caught half-way: asks being carried out go to their kind's `interrupted`. Then, for open asks
   * only: an unknown kind, a reason from `stale`, and a deadline that has passed.
   */
  async sweep(starting: boolean): Promise<void> {
    const { store } = this.d;
    if (starting) {
      for (const ask of store.openAsks()) {
        if (ask.state !== "busy") continue;
        const kind = this.kinds.get(ask.kind);
        if (kind?.interrupted) await kind.interrupted(ask, this.io(ask));
        else await this.finish(ask, "failed", `${ask.summary}: ${INTERRUPTED}`, `Clots stopped while carrying this out, so whether it finished is not known: ${ask.summary}`, {});
      }
    }
    for (const ask of store.openAsks()) {
      if (ask.state !== "open") continue;
      const kind = this.kinds.get(ask.kind);
      if (!kind) {
        await this.withdraw(ask.id, "this kind of question is switched off");
        continue;
      }
      const reason = kind.stale?.(ask, this.d.now());
      if (reason !== undefined) {
        await this.withdraw(ask.id, reason);
        continue;
      }
      // In case a timer was lost.
      if (ask.deadline !== null && ask.deadline <= this.d.now()) await this.fire(ask.id);
    }
  }

  /**
   * Gives a deadline to asks an earlier version opened without one, then schedules every open ask's deadline
   * and its timer-state changes. Called once at startup; one already past fires at once.
   */
  startTimers(): void {
    const { store } = this.d;
    for (const ask of store.openAsks()) {
      if (ask.deadline === null && !ask.persistent) store.setAskDeadline(ask.id, this.d.now() + this.d.timeoutMs());
    }
    for (const ask of store.openAsks()) if (ask.state === "open") this.schedule(ask);
  }

  private schedule(ask: AskRow): void {
    if (ask.deadline === null || this.timers.has(ask.id)) return;
    const { deadline } = ask;
    const cancels: (() => void)[] = [];
    // The timer's states change at the 5-minute and 1-minute marks; a mark already passed has no event.
    for (const [mark, state] of [[CALLING_MS, "calling"], [URGENT_MS, "urgent"]] as const) {
      const wait = deadline - mark - this.d.now();
      if (wait > 0) cancels.push(this.d.after(wait, () => this.timerChanged(ask.id, state)));
    }
    cancels.push(
      this.d.after(Math.max(0, deadline - this.d.now()), () => {
        this.timers.delete(ask.id);
        void this.fire(ask.id).catch((error) => console.error(`[${ask.clot}] an ask's deadline failed:`, error));
      }),
    );
    this.timers.set(ask.id, cancels);
  }

  private timerChanged(id: number, timer: AskTimer): void {
    const ask = this.d.store.askById(id);
    const snapshot = ask && this.snapshot(ask);
    if (snapshot) this.d.emit("ask.updated", { ...snapshot, timer });
  }

  private async fire(id: number): Promise<void> {
    const ask = this.d.store.askById(id);
    if (!ask || ask.state !== "open") return;
    await this.kinds.get(ask.kind)?.onDeadline(ask, this.io(ask));
  }

  private io<P>(ask: AskRow<P>): AskIo<P> {
    const { store } = this.d;
    return {
      close: (result, note, line, then, outcome) => {
        const session = store.activeSession(ask.clot);
        // With no session to hand it to, the Clot still learns it from a note.
        const inbox: InboxInsert | undefined = then === undefined || session === undefined ? undefined : { ...then.inbox, clot: ask.clot, receivedAt: this.d.now() };
        return this.finish(ask, result, inbox === undefined && then !== undefined ? (note ?? then.inbox.text) : note, line, { inbox, outcome, handed: then !== undefined });
      },
      say: async (text) => {
        await this.d.conv.post(ask.clot, text, { kind: "note" }).catch(() => undefined);
      },
      setBusy: (payload) => {
        if (!store.moveAsk(ask.id, "open", "busy", payload)) return false;
        if (payload !== undefined) ask.payload = payload;
        const snapshot = this.snapshot(store.askById(ask.id)!);
        if (snapshot) this.d.emit("ask.updated", snapshot);
        return true;
      },
      reopen: (payload) => {
        store.moveAsk(ask.id, "busy", "open", payload);
        if (payload !== undefined) ask.payload = payload;
        const snapshot = this.snapshot(store.askById(ask.id)!);
        if (snapshot) this.d.emit("ask.updated", snapshot);
      },
    };
  }

  /** Closes an ask, then shows the outcome, tells the UI and kicks the Clot. False when it was closed already. */
  private async finish(ask: AskRow, result: AskResult, note: string | null, line: string | null, o: { inbox?: InboxInsert; onlyOpen?: boolean; also?: () => void; outcome?: string; handed?: boolean }): Promise<boolean> {
    const outcome = o.outcome ?? line ?? "Closed";
    const kind = this.kinds.get(ask.kind);
    // What a worker's ask closing tells the worker: the note it was closed with, else the line.
    const told = note ?? line;
    const snapshot = this.snapshot(ask);
    const closedAt = this.d.now();
    const answerKey = this.keys.get(ask.id) ?? null;
    // However it ended, the Clot's session learns how: an ask that closes with no note and no row handed over still leaves one,
    // so that no outcome is only in the chat.
    const forWorker = typeof kind?.forWorker === "function" ? kind.forWorker(ask.payload) : kind?.forWorker === true;
    if (forWorker) {
      // The worker is told, not the main session: only a message handed to the session (a typed reply) keeps its note.
      if (o.handed !== true) note = null;
    } else if (note === null && o.inbox === undefined && line !== null) note = `Your question to the user (${ask.summary}) ended: ${line}`;
    const inbox = o.inbox === undefined ? undefined : { ...o.inbox, id: handOverRowId(o.inbox.id, ask) };
    if (!this.d.store.closeAsk(ask.id, ask.clot, note, { inbox, onlyOpen: o.onlyOpen, also: o.also, history: { view: snapshot?.view ?? null, outcome, result, closedAt, answerKey } })) return false;
    for (const cancel of this.timers.get(ask.id) ?? []) cancel();
    this.timers.delete(ask.id);
    if (line !== null) await this.d.conv.post(ask.clot, line, { kind: "note" }).catch(() => undefined);
    this.d.emit("ask.closed", { id: ask.id, clot: ask.clot, kind: ask.kind, outcome, result });
    this.changed();
    if (o.inbox !== undefined) this.d.kick(ask.clot);
    try {
      await kind?.closed?.(ask, { result, outcome, told });
    } catch (error) {
      console.error(`[${ask.clot}] telling who waited on an ask that closed failed:`, error);
    }
    return true;
  }
}

/** A summary as one line of at most 100 characters, with links made harmless. */
export function oneLine(text: string): string {
  const flat = text
    .split("\n")[0]
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim();
  return flat.length > 100 ? `${flat.slice(0, 99)}…` : flat;
}
