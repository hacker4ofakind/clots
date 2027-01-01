import { randomUUID } from "node:crypto";
import type { AgentRunner, CallGate, TurnHandle, TurnRequest, TurnResult } from "./agent/runner.js";
import { promptIdOf } from "./agent/rewind.js";
import { auditPrompt, buildPrompt, carriedDiscussionNote, CONTINUE_TEXT, discussionNote, MIDTURN_PREFIX, outcomesNote, promptContext, recapPrompt, type OutcomeLine } from "./agent/prompts.js";
import { memoryParts } from "./improvements/memory.js";
import { COMMAND_USAGE, parseCommand, type Command } from "./commands.js";
import type { Checker } from "./claritee/check.js";
import { TurnWidgets } from "./claritee/lint-turn.js";
import type { Snapshot } from "./files/snapshot.js";
import { activityLine } from "./conversation/activity-lines.js";
import type { Conversation } from "./conversation/conversation.js";
import { digestText, planDrain, type DigestEntry } from "./digest.js";
import { describeGate, waitingUntil, type GateState } from "./gates.js";
import { formatEvent, linkTo } from "./events/format.js";
import { handoffData, handoverText, replyText } from "./handoff-note.js";
import { KEEP_WARM_PROMPT, KEEP_WARM_RETRY_MS } from "./keep-warm.js";
import type { ClotEvent } from "./events/types.js";
import { DEFAULT_MODELS, EFFORTS, MODEL_NAMES, MODELS, type ModelChoice } from "./models.js";
import type { Handoff } from "./pipeline.js";
import { AUDIT_MS, chainOf, DISCOVERY_MS, MIN_AUDIT_MS, estimateTokens, planBudget, TurnGuard } from "./audit/budget.js";
import { ENGINE_TEXT, HANDOFF_TEXT, HandoffDriver, NOT_SUMMED_UP, type AuditTurn, type HandoffAudit, type HandoffHost, type RecapResult } from "./audit/handoff.js";
import type { Handoff as SessionHandoff, HandoffCause } from "./audit/store.js";
import type { ProjectScan } from "./audit/inventory.js";
import { confinedTools, proposalReadable, type AuditSupport, type ConfinedContext } from "./audit/tools.js";
import { confinedToolTokens } from "./audit/tool-specs.js";
import { SessionRoster, type RosterEntry } from "./roster.js";
import type { BookArgs } from "./spend.js";
import type { EngineName } from "./config.js";
import type { InboxRow, SessionRow, Store, WorkerRow } from "./store.js";
import type { StandingMatch } from "./standing.js";
import type { DaemonTools, TurnContext, TurnKind } from "./tools.js";
import { discussionOf, type Discussion, type Irreversible } from "@clots/ui-api-schemas";
import type { MessageRow } from "./conversation/store.js";

export interface ClotDeps {
  name: string;
  store: Store;
  conv: Conversation;
  runner: AgentRunner;
  timeZone: string;
  rolloverPercent: number;
  now: () => Date;
  newId: () => string;
  schedule: (ms: number, fn: () => void) => void;
  /** Called when no turn is running any more: after each turn, with whether its row was an outsider's, and once at startup. */
  onTurnEnd?: (clot: string, turn: { outsider: boolean }) => Promise<void>;
  /** Sends what a turn for a hand-over said back to the Clot that handed the work over. Never rejects. */
  reportHandoff?: (handoffId: string, text: string, outsider: boolean) => Promise<void>;
  /** Makes the daemon's tools for one turn. */
  makeTools?: (ctx: TurnContext) => DaemonTools;
  /** How the turn's calls that a permission rule asks about are put to the user. Absent: such calls are refused. */
  calls?: (clot: string, turn: { outsider: boolean; row: string }) => CallGate;
  /** The standing rules that apply to an event, with their text filled in. */
  standingFor?: (clot: string, event: ClotEvent) => StandingMatch[];
  /** Answers `/rules` and `/rules undo`. */
  rules?: { list(clot: string): string; undo(clot: string): string };
  /** Called when a session has been replaced by a new one. */
  onSessionClosed?: (clot: string) => Promise<void>;
  /** Called before each turn starts, when no turn of this Clot is running: brings its global memories up to date. */
  beforeTurn?: (clot: string) => Promise<void>;
  /** Answers `/memory` and `/memory undo`, which is told the command's ID so that running it again undoes nothing more. */
  memory?: { list(clot: string): string; undo(commandId: string): Promise<string> };
  /** Whether this Clot's memory holds what it should, tried a few times. A turn waits while it does not. Absent: no memory. */
  memoryReady?: (clot: string) => Promise<boolean>;
  /** Answers `/calendar undo`. Absent when no calendar can be changed. */
  calendar?: { undo(clot: string): Promise<string> };
  /** Answers `/permissions` and `/permissions undo`. */
  permissions?: { list(clot: string): string; undo(clot: string): Promise<string> };
  /** Answers `/composio undo`. Absent when no Composio account is configured. */
  composio?: { undo(clot: string): Promise<string>; /** Answers `/composio reconnect <toolkit>:<account>`. */ reconnect(account: string): Promise<string> };
  /** One line per listed worker, for every prompt and the recap. */
  workerLines?: (clot: string) => string[];
  /** Where a keep-warm turn's reply goes. It is never posted in chat. */
  keepWarmLog?: (clot: string, text: string) => void;
  /** Called when a turn of this Clot hits the usage limit. resetsAt is in Unix seconds. */
  onLimit?: (resetsAt: number) => void;
  /** The reset (ms) of a five-hour window nearly used up, which calls for a fresh session; undefined otherwise. Absent: never. */
  usageRollover?: () => number | undefined;
  /** Called when this Clot's pause ends. */
  onResume?: (clot: string) => void;
  /** What the scarce and lead-in gates say now. Absent: no gate. */
  gate?: () => GateState;
  /** Whether nothing of this Clot's queue may start now (onboarding holds it); `kick` once it may. Absent: never held. */
  held?: () => boolean;
  /** What the chat is to run on, read before each turn. Absent: the default on a Claude plan. */
  mainModel?: () => ModelChoice;
  /** The Clot runs on the engine now. Absent: on Claude Code. */
  onEngine?: () => boolean;
  /** The spend log: books each turn's cost, and answers `/spend`. */
  spend?: { book(a: BookArgs): Promise<void>; report(clot: string): Promise<string> };
  /** Every Clot the daemon runs, this one included, each with a line on what it looks after. Absent: the Clot is told of no others. */
  roster?: () => RosterEntry[];
  /** Stops a worker: a rewind stops the workers of the turns it removes. Absent: none is stopped. */
  workers?: { stop(clot: string, id: string): Promise<string> };
  /** Withdraws an open ask: a rewind withdraws the asks of the turns it removes. Absent: none is withdrawn. */
  asks?: { withdraw(id: number, reason: string): Promise<boolean> };
  /** Checks the widgets a main session writes, and copies the files they name. Absent: no widget is ever drawn. */
  widgets?: { check: Checker; snapshot: (clot: string, path: string, kind?: "image") => Promise<Snapshot> };
  /** What a session that is closing is reviewed with. Absent: it goes straight to its recap. */
  audit?: AuditSupport;
}

/** A command the daemon answers at once, without a turn and without the session. */
type InstantCommand = Extract<Command, { kind: "invalid" | "rules" | "permissions" | "memory" | "calendar" | "composio" | "spend" }>;

/** Returns the command when it is one answered at once. */
function instantCommand(command: Command): InstantCommand | undefined {
  return command.kind === "invalid" || command.kind === "rules" || command.kind === "permissions" || command.kind === "memory" || command.kind === "calendar" || command.kind === "composio" || command.kind === "spend" ? command : undefined;
}

/** What the model is told in place of a message that holds only an image. */
const IMAGE_ONLY = "[The user sent an image without any text.]";

/** How many entries of the weekly review one audit is given. */
const WEEKLY_ITEMS = 6;
/** An estimate on the high side of what Claude Code adds to a confined turn's request on its own. */
const CLI_REMINDERS = 700;

/** A message the user sent from the web app. */
export interface UserMessage {
  id: string;
  text: string;
  at: Date;
  /** How many images came with it; they are stored with the message. */
  images?: number;
}

/** A rewind that cannot go ahead because of what was asked: the message is not there (404) or belongs to a closed session (409). */
export class RewindError extends Error {
  constructor(
    readonly status: 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "RewindError";
  }
}

/** How long a rewind waits for the running turn to end before it gives up, with nothing removed. */
const REWIND_WAIT_MS = 30_000;

/** Why a Clot has no recap for the other engine: the plan's limit, or what it was doing meanwhile, after which it is asked again. */
export type MoveRecap = "ready" | "failed" | "again" | { resetsAt: number };
/** A session that failed this many times to write its recap for the other engine moves without one. */
const MOVE_TRIES = 3;

/** How much of the chat a session gets whose predecessor was lost, in characters. */
const LOST_SEED = 8_000;
/** The chat message of a piece of text, by the runner's own lasting key for it. */
const textId = (key: string): string => promptIdOf(`text:${key}`);

/** How long a turn held for its memory waits before it is tried again. */
const MEMORY_RETRY_MS = 30_000;

/** The kinds of turn that are given the memory updates waiting for their Clot: what the user, an event or another Clot sends. */
const UPDATE_KINDS: ReadonlySet<InboxRow["kind"]> = new Set(["message", "event", "digest", "handover", "reply"]);

/** How long a side session is given before it is stopped. */
const SIDE_MS = 2 * 60_000;
/** How long after that it is waited for: a turn that will not end must not hold up the ones behind it. */
const SIDE_STOP_MS = 15_000;

export class Clot {
  private live?: TurnHandle;
  /** The row the running turn is for. */
  /** The input of the latest turn. */
  private lastRow: string | undefined;
  private liveRow?: InboxRow;
  /** A rewind is under way: the drain loop starts nothing, and a stopped turn leaves no note. */
  private holdDrain = false;
  private rewinding = false;
  /** Rewinds run one at a time. */
  private rewindChain: Promise<unknown> = Promise.resolve();
  /** What the running turn is for. Only a chat turn takes in the user's messages while it runs. */
  private liveKind: TurnKind | "keep-warm" | "audit" | "discussion" = "chat";
  /** An audit is being prepared or run: a stop asked for now is for it. */
  private auditing = false;
  /** No keep-warm ping is tried before this time: the last one failed. */
  private keepWarmRetryAt = 0;
  /** The running chat turn's context, so a message fed into it joins the text the write reviewer may trust. */
  private liveContext?: TurnContext;
  /** The last of the daemon's notes that the running turn was given, or 0 when it was given none. */
  private liveNotes = 0;
  /** Whether a turn is waiting for this Clot's memory, and the user was told. */
  private memoryHeld = false;
  /** The roster the running turn was told of by a note, to be recorded once it has read it. */
  private liveRoster?: { session: string; told: string };
  private roster?: SessionRoster;
  /** The latest `beforeTurn`, which rewrites what a session reads (plugins, memory, the checkout). Never rejects. */
  private preparing: Promise<unknown> | undefined;
  /** How many side sessions are running. */
  private sides = 0;
  /** The running total the last finished turn reported. It is booked only after the turn's replies are posted. */
  private ranTotal?: { id: string; total: number };
  private draining = false;
  /** Set by `stopTurn` when the user stopped the running turn: the turn's end is then a stop, not a failure. */
  private stopRequested = false;
  /** Set when a turn was stopped before its session started: nothing reached the session, so the stop leaves no "cut off" mark. */
  private turnNotStarted = false;
  private posts: Promise<void> = Promise.resolve();
  /** The ID each streamed piece of text was sent under, by the runner's key, until its final text arrives. */
  private streams = new Map<string, string>();
  /** What has been streamed under each of those IDs so far, so that text cut off by a stop can be kept. */
  private streamed = new Map<string, string>();
  /** The widgets of the running main turn. */
  private widgets?: TurnWidgets;
  /** The texts the running main turn has written, so a stop that names the last one knows it has arrived. */
  private turnTexts = new Set<string>();
  /** Takes a session that is being replaced through its phases. */
  private readonly handoffs: HandoffDriver;
  /** Ends the wait of a handoff that is sleeping. */
  private waker?: () => void;
  /** What is to run between two turns, whatever holds the queue back. */
  private between: (() => Promise<void>)[] = [];
  /** The Clot is gone, or another object took its place: nothing runs here any more. */
  private retired = false;

  constructor(private d: ClotDeps) {
    if (d.roster) this.roster = new SessionRoster({ store: d.store, name: d.name, roster: d.roster });
    this.handoffs = new HandoffDriver(this.handoffHost());
  }

  async init(): Promise<void> {
    const { store, name } = this.d;
    store.upsertClot(name);
    const clot = store.getClot(name)!;

    if (!store.activeSession(name)) store.createSession({ id: this.d.newId(), clot: name, seed: null });

    // A rewind the daemon went down in the middle of is finished first, before anything is requeued.
    await this.recoverRewind().catch((error) => console.error(`[${name}] finishing an interrupted rewind failed:`, error));

    // A Clot taken off the engine has a session there that Claude Code cannot resume.
    const kept = store.activeSession(name)!;
    if (this.d.onEngine?.() !== true && kept.started && store.engine.get(kept.id)) await this.startAfresh("I run on another engine now, so I'm starting a new session from our last messages. My files and memory are as they were.");

    // A command answered without a turn that a stop caught runs again first, and replays what it had done.
    for (const row of store.requeueCommands(name)) {
      const command = this.commandOf(row.id, row.text);
      const instant = instantCommand(command);
      if (instant) await this.runInstant(row.id, instant).catch((error) => console.error(`[${name}] finishing a command failed:`, error));
    }

    // A session that already ran has a cache of unknown age: its keep-warm clock starts now.
    if (store.activeSession(name)!.started && this.lastTurnAt() === undefined) store.setState(`last-turn:${name}`, String(this.d.now().getTime()));

    if (store.requeueRunning(name) > 0) store.setInterrupted(store.activeSession(name)!.id, true);
    // A message about a proposal that a stop caught goes on waiting, and an audit it caught is spent.
    // A message whose revision was committed before the stop has had its effect: it is not sent to the successor again.
    for (const id of store.discussingIds(name)) {
      const about = this.discussionOfRow(id);
      if (about && store.getState(`discussion-revised:${id}`) !== undefined) {
        store.setInboxStatus(id, "done");
        this.markDiscussion(id, "revised");
      }
    }
    store.requeueDiscussing(name);
    this.handoffs.recover();
    // A restart after the successor was committed and before its first note was posted.
    const unintroduced = store.audit.introPending(name);
    if (unintroduced && !store.conversation.get(`handoff-intro:${unintroduced.sessionId}`)) await this.handoffs.introduce(unintroduced);
    await this.introduceMove();
    store.improvements.releaseOrphans(name);
    // Nothing is running after a restart either.
    await this.turnEnded();

    // A pause that expired while the daemon was down still goes through the resume path, so the cut-off work continues.
    if (clot.pausedUntil !== null) this.scheduleResume(clot.pausedUntil);
    // A handoff can wait minutes: the drain is taken for it now, and the daemon's start goes on meanwhile.
    else if (this.handingOff()) this.kick();
    else await this.drain();
  }

  async onMessage(m: UserMessage): Promise<void> {
    const { store, conv, name } = this.d;
    const text = m.text.trim() === "" && (m.images ?? 0) > 0 ? IMAGE_ONLY : m.text;
    if (!store.enqueue({ id: m.id, clot: name, text, receivedAt: m.at.getTime() })) return;

    const command = this.commandOf(m.id, text);
    const instant = instantCommand(command);
    if (instant) {
      await this.runInstant(m.id, instant);
      return;
    }

    if (this.handingOff()) {
      // Past the window there is nothing left to discuss: the message waits with the rest.
      if (store.audit.current(name)?.phase === "recap" && this.discussionOfRow(m.id)) this.queueDiscussion(m.id);
      this.wake();
    }

    if (this.live) {
      // A session that is closing takes nothing into its turn: what is sent waits for its successor.
      if (this.handingOff()) return;
      if (command.kind === "close") {
        // Stays pending; the drain loop closes the session once this turn is over.
        await conv.post(name, "I'll close this session when the current turn finishes.", { kind: "note" });
        return;
      }
      // An earlier message is waiting for this turn to end (a close, a refused push).
      // This one waits behind it, so it is not delivered ahead of what the user sent first.
      const earlier = this.nextRunnable();
      if (earlier && earlier.id !== m.id) return;
      // A turn's authority is fixed when it starts. A message that arrives during an event's or a
      // worker's turn stays pending and gets a chat turn of its own, so it keeps the user's.
      if (this.liveKind !== "chat") return;
      // A follow-up pushed into the running turn would pass by the memory updates waiting, or run before its memory is up to
      // date: it waits for a turn of its own instead.
      if (store.improvements.waiting(name) || store.memoryRestores(name).length > 0) return;
      // Refused once the turn's input has closed; the message then stays pending for the next turn.
      const images = this.imagesOf(m.id);
      if (!this.live.push(`${MIDTURN_PREFIX}\n${text}`, images.length === 0 ? undefined : images, promptIdOf(m.id), this.typed(m.id))) return;
      if (this.liveContext) {
        this.liveContext.userText = `${this.liveContext.userText ?? ""}\n\n${text}`.trim();
        if (this.typed(m.id)) this.liveContext.typedText = `${this.liveContext.typedText ?? ""}\n\n${text}`.trim();
      }
      store.setInboxStatus(m.id, "running");
      return;
    }
    await this.drain();
  }

  private gateState(): GateState {
    return this.d.gate?.() ?? { holds: null };
  }

  /** The first pending row that may run now: while a gate holds, the events it holds back are skipped, and never block the user's own work. */
  private nextRunnable(): InboxRow | undefined {
    return planDrain(this.d.store.pendingRows(this.d.name), this.gateState().holds !== null).run;
  }

  /** The fields every main session turn's prompt shares. Taking the notes marks them as given to this turn. */
  private shared(session: SessionRow, row: InboxRow) {
    const gate = this.gateState();
    // Given to the input by its ID: the same input run again is given the same ones.
    const bound = UPDATE_KINDS.has(row.kind) ? this.d.store.improvements.bind(this.d.name, row.id) : [];
    // Read rules are looked at again as a note is given out: one the Clot may not read now is left out whole, its name too.
    const updates = bound.filter((update) => this.d.audit?.deliverable?.(this.d.name, update) ?? true);
    // A memory the turn is told of is one the session has met.
    this.reads(session, row)(updates.flatMap((update) => (update.target.startsWith("memory:") ? [update.target.slice("memory:".length)] : [])));
    return {
      seed: session.seed,
      seedReason: session.seedReason,
      interrupted: session.interrupted,
      notes: [...this.takeNotes(), ...this.rosterNote(session)],
      ...(updates.length === 0 ? {} : { updates }),
      workers: this.workerLines(),
      ...(gate.holds === null ? {} : { tight: describeGate(gate, this.d.timeZone, this.d.now().getTime()) }),
    };
  }

  /** Keeps what a turn read, under the session and input it was made for, whatever is running by the time it is told. */
  private reads(session: SessionRow, row: InboxRow): (files: string[]) => void {
    const { store, name } = this.d;
    const { id, generation } = session;
    return (files) => {
      for (const file of new Set(files)) store.audit.encounter(name, id, generation, row.id, file);
    };
  }

  /** What the live turn of the chat was given to run on: the session's own once the model has answered. */
  private chosen?: ModelChoice;

  /** What the session's cache is held by: what its last turn ran on, else what is chosen now. */
  private warm(session: SessionRow): ModelChoice {
    const wanted = this.d.mainModel?.() ?? DEFAULT_MODELS.claude.main;
    if (!session.started) return wanted;
    const { plan } = MODELS[wanted.model];
    const ran = session.ranOn ?? DEFAULT_MODELS[plan].main;
    return MODELS[ran.model]?.plan === plan ? ran : wanted;
  }

  /** The choice an answer that was already there came from; undefined for a model that is not in the table. */
  private choiceOf(by: { id: string; effort?: string }, session: SessionRow): ModelChoice | undefined {
    const model = MODEL_NAMES.find((name) => MODELS[name].id === by.id);
    return model && { model, effort: EFFORTS.find((one) => one === by.effort) ?? this.warm(session).effort };
  }

  private asked({ model, effort }: ModelChoice) {
    return { model: MODELS[model].id, effort };
  }

  /** For what is not a turn of the chat (a side question, a ping, the recap): it reads the session's cache, so it runs on what holds it. */
  private warmOn(session: SessionRow) {
    return this.asked(this.warm(session));
  }

  /** For the review of a closing session: low where Claude runs it, since thinking counts against the replies it is held to. */
  private reviewOn(session: SessionRow) {
    const ran = this.warm(session);
    return this.asked(MODELS[ran.model].plan === "claude" ? { ...ran, effort: "low" } : ran);
  }

  private chain(session: SessionRow): number {
    return chainOf(MODELS[this.warm(session).model].plan);
  }

  /** For a turn of the chat: what is chosen now. A session too long for the chosen model's window stays on its own until it is replaced. */
  private nextOn(session: SessionRow) {
    const wanted = this.d.mainModel?.() ?? DEFAULT_MODELS.claude.main;
    const { window } = MODELS[wanted.model];
    const fits = !session.started || window === undefined || ((session.contextTokens ?? 0) / window) * 100 < this.d.rolloverPercent;
    const choice = fits ? wanted : this.warm(session);
    this.chosen = choice;
    return this.asked(choice);
  }

  /** The settings a change in the configuration reaches at once. */
  configure(o: { rolloverPercent?: number; timeZone?: string }): void {
    if (o.rolloverPercent !== undefined) this.d.rolloverPercent = o.rolloverPercent;
    if (o.timeZone !== undefined) this.d.timeZone = o.timeZone;
  }

  /**
   * Ends the running main-session turn, whatever started it. The turn is closed and interrupted; the drain loop
   * then posts "Stopped." and goes on with what is waiting. Does nothing when no turn is live (a keep-warm ping is not a turn of the user's).
   * A turn that is being prepared (its row is taken and the Clot is "working", but the session is not started yet) is stopped as it starts.
   */
  async stopTurn(): Promise<void> {
    const live = this.live;
    if (!live) {
      if (this.liveRow !== undefined || this.auditing) this.stopRequested = true;
      return;
    }
    if (this.liveKind === "keep-warm") return;
    this.stopRequested = true;
    live.stop();
  }

  private ran(sessionId: string, total: number | undefined): void {
    if (total !== undefined) this.ranTotal = { id: sessionId, total };
  }

  /** Books what a turn of the main session added to its session's cost, and keeps the total it reported for a side session's baseline. */
  private async bookMain(sessionId: string, total: number | undefined, what: string): Promise<void> {
    this.ran(sessionId, total);
    await this.d.spend?.book({ clot: this.d.name, who: "main", sessionId, total }).catch((error) => console.error(`[${this.d.name}] booking ${what} cost failed:`, error));
  }

  /** Starts a turn of the main session. A stop asked for while the turn was being prepared ends it at once. */
  private begin(req: TurnRequest): TurnHandle {
    if (this.stopRequested) {
      // Stopped while it was being prepared: the session is not started at all, so the message never reaches it and nothing has to be interrupted.
      this.turnNotStarted = true;
      return { push: () => false, stop: () => undefined, done: Promise.resolve({ sessionId: req.resume ?? req.newSessionId ?? "", contextPercent: 0, ok: false, responded: false }) };
    }
    // A recap for the other engine counts only while nothing has run after it.
    this.d.store.deleteState(this.moveKey);
    // The turn's calls that need the user's say are put to them, carrying the turn's outsider mark.
    const gate = this.liveRow === undefined ? undefined : this.d.calls?.(this.d.name, { outsider: this.liveRow.outsider, row: this.liveRow.id });
    const row = this.liveRow === undefined ? {} : { rowId: this.liveRow.id };
    return this.d.runner.startTurn({ ...req, ...row, ...(gate === undefined ? {} : { calls: gate }) });
  }

  /** Whether the session is being replaced, and nothing but its handoff may run. */
  private handingOff(): boolean {
    const open = this.d.store.audit.current(this.d.name);
    return open !== undefined && !open.parked;
  }

  /** The user's message `messageId` as a rewind needs it. Throws RewindError for a message that is not there, is not the user's, or belongs to a session that is closed or closing. */
  private bubbleOf(messageId: string): { row: MessageRow; session: SessionRow } {
    const { store, name } = this.d;
    const row = store.conversation.get(messageId);
    if (!row || row.clot !== name || row.kind !== "user") throw new RewindError(404, "That message could not be found.");
    // An answer given to the setup chat: removing it would not bring the question back.
    if (row.data?.setup === true) throw new RewindError(409, "An answer given during setup can't be rewound.");
    const session = store.activeSession(name)!;
    if (row.sessionId !== session.id) throw new RewindError(409, "That message belongs to a session that was closed.");
    if (this.handingOff()) throw new RewindError(409, "This session is closing. Rewind once the new one has started.");
    return { row, session };
  }

  /** The workers the turns in a range of chat rows started, by the cards in it. */
  private workersIn(range: MessageRow[]): WorkerRow[] {
    return range.filter((r) => r.kind === "workers" && r.ref !== null).flatMap((r) => this.d.store.workersOfTurn(r.ref!));
  }

  /** What a rewind of the rows in `range` would leave done: asks that were carried out or are being, and the pull requests the removed turns' workers opened. */
  private irreversibleOf(range: MessageRow[]): Irreversible[] {
    const { store } = this.d;
    const out: Irreversible[] = [];
    for (const r of range) {
      if (r.kind !== "ask" || r.ref === null) continue;
      const open = store.askById(Number(r.ref));
      if (open) {
        if (open.state === "busy") out.push({ kind: "ask", text: `${open.summary} (being carried out now)` });
        continue;
      }
      const past = store.conversation.askOutcome(Number(r.ref));
      const executed = past !== undefined && (past.result === null ? !/^(withdrawn|declined|blocked|failed)/i.test(past.outcome) : past.result === "approved");
      if (past && executed) out.push({ kind: "ask", text: past.outcome.trim() === "" ? past.summary : `${past.summary}: ${past.outcome}` });
    }
    for (const w of this.workersIn(range)) if (w.prUrl !== null) out.push({ kind: "pull-request", text: `${w.title}: ${w.prUrl}` });
    return out;
  }

  /** What a rewind to this message would leave done, for the dialog that asks first. Changes nothing. */
  async rewindPlan(messageId: string): Promise<{ irreversible: Irreversible[] }> {
    const { row } = this.bubbleOf(messageId);
    return { irreversible: this.irreversibleOf(this.d.store.conversation.fromSeq(this.d.name, row.seq)) };
  }

  /**
   * Removes the user's message and everything after it from the chat and from the session, stops the workers the
   * removed turns started, and returns the message's text and pictures (as data URLs). One at a time, and the drain loop
   * starts nothing meanwhile. Throws, with nothing removed, when anything before the session's truncation fails.
   */
  rewind(messageId: string): Promise<{ text: string; images: string[] }> {
    const run = this.rewindChain.then(() => this.doRewind(messageId));
    this.rewindChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Cuts the session at the first of the range's user messages that reached it (a bubble that answered an ask's feedback never did). */
  private async cutSession(sessionId: string, range: MessageRow[]): Promise<{ cut: boolean; empty: boolean }> {
    if (!this.d.runner.rewindSession) throw new Error("this runner cannot rewind a session");
    for (const r of range) {
      if (r.kind !== "user") continue;
      const done = await this.d.runner.rewindSession(sessionId, promptIdOf(r.id));
      if (done.cut) return { cut: true, empty: done.empty === true };
    }
    return { cut: false, empty: false };
  }

  private async doRewind(messageId: string): Promise<{ text: string; images: string[] }> {
    const { store, conv, name } = this.d;
    let { row, session } = this.bubbleOf(messageId);
    const result = {
      text: row.text,
      images: store.conversation.imagesOf(row.id).map((image) => `data:${image.mediaType};base64,${image.data.toString("base64")}`),
    };
    const marker = `rewinding:${name}`;
    const turn = this.liveRow;
    this.holdDrain = true;
    let stoppedLive = false;
    let cut = { cut: false, empty: false };
    let noteBase = 0;
    let stoppedWorkers: string[] = [];
    try {
      stoppedLive = await this.endLiveTurn();
      // A /close or rollover may have replaced the session while the turn wound down: look again.
      ({ row, session } = this.bubbleOf(messageId));
      const range = store.conversation.fromSeq(name, row.seq);
      const workers = this.workersIn(range).filter((w) => w.status === "queued" || w.status === "running" || w.status === "idle");
      const stops = await Promise.allSettled(workers.map((w) => this.d.workers?.stop(name, w.id) ?? Promise.resolve("")));
      const failed = stops.find((s) => s.status === "rejected");
      if (failed) throw (failed as PromiseRejectedResult).reason;
      stoppedWorkers = workers.map((w) => w.id);
      noteBase = store.lastNoteSeq(name);
      for (const r of range) {
        const ask = r.kind === "ask" && r.ref !== null ? store.askById(Number(r.ref)) : undefined;
        if (ask?.state === "open") await this.d.asks?.withdraw(ask.id, "rewound");
      }
      // The point of no return is the truncation: the marker lets a restart finish what follows it.
      store.setState(marker, row.id);
      // Also for a session not marked started: a first turn that was stopped may have written its prompt already.
      if (this.d.runner.rewindSession) cut = await this.cutSession(session.id, range);
    } catch (error) {
      store.deleteState(marker);
      // Nothing was removed, but the turn is over: say so, as a stop would have.
      if (stoppedLive) await conv.post(name, "Stopped.", { kind: "note" }).catch(() => undefined);
      this.rewinding = false;
      this.holdDrain = false;
      this.kick();
      throw error;
    }
    try {
      // The turn that was cut off stays cut off only when it began before the message (a message pushed into it): the rest is gone with the message.
      const keepInterrupted = turn !== undefined && turn.id !== row.id && turn.receivedAt < row.createdAt;
      this.finishRewind(row, { ...cut, keepInterrupted, stoppedWorkers, noteBase }, session);
    } catch (error) {
      console.error(`[${name}] removing the rewound messages failed after the session was cut:`, error);
    } finally {
      this.rewinding = false;
      this.holdDrain = false;
      this.kick();
    }
    return result;
  }

  /** Waits for the running turn, and the drain that runs it, to end; the turn is stopped. Returns whether one was stopped. Throws when it does not end in time. */
  private async endLiveTurn(): Promise<boolean> {
    this.rewinding = true;
    let stopped = false;
    let last: TurnHandle | undefined;
    const deadline = Date.now() + REWIND_WAIT_MS;
    while (this.draining || this.live) {
      const live = this.live;
      // A turn that starts while the drain winds down is stopped too.
      if (live && this.liveKind !== "keep-warm" && live !== last) {
        last = live;
        stopped = true;
        this.stopRequested = true;
        live.stop();
      }
      if (Date.now() > deadline) throw new Error("the running turn did not end");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return stopped;
  }

  /** What a rewind does once the session is cut: the chat rows, the queue and the session's flags. All of it at once, with no wait in between. */
  private finishRewind(row: MessageRow, o: { cut: boolean; empty: boolean; keepInterrupted: boolean; stoppedWorkers: string[]; noteBase: number | undefined }, session: SessionRow): void {
    const { store, conv, name } = this.d;
    store.deleteState(this.moveKey);
    const userIds = store.conversation.fromSeq(name, row.seq).filter((r) => r.kind === "user").map((r) => r.id);
    conv.removeFrom(name, row.id);
    // What the removed turns were told of memory is gone with them: it is given again.
    if (o.cut || o.empty) store.improvements.reopenAfter(name, row.id);
    // What the removed turns read is not something the session met: looked up while their inputs are still there.
    if (o.cut || o.empty) store.audit.dropEncounters(name, store.inboxFrom(name, userIds));
    store.removeInboxAfter(name, row.id, { userIds, stoppedWorkers: o.stoppedWorkers, continuations: o.cut && !o.keepInterrupted });
    store.improvements.releaseOrphans(name);
    if (o.noteBase !== undefined) store.clearNotesAfter(name, o.noteBase);
    // Back at its start, the session keeps its ID and none of its history: a handoff it had parked goes with that.
    if (o.empty && session.started) {
      store.inTransaction(() => {
        store.resetSessionStart(session.id);
        store.audit.drop(session.id);
        store.audit.forgetSession(session.id);
      });
    } else if (o.cut) store.setInterrupted(session.id, o.keepInterrupted);
    store.deleteState(`rewinding:${name}`);
  }

  /** Finishes a rewind the daemon went down in the middle of (its marker is still set): the session is cut again if it was not, and the rows after the message go. */
  private async recoverRewind(): Promise<void> {
    const { store, name } = this.d;
    const marker = `rewinding:${name}`;
    const id = store.getState(marker);
    if (id === undefined) return;
    const row = store.conversation.get(id);
    const session = store.activeSession(name);
    if (!row || row.clot !== name || !session) {
      store.deleteState(marker);
      return;
    }
    let cut = { cut: false, empty: false };
    const range = store.conversation.fromSeq(name, row.seq);
    if (this.d.runner.rewindSession) {
      try {
        cut = await this.cutSession(session.id, range);
      } catch (error) {
        // Refused, so it was never cut: the rewind did not happen.
        console.error(`[${name}] the interrupted rewind was refused; nothing is removed:`, error);
        store.deleteState(marker);
        return;
      }
    }
    const stoppedWorkers = this.workersIn(range).filter((w) => w.status === "stopped").map((w) => w.id);
    this.finishRewind(row, { ...cut, keepInterrupted: false, stoppedWorkers, noteBase: undefined }, session);
  }

  /** Whether a turn is running. */
  isBusy(): boolean {
    return this.live !== undefined;
  }

  /** Whether the turn running now carries an outsider's text. */
  outsiderTurnRunning(): boolean {
    return this.liveRow?.outsider === true;
  }

  /**
   * First step of a move onto a repository: the session that ran in the empty workspace gets a successor that starts from a recap,
   * because a resumed session keeps its system prompt and its working directory. It takes the drain, so no message can start a
   * turn on the old session meanwhile; messages that arrive wait in the queue. On success the drain stays held: the old workspace is
   * about to go, and `endMove` gives it back only when the move fails and this Clot carries on as it was (in the new session). A
   * Clot replaced by the move is never released: the new one picks the waiting messages up.
   * A session that has not run yet has nothing to recap, and whatever recap it already carries stays.
   */
  async beginMove(): Promise<{ ok: true } | { ok: false; error: string }> {
    const { store, name } = this.d;
    if (this.draining || this.live || this.holdDrain || this.between.length > 0) return { ok: false, error: `${name} is working right now. Try again when its turn has ended.` };
    this.draining = true;
    let held = false;
    try {
      if (store.getClot(name)!.pausedUntil !== null) return { ok: false, error: `${name} has paused at the usage limit. Try again after it resumes.` };
      if (store.activeSession(name)!.started) {
        const outcome = await this.moveSession();
        if (outcome === "failed") return { ok: false, error: `${name} could not write the recap for its new session, so nothing was moved. Try again.` };
        if (outcome === "paused" || outcome === "resumed") return { ok: false, error: `${name} reached the usage limit while writing the recap, so nothing was moved. Try again after it resumes.` };
      }
      held = true;
      return { ok: true };
    } finally {
      if (!held) this.endMove();
    }
  }

  /** Gives back the drain `beginMove` took, when the move did not happen: the messages that waited run now. */
  endMove(): void {
    this.draining = false;
    this.kick();
  }

  /** When this Clot's last turn that reached the model ended (kept across restarts), or undefined before its first. */
  lastTurnAt(): number | undefined {
    const value = this.d.store.getState(`last-turn:${this.d.name}`);
    return value === undefined ? undefined : Number(value);
  }

  /** Notes that a turn reached the model, which started its cache's lifetime over. */
  private touch(result: TurnResult): void {
    if (result.ok || result.responded === true || result.contextPercent > 0) this.d.store.setState(`last-turn:${this.d.name}`, String(this.d.now().getTime()));
  }

  /** Keeps the context a turn of the session left, for the budget of an audit. */
  /** `ran` is what a turn of the chat was given to run on; the others run on what the session has. */
  private measured(sessionId: string, result: TurnResult, ran?: ModelChoice): void {
    if (!(result.ok || result.responded === true || result.contextPercent > 0)) return;
    this.d.store.setContext(sessionId, result.context);
    if (ran) this.d.store.setRanOn(sessionId, ran);
  }

  /**
   * Sends the session one small message so that its prompt cache does not expire, when nothing else is using the Clot.
   * It holds the drain, so it never runs beside another turn and a message that arrives meanwhile waits, then runs. The
   * message and the reply go to the daemon's log only, not to chat, and the tools it may not use are refused.
   */
  async keepWarm(): Promise<void> {
    const { store, name } = this.d;
    if (this.draining || this.live || this.holdDrain || this.handingOff()) return;
    // What keeps its messages waiting, such as an engine that is not up, would fail a ping.
    if (this.d.held?.()) return;
    const session = store.activeSession(name);
    // Nothing is cached before the session's first turn, and a paused Clot would only meet the limit again.
    if (!session?.started) return;
    const paused = store.getClot(name)!.pausedUntil;
    // Any pause, even one that has run out: the resume callback clears it and queues the cut-off turn's continuation, and must not meet a running ping.
    if (paused !== null) return;
    if (this.d.now().getTime() < this.keepWarmRetryAt) return;
    this.draining = true;
    try {
      const reply: string[] = [];
      this.liveKind = "keep-warm";
      this.live = this.d.runner.startTurn({
        resume: session.id,
        prompt: KEEP_WARM_PROMPT,
        role: "main",
        ...this.warmOn(session),
        tools: this.d.makeTools?.({ clot: name, kind: "chat", outsider: true }),
        roster: this.rosterPrompt(session),
        noTools: true,
        onText: (text) => void reply.push(text),
      });
      let result: TurnResult;
      try {
        result = await this.live.done;
      } finally {
        this.live = undefined;
      }
      // Only a ping that worked starts the clock again; a failed one is tried again after the retry delay.
      if (result.ok) this.touch(result);
      if (result.ok) this.measured(session.id, result);
      await this.bookMain(session.id, result.totalCostUsd, "the keep-warm turn's");
      this.d.keepWarmLog?.(name, result.ok ? `reply: ${reply.join(" ").trim() || "(none)"}` : `the turn did not finish: ${result.limit ? "the usage limit is reached" : result.missing ? "its session was not found" : result.interrupted ? "the engine went away" : "see the error before this"}`);
      if (result.limit) {
        this.d.onLimit?.(result.limit.resetsAt);
        await this.pause(result.limit.resetsAt);
      } else if (!result.ok) {
        this.keepWarmRetryAt = this.d.now().getTime() + KEEP_WARM_RETRY_MS;
      } else if (result.contextPercent >= this.d.rolloverPercent) {
        // Pings add to the session like any turn, so an idle one rolls over the same way.
        this.rollOver(false);
        await this.handoffs.drive();
      }
    } finally {
      this.draining = false;
    }
    // A message that came in during the ping was left pending.
    this.kick();
  }

  /** Whether a side session is running. It reads the plugin folders it started with. */
  sideRunning(): boolean {
    return this.sides > 0;
  }

  /**
   * Asks the Clot a side question: an unsaved fork of its session answers in words, so the session itself sees neither the question
   * nor the answer. It runs beside the Clot's turns and leaves the chat, the queue, the notes and the session as they are. A Clot
   * whose session has not started is asked in a new unsaved one, with its recap as context. Undefined when there is no reply to
   * trust; "paused" at the usage limit, when the question was not answered. The caller runs one at a time for each Clot.
   */
  async side(prompt: string): Promise<{ text: string } | "paused" | undefined> {
    const { store, name } = this.d;
    // A rewind cuts the session and beforeTurn rewrites what it reads: neither may be under way as the fork starts.
    let waited: unknown[];
    do {
      waited = [this.rewindChain, this.preparing];
      await Promise.all(waited);
    } while (waited[0] !== this.rewindChain || waited[1] !== this.preparing);
    if (store.getClot(name)!.pausedUntil !== null) return "paused";

    const session = store.activeSession(name)!;
    const id = randomUUID();
    const abort = new AbortController();
    const reply: string[] = [];
    let result: TurnResult | undefined;
    let timer: NodeJS.Timeout | undefined;
    // What the session has spent, as the fork reads it: a turn may be ahead of its booking now, or end while the fork runs.
    const spent = () => (this.ranTotal?.id === session.id ? this.ranTotal.total : (store.sessionCost(session.id) ?? 0));
    const before = session.started ? spent() : undefined;
    let atBegin = before;
    this.sides++;
    try {
      const turn = this.d.runner.startTurn({
        ...(session.started ? { resume: session.id } : { newSessionId: id }),
        prompt,
        ...(!session.started && session.seed !== null ? { context: `[Recap of your previous session, for context:]\n\n${session.seed}` } : {}),
        role: "main",
        ...this.warmOn(session),
        // The same tools and prompt as a main turn's, or the fork reads none of the session's cache.
        tools: this.d.makeTools?.({ clot: name, kind: "chat", outsider: true }),
        roster: this.rosterPrompt(session),
        noTools: true,
        side: { id, abort },
        onBegin: () => void (atBegin = before === undefined ? undefined : spent()),
        onText: (text) => void reply.push(text),
      });
      // Not left to the turn: a stop is held until its session has begun, and a `docker exec` that hangs never does.
      result = await new Promise<TurnResult | undefined>((resolve) => {
        timer = setTimeout(() => {
          turn.stop();
          abort.abort();
          timer = setTimeout(() => resolve(undefined), SIDE_STOP_MS);
        }, SIDE_MS);
        void turn.done.then(resolve, () => resolve(undefined));
      });
    } finally {
      clearTimeout(timer);
      this.sides--;
    }
    if (result === undefined) return undefined;
    // A turn may have ended between the fork reading the transcript and its beginning: a total below the later figure cannot hold it.
    // Where it could hold either, the later one is taken: then the call is booked short by at most that turn, never over.
    const forkBase = atBegin !== undefined && result.totalCostUsd !== undefined && atBegin > result.totalCostUsd ? before : atBegin;
    const cost = result.ownCostUsd === undefined ? { total: result.totalCostUsd, ...(forkBase === undefined ? {} : { forkBase }) } : { total: result.ownCostUsd };
    await this.d.spend?.book({ clot: name, who: "triage", ...cost }).catch((error) => console.error(`[${name}] booking a side session's cost failed:`, error));
    if (result.limit) {
      this.d.onLimit?.(result.limit.resetsAt);
      await this.pauseFor(result.limit.resetsAt);
      return store.getClot(name)!.pausedUntil === null ? undefined : "paused";
    }
    if (!result.ok) return undefined;
    // It read the session's cache, which started the cache's lifetime over.
    if (session.started) this.touch(result);
    return reply.length === 0 ? undefined : { text: reply.join("\n\n") };
  }

  /**
   * Puts an event in the queue for a locked turn of its own, and posts its one-line
   * notice. With kick false the caller is the Clot's own after-turn hook, and the
   * drain that called it carries on by itself.
   */
  async queueEvent(event: ClotEvent, notice: string, kick = true, handoff?: Handoff): Promise<void> {
    const { store, conv, name } = this.d;
    // Under a gate an ordinary event waits: it gets its notice now, with when the gate is expected to lift, and arrives later in a digest.
    const gate = this.gateState();
    const waits = gate.holds !== null && store.getEvent(event.id)?.urgent !== true;
    // Named by the Clot as well, so an event handed to another Clot is queued there too.
    const text = formatEvent(event, this.d.timeZone);
    store.enqueue({ id: `event:${name}:${event.id}`, clot: name, text: handoff === undefined ? text : `${text}

${handoverText(handoff.from, notice, handoff.byRequest)}`, receivedAt: event.receivedAt, kind: "event", eventId: event.id, outsider: event.outsider, gated: waits, handoffId: handoff?.id ?? null });
    store.setEventStatus(event.id, "queued");
    const until = waits ? waitingUntil(gate, this.d.timeZone, this.d.now().getTime()) : "";
    const line = `${notice}${until}${linkTo(event.url)}`;
    // A hand-over note keeps its icon and fold, so it is not held with the plain notices.
    await (handoff === undefined ? conv.post(name, line, { kind: "note", holdDuringSetup: true }) : conv.post(name, line, { kind: "note", data: handoffData(handoff.from, name, "from") })).catch(() => undefined);
    if (kick) void this.drain().catch((error) => console.error(`[${name}]`, error));
  }

  /** Puts a task another Clot handed over in the queue, for a turn of its own, and posts the note that shows it here. `id` is the hand-over's. */
  async queueTask(task: { id: string; from: string; text: string; byRequest: boolean; outsider: boolean }): Promise<void> {
    const { store, conv, name } = this.d;
    store.enqueue({ id: `handover:${name}:${task.id}`, clot: name, text: handoverText(task.from, task.text, task.byRequest), receivedAt: this.d.now().getTime(), kind: "handover", outsider: task.outsider, handoffId: task.id });
    await conv.post(name, task.text, { kind: "note", data: handoffData(task.from, name, "from") }).catch(() => undefined);
    this.kick();
  }

  /**
   * Puts the report of a Clot that was handed work in the queue, for a turn of its own, and posts the note that shows it here. A report
   * on work this Clot was itself handed (`parent`) goes on to the Clot that handed it that, as this Clot's own turn does.
   */
  async queueReply(reply: { id: string; from: string; text: string; parent: string | null; outsider: boolean }): Promise<void> {
    const { store, conv, name } = this.d;
    store.enqueue({ id: `reply:${name}:${reply.id}`, clot: name, text: replyText(reply.from, reply.text), receivedAt: this.d.now().getTime(), kind: "reply", outsider: reply.outsider, handoffId: reply.parent });
    await conv.post(name, reply.text, { kind: "note", data: handoffData(reply.from, name, "from", "report") }).catch(() => undefined);
    this.kick();
  }

  /** Starts draining, so a row the daemon stored for this Clot runs. Does nothing while a drain is active: it picks the row up. */
  kick(): void {
    void this.drain().catch((error) => console.error(`[${this.d.name}]`, error));
  }

  private async turnEnded(outsider = false): Promise<void> {
    await this.d.onTurnEnd?.(this.d.name, { outsider }).catch((error) => console.error(`[${this.d.name}] after-turn hook failed:`, error));
  }

  /** Works through pending messages one at a time. Only one drain runs; a call made while one is active does nothing. */
  private async drain(): Promise<void> {
    const { store, name } = this.d;
    if (this.draining || this.holdDrain) return;
    this.draining = true;
    try {
      while (true) {
        // A rewind holds the drain once the turn it stopped is over; what is pending goes on when it is done.
        if (this.holdDrain) return;
        const job = this.between.shift();
        if (job) {
          await job();
          continue;
        }
        if (this.d.held?.()) return;
        const paused = store.getClot(name)!.pausedUntil;
        if (paused !== null && paused * 1000 > this.d.now().getTime()) return;
        // A session being replaced runs nothing but its handoff: what is waiting is for its successor.
        if (this.handingOff()) {
          if ((await this.handoffs.drive()) === "stopped") return;
          continue;
        }
        // Looked at between turns, so a running turn ends first and what is waiting runs in the new session.
        const spent = this.usageRolloverDue();
        if (spent !== undefined) {
          this.rolloverForUsage(spent);
          continue;
        }
        const plan = planDrain(store.pendingRows(name), this.gateState().holds !== null);
        for (const id of plan.markGated) store.setGated(id, true);
        for (const id of plan.ungate ?? []) store.setGated(id, false);
        if (plan.digest) {
          // The gate has lifted: what waited is looked into together, in turns of at most ten, one after the other.
          for (const chunk of plan.digest) {
            if (this.holdDrain) return;
            if (!(await this.process(store.makeDigest(name, chunk)))) return;
            // The session filled up: the chunks left go to its successor, in the same order.
            if (this.handingOff()) break;
          }
          continue;
        }
        if (!plan.run) return;
        const keepGoing = await this.process(plan.run);
        if (!keepGoing) return;
      }
    } finally {
      this.draining = false;
    }
  }

  /** The five-hour window this Clot has yet to start a fresh session for: each is acted on once. */
  private usageRolloverDue(): number | undefined {
    const resetsAt = this.d.usageRollover?.();
    const done = Number(this.d.store.getState(`usage-rollover:${this.d.name}`) ?? 0);
    return resetsAt !== undefined && this.d.now().getTime() >= done ? resetsAt : undefined;
  }

  /**
   * Starts a fresh session because the five-hour window is nearly used up: its reset is usually further off than the
   * prompt cache lives, and reading a long session again uncached costs far more than starting from a recap. Workers are
   * neither waited for nor stopped: how each ends reaches the new session. A session that has not run has nothing to
   * leave behind.
   */
  private rolloverForUsage(resetsAt: number): void {
    const { store, name } = this.d;
    if (store.activeSession(name)!.started) this.startHandoff("usage", { summary: true, usageReset: resetsAt });
    else store.setState(`usage-rollover:${name}`, String(resetsAt));
  }

  /** A full context calls for a new session; a usage window nearly used up at the same moment is the cause instead. */
  private rollOver(outsider: boolean): void {
    const spent = this.usageRolloverDue();
    this.startHandoff(spent === undefined ? "context" : "usage", { summary: true, outsider, ...(spent === undefined ? {} : { usageReset: spent }) });
  }

  /** Records that the session is to be replaced, or takes up the handoff its failed recap parked. */
  private startHandoff(cause: HandoffCause, o: { summary: boolean; closeRowId?: string; usageReset?: number; outsider?: boolean }): void {
    const { store, name } = this.d;
    if (store.audit.retry(name, { cause, summary: o.summary, closeRowId: o.closeRowId, usageReset: o.usageReset })) return;
    store.audit.begin({ clot: name, cause, summary: o.summary, outsider: o.outsider ?? false, closeRowId: o.closeRowId, usageReset: o.usageReset, successorId: this.d.newId(), now: this.d.now().getTime() });
  }

  private handoffHost(): HandoffHost {
    const { name } = this.d;
    return {
      clot: name,
      store: this.d.store,
      now: () => this.d.now().getTime(),
      paused: () => {
        const until = this.d.store.getClot(name)!.pausedUntil;
        return until !== null && until * 1000 > this.d.now().getTime();
      },
      held: () => this.holdDrain,
      post: async (text, o) => void (await this.d.conv.post(name, text, { kind: "note", ...o })),
      // A recap that follows an audit is confined as it was, with nothing to call at all.
      recap: (h, notice, extra) => this.writeRecap(h.cause, notice, extra, this.d.audit !== undefined && h.cause !== "usage"),
      limited: async (resetsAt) => {
        this.d.onLimit?.(resetsAt);
        await this.pause(resetsAt);
      },
      replaced: async () => void (await this.d.onSessionClosed?.(name).catch((error) => console.error(`[${name}] the after-rollover hook failed:`, error))),
      audit: this.auditSupport(),
      discussion: (h) => this.nextDiscussion(h),
      closeWindow: () => {
        for (const row of this.d.store.pendingRows(name)) if (this.discussionOfRow(row.id)) this.queueDiscussion(row.id);
      },
      sleep: (ms) =>
        new Promise<void>((resolve) => {
          this.waker = resolve;
          this.d.schedule(ms, resolve);
        }),
      wake: () => this.wake(),
    };
  }

  private async runInstant(id: string, command: InstantCommand): Promise<void> {
    const { store, conv, name } = this.d;
    const say = (text: string) => conv.post(name, text, { kind: "note" });
    if (command.kind === "memory" && command.undo && this.d.memory !== undefined) {
      // Marked as being carried out until the undo has recorded what it did, so that a stop leaves it to run again.
      store.setInboxStatus(id, "command");
      const reply = await this.d.memory.undo(id);
      // Under the command's own ID: said once, however often it runs.
      await conv.post(name, reply, { id: `memory-undo:${id}`, kind: "note" });
      store.setInboxStatus(id, "done");
      return;
    }
    store.setInboxStatus(id, "done");
    if (command.kind === "rules") {
      const rules = this.d.rules;
      await say(rules === undefined ? "The rulebook is not available." : command.undo ? rules.undo(name) : rules.list(name));
    } else if (command.kind === "permissions") {
      const permissions = this.d.permissions;
      await say(permissions === undefined ? "Permission rules are not available." : command.undo ? await permissions.undo(name) : permissions.list(name));
    } else if (command.kind === "memory") {
      const memory = this.d.memory;
      await say(memory === undefined ? "Global memory is not available." : memory.list(name));
    } else if (command.kind === "spend") {
      const spend = this.d.spend;
      await say(spend === undefined ? "Spend is not tracked here." : await spend.report(name));
    } else if (command.kind === "calendar") {
      const calendar = this.d.calendar;
      await say(calendar === undefined ? "No calendar is set up here." : await calendar.undo(name));
    } else if (command.kind === "composio") {
      const composio = this.d.composio;
      await say(composio === undefined ? "No Composio account is configured." : "reconnect" in command ? await composio.reconnect(command.reconnect) : await composio.undo(name));
    } else {
      await say(`I don't know \`/${command.name}\` used that way. ${COMMAND_USAGE}`);
    }
  }

  /** Handles one pending message. Returns false when draining must stop (the Clot is now paused). */
  private async process(row: InboxRow): Promise<boolean> {
    const { store, conv, name } = this.d;
    const session = store.activeSession(name)!;

    // An event or a worker's report is data: text in it that looks like a command is not one.
    const isEvent = row.kind === "event";
    const command: Command = row.kind !== "message" ? { kind: "none" } : this.commandOf(row.id, row.text);
    const instant = instantCommand(command);
    if (instant) {
      await this.runInstant(row.id, instant);
      return true;
    }
    if (command.kind === "close") {
      if (session.started) {
        // The handoff owns the command from here, and the drain takes it through.
        this.startHandoff("user", { summary: command.summary, closeRowId: row.id });
        return true;
      }
      if (!command.summary && session.seed !== null) {
        // A new session that still carries an unused recap: drop the recap in place.
        store.clearSeed(session.id);
        store.clearNotes(name);
        await conv.post(name, "Recap discarded. This session now starts from scratch.", { kind: "note" });
      } else {
        await conv.post(name, "This session is already fresh; there is nothing to close.", { kind: "note" });
      }
      store.setInboxStatus(row.id, "done");
      return true;
    }

    this.stopRequested = false;
    this.turnNotStarted = false;
    this.liveRow = row;
    this.lastRow = row.id;
    conv.setState(name, "working");
    // Between turns, so the daemon never writes in the memory folder while the Clot may be writing there too.
    this.preparing = this.d.beforeTurn?.(name).catch((error) => console.error(`[${name}] syncing global memories failed:`, error));
    await this.preparing;
    if (this.d.memoryReady !== undefined && !(await this.d.memoryReady(name))) return this.holdForMemory();
    this.memoryHeld = false;
    let result: TurnResult;
    try {
      result = row.kind === "digest" ? await this.runDigestTurn(row, session) : isEvent ? await this.runEventTurn(row, session) : row.kind === "worker" || row.kind === "choice" || row.kind === "handover" || row.kind === "reply" ? await this.runWorkerTurn(row, session) : await this.runTurn(row, session, command);
    } finally {
      this.live = undefined;
      this.liveRow = undefined;
      this.liveContext = undefined;
    }
    this.ran(session.id, result.totalCostUsd);
    const stopped = this.stopRequested;
    const notStarted = this.turnNotStarted;
    this.stopRequested = false;
    this.turnNotStarted = false;
    await this.posts;
    // Whatever widget is still unsettled settles now, so none stays a skeleton when its turn ended some other way.
    await this.widgets?.finish().catch((error) => console.error(`[${name}] settling the turn's widgets failed:`, error));
    this.widgets = undefined;
    this.touch(result);
    const ran = this.chosen;
    this.chosen = undefined;
    if (!notStarted) this.measured(session.id, result, result.answeredBy ? this.choiceOf(result.answeredBy, session) : ran);
    await this.bookMain(session.id, result.totalCostUsd, "the turn's");
    if (result.activity && result.activity.files.length + result.activity.commands.length > 0) {
      await conv.postActivity(name, result.activity).catch(() => undefined);
    }
    await this.turnEnded(row.outsider);
    // The notes this turn was given have been read, unless it failed. One that arrived meanwhile waits for the next turn.
    if (result.ok && this.liveNotes > 0) store.clearNotes(name, this.liveNotes);
    this.liveNotes = 0;
    if (result.ok && this.liveRoster) this.roster?.markTold({ id: this.liveRoster.session }, this.liveRoster.told);
    this.liveRoster = undefined;

    // The session exists on disk once any model response has come back.
    if (result.ok || result.contextPercent > 0) store.markSessionStarted(session.id);
    if ((result.interrupted || result.missing) && !stopped) return this.again(result.missing === true);
    // What was pushed into the turn and never reached the session waits for the next one.
    const lost = new Set(result.undelivered ?? []);
    if (lost.size > 0) for (const id of store.runningInputs(name)) if (id !== row.id && lost.has(promptIdOf(id))) store.setInboxStatus(id, "pending");
    store.setInterrupted(session.id, false);
    // What the input was told of memory is done with only when the input was: both in one. So is the handoff it calls for,
    // which a stop must not lose once the input is recorded as done.
    const full = result.ok && !stopped && !result.limit && result.contextPercent >= this.d.rolloverPercent;
    store.inTransaction(() => {
      store.finishRunning(name);
      if (result.ok && !stopped) store.improvements.ack(row.id);
      else store.improvements.release(row.id);
      if (full) this.rollOver(row.outsider);
    });

    if (stopped) {
      // The user ended this turn: not a failure, nothing is retried, and the next prompt says the turn was cut off.
      store.setInterrupted(session.id, notStarted ? session.interrupted : true);
      conv.setState(name, "idle");
      // Text that was still being streamed when the turn ended stays in the chat, as far as it got.
      for (const [id, text] of this.streamed) if (text.trim() !== "") await conv.post(name, text, { id }).catch(() => undefined);
      this.streams.clear();
      this.streamed.clear();
      // A rewind takes the turn's place in the chat away with it: it leaves no note.
      if (!this.rewinding) await conv.post(name, "Stopped.", { kind: "note" }).catch(() => undefined);
      return true;
    }

    if (!result.ok && !result.limit) {
      conv.setState(name, "failed", "Something went wrong. Send a message to try again.");
      await conv.post(
        name,
        row.kind === "digest"
          ? `Something went wrong while looking into these events: ${store.digestEvents(row.eventId ?? "").map((event) => event.id).join(", ")}. Ask me about any of them to try again.`
          : isEvent
            ? "Something went wrong while looking into that event. Ask me about it to try again."
            : row.kind === "worker"
              ? "Something went wrong while reading a worker's report. Ask me about the worker to try again."
              : row.kind === "choice"
                ? "Something went wrong while going on with my pick. Answer the choice here to try again."
                : row.kind === "handover"
                  ? "Something went wrong while looking into the task another Clot handed over. Ask me about it to try again."
                  : row.kind === "reply"
                    ? "Something went wrong while reading another Clot's report. Ask me about it to try again."
                    : "Something went wrong with that. Send your message again to retry.",
        { kind: "note" },
      );
      await this.reportBack(row, true);
      return true;
    }
    conv.setState(name, "idle");

    if (result.limit) {
      store.setInterrupted(session.id, true, row.kind, row.eventId, row.outsider, row.handoffId);
      // The limit is the account's: the workers wait for the same reset.
      this.d.onLimit?.(result.limit.resetsAt);
      return (await this.pause(result.limit.resetsAt)) === "resumed";
    }

    await this.reportBack(row, false);
    return true;
  }

  /**
   * The runner's outage cut the turn off, or kept it from starting, or its session is gone: the input runs again when it can, and nothing
   * is posted as a failure. A session that is gone gives way to a new one that starts from the chat's last messages.
   */
  private async again(gone: boolean): Promise<boolean> {
    const { store, conv, name } = this.d;
    store.requeueRunning(name);
    if (this.lastRow !== undefined) store.improvements.release(this.lastRow);
    this.streams.clear();
    this.streamed.clear();
    conv.setState(name, "idle");
    if (gone) await this.startAfresh("The record of my session was lost, so I'm starting a new one from our last messages. My files and memory are as they were.");
    return true;
  }

  /** A new session in the stead of one that cannot be gone on with, which starts from the chat's last messages. */
  private async startAfresh(note: string): Promise<void> {
    const { store, conv, name } = this.d;
    store.createSession({ id: this.d.newId(), clot: name, seed: this.lastMessages(), seedReason: "lost" });
    await conv.post(name, note, { kind: "note" }).catch(() => undefined);
  }

  /** The chat's last 30 messages, cut to what a session is given in the stead of a recap. */
  private lastMessages(): string | null {
    // Of all of them: a long row of messages that wait would leave none of a shorter look.
    const said = this.d.store.conversation.fromSeq(this.d.name, 0).filter((m) => (m.kind === "user" && this.d.store.inboxStatus(m.id) !== "pending") || m.kind === "clot").slice(-30);
    const lines = said.map((m) => `${m.kind === "user" ? "User" : "You"}: ${m.text.trim()}`).join("\n\n");
    return lines === "" ? null : lines.slice(-LOST_SEED);
  }

  /** Where the recap for the other engine is kept. Anything that runs in the session removes it. */
  private get moveKey(): string {
    return `engine:recap:${this.d.name}`;
  }

  /** The recap for the other engine, when this session has one that still counts. */
  private moveRecap(sessionId: string): { recap: string; notesUpTo: number } | undefined {
    const kept = JSON.parse(this.d.store.getState(this.moveKey) ?? "null") as { session: string; recap: string; notesUpTo: number } | null;
    return kept?.session === sessionId ? kept : undefined;
  }

  /** How often this session failed to write one. Kept apart from the recap: a turn in between does not make it start over. */
  private moveFailures(sessionId: string): number {
    const [session, count] = (this.d.store.getState(`engine:recap-failed:${this.d.name}`) ?? "").split(" ");
    return session === sessionId ? Number(count) : 0;
  }

  /**
   * Gets this Clot ready to move to the other engine, between its turns: a handoff that is under way is finished, and its session writes
   * a recap, unless the one it wrote still counts. It goes on as it was until `move`.
   */
  prepareMove(to: EngineName): Promise<MoveRecap> {
    const { store, name } = this.d;
    // One that is still being made has no session yet: there is nothing of it to sum up or to replace.
    if (this.retired || !store.activeSession(name)) return Promise.resolve("ready");
    return new Promise((resolve) => {
      this.between.push(async () => resolve(this.retired ? "ready" : await this.writeMoveRecap(to).catch((error): MoveRecap => {
        console.error(`[${name}] the recap for the other engine failed:`, error);
        return this.moveFailed(store.activeSession(name)!.id);
      })));
      this.kick();
    });
  }

  private moveFailed(sessionId: string): MoveRecap {
    const count = this.moveFailures(sessionId) + 1;
    this.d.store.setState(`engine:recap-failed:${this.d.name}`, `${sessionId} ${count}`);
    return count >= MOVE_TRIES ? "ready" : "failed";
  }

  private async writeMoveRecap(to: EngineName): Promise<MoveRecap> {
    const { store, name } = this.d;
    const limit = (): { resetsAt: number } | undefined => {
      const until = store.getClot(name)!.pausedUntil;
      return until !== null && until * 1000 > this.d.now().getTime() ? { resetsAt: until } : undefined;
    };
    if (this.handingOff() && (await this.handoffs.drive()) === "stopped") return limit() ?? "again";
    const session = store.activeSession(name)!;
    if (!session.started || this.moveRecap(session.id) || this.moveFailures(session.id) >= MOVE_TRIES) return "ready";
    const limited = limit();
    if (limited) return limited;
    // One that is written again, because something ran after it, is not announced again.
    const told = `engine:recap-told:${name}`;
    const first = store.getState(told) !== session.id;
    store.setState(told, session.id);
    const written = await this.writeRecap("engine", first ? ENGINE_TEXT[to].notice : undefined, undefined, this.d.audit !== undefined);
    if (written.kind === "limited") {
      this.d.onLimit?.(written.resetsAt);
      await this.pause(written.resetsAt);
      return { resetsAt: written.resetsAt };
    }
    if (written.kind === "failed") return this.moveFailed(session.id);
    store.setState(this.moveKey, JSON.stringify({ session: session.id, recap: written.recap, notesUpTo: written.notesUpTo }));
    return "ready";
  }

  /** Replaces the session by one for the other engine. Called with the queue held, after `prepareMove`, in the transaction of the switch. */
  move(): void {
    const { store, name } = this.d;
    const old = store.activeSession(name);
    if (!old) return;
    // One that has not run yet starts on the other engine as it would have here.
    if (old.started) {
      const kept = this.moveRecap(old.id);
      if (kept && kept.notesUpTo > 0) store.clearNotes(name, kept.notesUpTo);
      const id = this.d.newId();
      store.createSession({ id, clot: name, ...(kept ? { seed: kept.recap, seedReason: "engine" } : { seed: this.lastMessages(), seedReason: "lost" }) });
      store.audit.drop(old.id);
      store.setState(`engine:intro:${name}`, id);
    }
    this.forgetMove();
  }

  /** Drops what was written down for a move. */
  forgetMove(): void {
    for (const key of [this.moveKey, `engine:recap-failed:${this.d.name}`, `engine:recap-told:${this.d.name}`]) this.d.store.deleteState(key);
  }

  /** The move did not happen: a chat that was told of it is told that too. */
  async stay(to: EngineName): Promise<void> {
    const { store, conv, name } = this.d;
    const told = store.getState(`engine:recap-told:${name}`) !== undefined;
    this.forgetMove();
    if (told) await conv.post(name, ENGINE_TEXT[to].stays, { kind: "note" });
  }

  /** Posts the first note of the session a move made, once, also after a stop between the two. */
  async introduceMove(): Promise<void> {
    const { store, conv, name } = this.d;
    const id = store.getState(`engine:intro:${name}`);
    if (id === undefined) return;
    const session = store.activeSession(name);
    if (session?.id === id && !store.conversation.get(`engine-intro:${id}`)) {
      const recap = session.seedReason === "engine";
      const text = recap ? `${ENGINE_TEXT[this.d.onEngine?.() ? "opencode" : "claude-code"].intro}\n\n${session.seed}` : NOT_SUMMED_UP;
      const posted = await conv.post(name, text, { kind: "note", id: `engine-intro:${id}`, ...(recap ? { recap } : {}) }).then(() => true, () => false);
      if (!posted) return;
      await this.d.onSessionClosed?.(name).catch((error) => console.error(`[${name}] the after-rollover hook failed:`, error));
    }
    store.deleteState(`engine:intro:${name}`);
  }

  /** The daemon is done with this object: whoever waits for it goes on. */
  retire(): void {
    this.retired = true;
    for (const job of this.between.splice(0)) void job();
  }

  /** Leaves the input waiting while this Clot's memory cannot be brought up to date, says so once, and tries again later. */
  private async holdForMemory(): Promise<boolean> {
    const { conv, name } = this.d;
    this.liveRow = undefined;
    this.stopRequested = false;
    conv.setState(name, "failed", "Memory could not be updated. Trying again shortly.");
    if (!this.memoryHeld) {
      this.memoryHeld = true;
      await conv.post(name, "I can't update my memory right now, so I'm not starting on this yet. Your message is kept, and I'll try again shortly.", { kind: "note" }).catch(() => undefined);
    }
    this.d.schedule(MEMORY_RETRY_MS, () => this.kick());
    return false;
  }

  /**
   * Pauses until the usage limit resets and tells the user. Returns "resumed"
   * when the reset came while the notice was being posted, in which case the
   * caller carries on draining.
   */
  private async pause(resetsAt: number): Promise<"paused" | "resumed"> {
    const { store, conv, name } = this.d;
    store.setPausedUntil(name, resetsAt);
    // Scheduled before the notice: a failed post must not leave the Clot paused with no wake-up.
    this.scheduleResume(resetsAt);
    conv.setState(name, "paused", "usage limit");
    const time = new Intl.DateTimeFormat("en-GB", { timeZone: this.d.timeZone, hour: "2-digit", minute: "2-digit" }).format(new Date(resetsAt * 1000));
    await conv.post(name, `Paused: usage limit reached. I'll resume at ${time}.`, { kind: "note" }).catch(() => undefined);
    // The timer skips its wake-up while a drain is active, which this one is. If it fired during the post, take the wake-up here.
    if (store.getClot(name)!.pausedUntil !== null) return "paused";
    this.queueContinuation(resetsAt);
    return "resumed";
  }

  /**
   * After a reset: if a turn was cut off and nothing is waiting (a digest is queued either way), queue a prompt that tells the session to carry on.
   * It is queued as what the cut-off turn was, so an investigation is picked up again under the lock.
   */
  private queueContinuation(resetsAt: number): void {
    const { store, name } = this.d;
    const session = store.activeSession(name)!;
    // A cut-off digest is always picked up again: its events are no longer waiting rows, so nothing else would look at them.
    if (!session.interrupted || (session.interruptedKind !== "digest" && this.nextRunnable())) return;
    store.enqueue({ id: `resume-${resetsAt}`, clot: name, text: CONTINUE_TEXT, receivedAt: this.d.now().getTime(), kind: session.interruptedKind, eventId: session.interruptedEvent, outsider: session.interruptedOutsider, handoffId: session.interruptedHandoff });
  }

  /** What a main-session turn does with what the session writes: streamed text, final text and tool calls. */
  private turnHooks(): { onText: (text: string, key?: string) => void; onTextDelta: (key: string, delta: string) => void; onToolUse: (block: { name: string; input: unknown }) => void; onStop?: (info: { lastMessage?: string }) => Promise<string | undefined> } {
    const w = this.d.widgets;
    this.turnTexts = new Set();
    this.streams.clear();
    this.streamed.clear();
    this.widgets = w
      ? new TurnWidgets({ clot: this.d.name, check: w.check, ops: this.d.conv, snapshot: (path, kind) => w.snapshot(this.d.name, path, kind), note: (text) => this.d.store.addNote(this.d.name, text), log: (text) => console.log(text) })
      : undefined;
    return {
      onText: this.sayIn(),
      ...(w ? { onStop: (info: { lastMessage?: string }) => this.onStop(info) } : {}),
      onTextDelta: (key, delta) => {
        // A widget being written again is not shown as it is written.
        if (this.widgets?.rewriting) return;
        let id = this.streams.get(key);
        if (id === undefined) {
          id = this.d.runner.stableKeys ? textId(key) : this.d.newId();
          this.streams.set(key, id);
        }
        this.streamed.set(id, (this.streamed.get(id) ?? "") + delta);
        this.d.conv.delta(this.d.name, id, delta);
      },
      onToolUse: (block) => this.d.conv.activityLine(this.d.name, activityLine(block)),
    };
  }

  /**
   * Whether an inbox row is a chat message the user typed (see `TurnRequest.typed`). The daemon's own rows of the same kind (a reply
   * to an ask, a continuation) have no user message of their ID, and a widget's or Clapboard's submit is marked as composed.
   */
  private typed(id: string): boolean {
    const message = this.d.store.conversation.get(id);
    return message?.kind === "user" && message.data?.composed !== true;
  }

  /** The images stored with a message, in the form the runner takes. */
  private imagesOf(messageId: string): { mediaType: string; data: string }[] {
    return this.d.store.conversation.imagesOf(messageId).map((image) => ({ mediaType: image.mediaType, data: image.data.toString("base64") }));
  }

  /**
   * Runs an event as a turn of its own.
   */
  private async runEventTurn(row: InboxRow, session: SessionRow): Promise<TurnResult> {
    const { store, name } = this.d;
    // The event this turn is for. A turn that picks up a cut-off investigation is for the same one.
    const event = row.eventId === null ? undefined : store.getEvent(row.eventId);
    const standing = event === undefined ? [] : (this.d.standingFor?.(name, event) ?? []);
    store.setInboxStatus(row.id, "running");
    this.liveKind = "event";
    this.live = this.begin({
      ...(session.started ? { resume: session.id } : { newSessionId: session.id }),
      prompt: buildPrompt({
        text: row.text,
        ...this.shared(session, row),
        event: true,
        outsider: row.outsider,
        standing: standing.map((match) => ({ name: match.rule.name, text: match.filled })),
        // Not for a task handed over, which another Clot judged, nor for a turn that picks up one already told of it.
        ...(event?.judged && event.triageMessage !== null && row.handoffId === null && !row.id.startsWith("resume-") ? { judged: event.triageMessage } : {}),
      }),
      role: "main",
      ...this.nextOn(session),
      tools: this.d.makeTools?.({ clot: name, kind: "event", turnId: randomUUID(), event, outsider: row.outsider, ...this.handoffContext(row) }),
      roster: this.rosterPrompt(session),
      onRead: this.reads(session, row),
      ...this.turnHooks(),
    });
    return this.live.done;
  }

  /**
   * Runs the events that waited behind a gate as one turn of their own, under the lock. A digest an
   * outsider's event is in is an outsider's turn. One cut off by the usage limit is told to carry on, not
   * sent the events again; its events are loaded for the tools.
   */
  private async runDigestTurn(row: InboxRow, session: SessionRow): Promise<TurnResult> {
    const { store, name } = this.d;
    const events = store.digestEvents(row.eventId ?? "");
    const entries: DigestEntry[] = events.map((event) => ({ event, message: event.triageMessage, standing: (this.d.standingFor?.(name, event) ?? []).map((match) => ({ name: match.rule.name, text: match.filled })) }));
    store.setInboxStatus(row.id, "running");
    this.liveKind = "event";
    this.live = this.begin({
      ...(session.started ? { resume: session.id } : { newSessionId: session.id }),
      // Told to carry on only in the session that was cut off. A session that never ran (a `/close` came in between) gets the events in full.
      prompt: buildPrompt({ text: row.id.startsWith("resume-") && session.started ? CONTINUE_TEXT : digestText(entries, this.d.timeZone), ...this.shared(session, row), event: true, outsider: row.outsider }),
      role: "main",
      ...this.nextOn(session),
      tools: this.d.makeTools?.({ clot: name, kind: "event", turnId: randomUUID(), digest: events, outsider: row.outsider }),
      roster: this.rosterPrompt(session),
      onRead: this.reads(session, row),
      ...this.turnHooks(),
    });
    return this.live.done;
  }

  /**
   * Runs a worker's report, question or failure as a turn of its own. It carries none of the user's authority: a report can quote outside text. A choice the
   * user did not answer in time runs the same way.
   */
  private runWorkerTurn(row: InboxRow, session: SessionRow): Promise<TurnResult> {
    const { store, name } = this.d;
    store.setInboxStatus(row.id, "running");
    this.liveKind = "worker";
    this.live = this.begin({
      ...(session.started ? { resume: session.id } : { newSessionId: session.id }),
      prompt: buildPrompt({ text: row.text, ...this.shared(session, row) }),
      role: "main",
      ...this.nextOn(session),
      tools: this.d.makeTools?.({ clot: name, kind: "worker", turnId: randomUUID(), outsider: row.outsider, ...(row.kind === "choice" ? { fromTimeout: true } : {}), ...this.handoffContext(row) }),
      roster: this.rosterPrompt(session),
      onRead: this.reads(session, row),
      ...this.turnHooks(),
    });
    return this.live.done;
  }

  /** What a turn knows of the hand-over its row is for: work handed over, or a report on it, is not handed on, and what the turn says goes back. */
  private handoffContext(row: InboxRow): Pick<TurnContext, "handoff" | "fromHandover"> {
    return { ...(row.handoffId === null ? {} : { handoff: row.handoffId }), ...(row.handoffId !== null || row.kind === "handover" || row.kind === "reply" ? { fromHandover: true } : {}) };
  }

  /** The last thing the turn wrote, once it has ended, goes back to the Clot that handed the work over: so does the failure of a turn that wrote nothing. */
  private async reportBack(row: InboxRow, failed: boolean): Promise<void> {
    if (row.handoffId === null || this.d.reportHandoff === undefined) return;
    const last = [...this.turnTexts].filter((text) => text !== "").pop();
    const text = failed ? "Something went wrong while looking into this, so it is not done." : last;
    if (text !== undefined) await this.d.reportHandoff(row.handoffId, text, row.outsider);
  }

  private workerLines(): string[] {
    return this.d.workerLines?.(this.d.name) ?? [];
  }

  /** Pauses this Clot until the usage limit resets, telling the user in its chat. For a limit a worker hit. */
  async pauseFor(resetsAt: number): Promise<void> {
    const session = this.d.store.activeSession(this.d.name);
    if (!session) return;
    const paused = this.d.store.getClot(this.d.name)!.pausedUntil;
    if (paused !== null && paused >= resetsAt) return;
    await this.pause(resetsAt);
  }

  /** The daemon's notes for the turn that is about to start, remembered so that they are cleared when it has read them. */
  private takeNotes(): string[] {
    const notes = this.d.store.notes(this.d.name);
    this.liveNotes = notes.at(-1)?.seq ?? 0;
    return notes.map((note) => note.text);
  }

  /** What this session's system prompt says of the Clots. Only the turn that creates the session sets its prompt; later turns send the same text, which Claude Code ignores on a resume. */
  private rosterPrompt(session: SessionRow): string | undefined {
    return this.roster?.prompt(session);
  }

  /** A note for the turn that is about to start when the Clots changed after the session's prompt was written; recorded as given once the turn has read it. */
  private rosterNote(session: SessionRow): string[] {
    const note = this.roster?.note(session);
    this.liveRoster = note === undefined ? undefined : { session: session.id, told: note.told };
    return note === undefined ? [] : [note.text];
  }

  /**
   * What to do with each piece of text the Clot writes during a turn: remember it and post it, in order. A text
   * that was streamed is stored under the ID its deltas were sent with, which finishes it.
   */
  private sayIn(): (text: string, key?: string) => void {
    return (text, key) => {
      this.turnTexts.add(text.trim());
      // A runner whose keys last says the same text under the same ID after a restart: the chat has it once.
      const id = key === undefined ? undefined : (this.streams.get(key) ?? (this.d.runner.stableKeys ? textId(key) : undefined));
      if (key !== undefined) this.streams.delete(key);
      if (id !== undefined) this.streamed.delete(id);
      const widgets = this.widgets;
      // A turn sent back to write a widget again: what it writes goes into the message the widget is in, not to the chat.
      if (widgets?.rewriting) {
        this.posts = this.posts.then(() => widgets.onRewriteText(text)).catch((error) => console.error(`[${this.d.name}] putting a widget back failed:`, error));
        return;
      }
      this.posts = this.posts
        .then(() => this.d.conv.post(this.d.name, text, { id, widgets: widgets !== undefined }))
        .then((messageId) => widgets?.remember(messageId))
        .catch(() => undefined);
    };
  }

  /** Waits (a second or two at most) until the running turn's last reply has reached `sayIn`, then until everything it wrote is posted. */
  private async settled(last?: string): Promise<void> {
    const want = last?.trim();
    for (let waited = 0; want && !this.turnTexts.has(want) && waited < 2000; waited += 25) await new Promise((r) => setTimeout(r, 25));
    await this.posts;
  }

  /** What the main turn's Stop hook says: the widgets are checked, and the turn is sent back when one must be written again. */
  private async onStop(info: { lastMessage?: string }): Promise<string | undefined> {
    const widgets = this.widgets;
    if (!widgets) return undefined;
    await this.settled(info.lastMessage);
    return widgets.onStop();
  }

  /** Runs a turn for the user's message to its end. */
  private async runTurn(row: InboxRow, session: SessionRow, command: Command): Promise<TurnResult> {
    const { store, name } = this.d;
    const text = row.text;
    store.setInboxStatus(row.id, "running");
    // A message about a card of the session before, taken up now, says which card it meant.
    const about = this.discussionOfRow(row.id);
    if (about) this.markDiscussion(row.id, about.status === "sent" ? "queued" : about.status);
    // Apart from the user's words: it can quote a stranger, and only theirs may name a file to be read.
    const before = [promptContext(this.shared(session, row)), about ? carriedDiscussionNote({ id: about.proposal, title: about.title }) : ""].filter((part) => part !== "").join("\n\n");

    this.liveKind = "chat";
    // The user's own words: the one text a write the Clot asks for may be judged against.
    const context: TurnContext = { clot: name, kind: "chat", turnId: randomUUID(), outsider: row.outsider, userText: text, ...(this.typed(row.id) ? { typedText: text } : {}) };
    this.liveContext = context;
    const images = this.imagesOf(row.id);
    this.live = this.begin({
      ...(session.started ? { resume: session.id } : { newSessionId: session.id }),
      prompt: text,
      ...(before === "" ? {} : { context: before }),
      promptId: promptIdOf(row.id),
      typed: this.typed(row.id),
      ...(images.length === 0 ? {} : { images }),
      role: "main",
      ...this.nextOn(session),
      tools: this.d.makeTools?.(context),
      roster: this.rosterPrompt(session),
      onRead: this.reads(session, row),
      ...this.turnHooks(),
    });
    return this.live.done;
  }

  private scheduleResume(resetsAt: number): void {
    const { store, conv, name } = this.d;
    const delay = Math.max(0, resetsAt * 1000 - this.d.now().getTime());
    this.d.schedule(delay, () => {
      store.setPausedUntil(name, null);
      conv.setState(name, "idle");
      this.d.onResume?.(name);
      // A drain is active: either a message that arrived after the reset has already resumed
      // the session, or pause() is still posting its notice and will see the pause was lifted.
      if (this.draining) return;
      this.queueContinuation(resetsAt);
      void this.drain();
    });
  }

  /** Ends the wait of a handoff that is sleeping, which looks again at what it waits for. */
  private wake(): void {
    const wake = this.waker;
    this.waker = undefined;
    wake?.();
  }

  /** A comment about a card is its words and nothing else: `/memory undo` in one is not that command. */
  private commandOf(id: string, text: string): Command {
    return this.discussionOfRow(id) ? { kind: "none" } : parseCommand(text);
  }

  private discussionOfRow(id: string): Discussion | undefined {
    const message = this.d.store.conversation.get(id);
    return message ? discussionOf(message) : undefined;
  }

  private markDiscussion(id: string, status: Discussion["status"]): void {
    const message = this.d.store.conversation.get(id);
    const about = message && discussionOf(message);
    if (about && about.status !== status) this.d.conv.setData(this.d.name, id, { ...message.data, discuss: { ...about, status } })();
  }

  /** Leaves a message about a card for the successor, with the card as it was. */
  private queueDiscussion(id: string): void {
    if (this.d.store.inboxStatus(id) === "discussing") this.d.store.setInboxStatus(id, "pending");
    this.markDiscussion(id, "queued");
  }

  /** Whether a message can still be taken up: its card is this Clot's, unchanged since, and waits for an answer. */
  private discussable(about: Discussion): boolean {
    const p = this.d.store.improvements.latest(about.proposal);
    return p !== undefined && p.clot === this.d.name && p.revision === about.revision && p.decision === "pending";
  }

  private nextDiscussion(h: SessionHandoff): InboxRow | undefined {
    for (const row of this.d.store.pendingRows(this.d.name)) {
      const about = row.kind === "message" ? this.discussionOfRow(row.id) : undefined;
      if (!about || about.status === "queued") continue;
      // Only a card of this window's batch: one left from an earlier session waits for the successor.
      if (h.batch.includes(about.proposal) && this.discussable(about)) return row;
      this.queueDiscussion(row.id);
    }
    return undefined;
  }

  private auditSupport(): HandoffAudit | undefined {
    const support = this.d.audit;
    if (!support) return undefined;
    return {
      plan: (h, attempt) => this.planAudit(support, h, attempt),
      release: (sessionId) => support.inventory.release(sessionId),
      writing: (h) => support.improvements.writing(this.d.store.improvements.ofSession(h.sessionId, h.generation).map((p) => p.id)),
      ended: () => {
        this.auditing = false;
        this.stopRequested = false;
      },
      discuss: (h, row) => this.discuss(support, h, row),
      outcomes: (h) => this.outcomes(support, h),
    };
  }

  /** Brings what a session reads up to date, as before any turn. */
  private async upToDate(): Promise<void> {
    const { name } = this.d;
    this.preparing = this.d.beforeTurn?.(name).catch((error) => console.error(`[${name}] syncing global memories failed:`, error));
    await this.preparing;
    if (this.d.memoryReady !== undefined && !(await this.d.memoryReady(name))) throw new Error("its memory could not be brought up to date");
  }

  /** The project's guidance for the weekly review; nothing when GitHub does not answer in time, and the rest of the review goes on. */
  private async discover(support: AuditSupport): Promise<ProjectScan | undefined> {
    if (!support.projects) return undefined;
    const { name } = this.d;
    const stop = new AbortController();
    const late = new Promise<undefined>((resolve) => {
      this.d.schedule(DISCOVERY_MS, () => {
        stop.abort();
        resolve(undefined);
      });
    });
    const scan = support.projects.scan(name, stop.signal).catch((error) => {
      if (!stop.signal.aborted) console.error(`[${name}] reading the project for the review failed:`, error instanceof Error ? error.name : "unknown");
      return undefined;
    });
    // Whatever arrives after that is dropped, answered or not.
    return Promise.race([scan, late]);
  }

  /** The audit of a handoff as a turn ready to run, or undefined when its budget cannot be kept. */
  private async planAudit(support: AuditSupport, h: SessionHandoff, attempt: string): Promise<AuditTurn | undefined> {
    const { store, name } = this.d;
    const session = store.activeSession(name)!;
    const budget = planBudget({ tokens: session.contextTokens, window: session.contextWindow, summary: h.summary });
    if (!budget) return undefined;
    // Counted from here: what is read before the turn takes from the turn's own time, and never holds the handoff up.
    const deadline = this.d.now().getTime() + AUDIT_MS;
    this.stopRequested = false;
    this.auditing = true;
    await this.upToDate();
    let timedOut = false;
    const active = () => {
      const now = store.audit.get(h.sessionId);
      return !timedOut && !this.stopRequested && now?.phase === "auditing" && now.attempt === attempt;
    };
    const project = await this.discover(support);
    if (deadline - this.d.now().getTime() < MIN_AUDIT_MS || this.stopRequested) return undefined;
    const context: ConfinedContext = { clot: name, mode: "audit", outsider: h.outsider, snapshot: await support.snapshot(name), claims: await support.inventory.claim(h, WEEKLY_ITEMS, project), active, ...(project ? { project: { sha: project.sha } } : {}) };
    const tools = confinedTools(support, context);
    const chain = this.chain(session);
    const guard = new TurnGuard(budget, chain);
    const overhead = confinedToolTokens(tools) + CLI_REMINDERS;
    const messages = store.conversation.fromSeq(name, 0).filter((m) => m.kind === "user" && m.data?.composed !== true && m.data?.setup !== true && m.text.trim() !== "" && store.inboxStatus(m.id) !== "pending");
    const decisions = store.improvements.recent(name, 8).filter((p) => proposalReadable(support, name, p)).map((p) => `- #${p.id} “${p.text.title}” (${p.topic}, ${p.action}): ${p.decision}${p.effect === "none" ? "" : `, ${p.effect}`}`);
    const room = budget.usable - overhead - (1 + chain) * (budget.maxOutput + 200);
    const prompt = auditPrompt(h.cause === "user" ? "user" : "context", { usable: budget.usable, room }, { session: await support.inventory.session(h, project), weekly: context.claims, evidence: messages.slice(-10), decisions }, support.inspector !== undefined);
    if (!guard.admits(estimateTokens(prompt) + overhead)) return undefined;
    return {
      run: async () => {
        if (this.stopRequested) return { outcome: "interrupted" };
        const turn = this.d.runner.startTurn({
          resume: h.sessionId,
          prompt,
          role: "main",
          ...this.reviewOn(session),
          roster: this.rosterPrompt(session),
          onText: () => undefined,
          confined: { tools, guard },
        });
        this.live = turn;
        this.liveKind = "audit";
        this.d.conv.setState(name, "working");
        this.d.schedule(Math.max(0, deadline - this.d.now().getTime()), () => {
          if (this.live !== turn) return;
          timedOut = true;
          turn.stop();
        });
        const result = await turn.done.finally(() => {
          this.live = undefined;
          this.d.conv.setState(name, "idle");
        });
        const stopped = this.stopRequested;
        this.touch(result);
        this.measured(h.sessionId, result);
        await this.bookMain(h.sessionId, result.totalCostUsd, "the audit's");
        if (result.limit) return { outcome: "limited", resetsAt: result.limit.resetsAt };
        if (stopped) {
          await this.d.conv.post(name, "Stopped.", { kind: "note" }).catch(() => undefined);
          return { outcome: "interrupted" };
        }
        if (timedOut) return { outcome: "failed" };
        return { outcome: guard.exhausted ? "budget" : result.ok ? "completed" : "failed" };
      },
    };
  }

  /**
   * One message about a card, on the closing session, confined: it can revise that card and record why, and nothing else.
   * The window's end or a decision on the card cuts it off, and then the message waits for the successor.
   */
  private async discuss(support: AuditSupport, h: SessionHandoff, row: InboxRow): Promise<void> {
    const { store, conv, name } = this.d;
    const about = this.discussionOfRow(row.id)!;
    const session = store.activeSession(name)!;
    const budget = planBudget({ tokens: session.contextTokens, window: session.contextWindow, summary: h.summary });
    const attempt = randomUUID();
    if (!budget || !store.audit.advance(h.sessionId, "waiting", { attempt })) return this.queueDiscussion(row.id);
    store.setInboxStatus(row.id, "discussing");
    this.markDiscussion(row.id, "discussing");
    this.stopRequested = false;
    this.auditing = true;
    let cut = false;
    const active = () => {
      const now = store.audit.get(h.sessionId);
      return !cut && !this.stopRequested && now?.phase === "waiting" && now.attempt === attempt && this.d.now().getTime() < now.deadline!;
    };
    let unsubscribe: (() => void) | undefined;
    try {
      await this.upToDate();
      const snapshot = await support.snapshot(name);
      // The owner may have answered the card, or the window may have closed, while this was being prepared.
      if (!active() || !this.discussable(about) || this.stopRequested) return this.queueDiscussion(row.id);
      const context: ConfinedContext = { clot: name, mode: "discussion", outsider: false, snapshot, claims: [], active, discussion: { proposal: about.proposal, revision: about.revision, messageId: row.id } };
      const tools = confinedTools(support, context);
      const guard = new TurnGuard(budget, this.chain(session));
      const p = store.improvements.latest(about.proposal)!;
      const shown = p.variants.find((v) => v.scope === p.recommended) ?? p.variants[0];
      // A file the rules deny now is not read to the model, though the owner still sees the card.
      const visible = proposalReadable(support, name, p);
      // A change across formats, or to a project, is revised from what was asked for, so the model is given that.
      const setup = p.plans.length > 0 || p.project !== null;
      const wording = !visible ? "(withheld: a file of this proposal cannot be read now)" : p.project ? JSON.stringify({ project: p.project.intent }) : setup ? JSON.stringify(p.intent) : memoryParts(shown!.after ?? shown!.before ?? "").body;
      const note = discussionNote({ id: p.id, title: visible ? p.text.title : "a memory the rules now hide", wording, messageId: row.id, setup });
      if (!guard.admits(estimateTokens(`${note}\n\n${row.text}`) + confinedToolTokens(tools) + CLI_REMINDERS) || this.d.now().getTime() >= h.deadline!) return this.queueDiscussion(row.id);
      const turn = this.d.runner.startTurn({
        resume: h.sessionId,
        // Verbatim, as every confined prompt is: no mention in it is read.
        prompt: row.text,
        context: note,
        role: "main",
        ...this.reviewOn(session),
        roster: this.rosterPrompt(session),
        onText: (text) => void (this.posts = this.posts.then(async () => void (await conv.post(name, text))).catch(() => undefined)),
        confined: { tools, guard },
      });
      this.live = turn;
      this.liveKind = "discussion";
      conv.setState(name, "working");
      const cutOff = () => {
        if (this.live !== turn) return;
        cut = true;
        turn.stop();
      };
      this.d.schedule(h.deadline! - this.d.now().getTime(), cutOff);
      unsubscribe = store.improvements.onChange(() => {
        if (store.improvements.latest(about.proposal)?.decision !== "pending") cutOff();
      });
      const result = await turn.done.finally(() => {
        this.live = undefined;
        conv.setState(name, "idle");
      });
      const stopped = this.stopRequested;
      await this.posts;
      this.touch(result);
      this.measured(h.sessionId, result);
      await this.bookMain(h.sessionId, result.totalCostUsd, "the discussion's");
      // A card it replaced is committed: the message has had its effect and is never sent again, a cut-off turn's included.
      const revised = store.getState(`discussion-revised:${row.id}`) !== undefined;
      if (result.limit) {
        if (revised) {
          store.setInboxStatus(row.id, "done");
          this.markDiscussion(row.id, "revised");
        } else this.queueDiscussion(row.id);
        this.d.onLimit?.(result.limit.resetsAt);
        await this.pause(result.limit.resetsAt);
        return;
      }
      if (!revised && !stopped && (cut || !result.ok)) return this.queueDiscussion(row.id);
      store.setInboxStatus(row.id, "done");
      this.markDiscussion(row.id, revised ? "revised" : "answered");
      if (stopped) await conv.post(name, "Stopped.", { kind: "note" }).catch(() => undefined);
    } catch (error) {
      console.error(`[${name}] a discussion failed:`, error instanceof Error ? error.message : error);
      this.queueDiscussion(row.id);
    } finally {
      unsubscribe?.();
      this.auditing = false;
      this.stopRequested = false;
      store.audit.advance(h.sessionId, "waiting", { attempt: null });
    }
  }

  /** What became of the session's proposals, taken at once, with what memory really holds looked at afterwards. */
  private async outcomes(support: AuditSupport, h: SessionHandoff): Promise<string | undefined> {
    const { store, name } = this.d;
    const sealed = store.audit.seal(h.sessionId)?.outcomes;
    if (!sealed) return undefined;
    const lines: OutcomeLine[] = [];
    for (const item of sealed.items) {
      const p = store.improvements.get(item);
      if (p?.project) {
        const readable = proposalReadable(support, name, p);
        const open = item.state === "applying" || (p.decision === "approved" && item.state === "failed");
        const undoes = support.projectUndoes?.(p) ?? false;
        const cancelled = item.phase === "cancelled" || (item.state === "applied" && p.project.inverse?.mode === "cancel");
        const state: OutcomeLine["state"] = cancelled ? "cancelled" : open ? (undoes ? "undoing" : "publishing") : item.state === "applied" ? (undoes ? "undone" : "published") : item.state;
        const stands = open && !cancelled && readable ? support.projectStatus?.(p) : undefined;
        lines.push({ id: item.id, title: readable ? item.title : "a change to the project the rules now hide", state, forAll: false, ...(stands === undefined ? {} : { stands }) });
        continue;
      }
      if (p && p.plans.length > 0) {
        const plan = p.plans.find((x) => x.scope === (item.scope ?? p.recommended)) ?? p.plans[0]!;
        const readable = proposalReadable(support, name, p);
        // In place only when it is seen to be; else what it would say is kept as context, never as an instruction.
        const partly = item.state === "failed" && [...store.journal.states(p).values()].includes("verified");
        const state: OutcomeLine["state"] = item.state === "applied" ? ((await support.inPlace?.(plan)) ? "active" : "unconfirmed") : partly ? "partial" : item.state;
        const after = plan.previews.flatMap((preview) => (preview.after === undefined ? [] : [preview.after])).join("\n");
        const kept = ["unconfirmed", "pending", "failed", "applying", "partial"].includes(state) && after !== "" && readable ? (state === "partial" ? `${p.failure ?? ""} ${after}` : after) : undefined;
        lines.push({ id: item.id, title: readable ? item.title : "a change the rules now hide", state, forAll: (item.scope ?? plan.scope) === "all", ...(kept === undefined ? {} : { kept }) });
        continue;
      }
      const v = p?.variants.find((x) => x.scope === (item.scope ?? p.recommended)) ?? p?.variants[0];
      if (!p || !v) continue;
      let state: OutcomeLine["state"] = item.state === "applied" ? "unconfirmed" : item.state;
      if (item.state === "applied" && (await support.stored(name, v.file, v.after))) state = v.after === null ? "removed" : "saved";
      const kept = ["unconfirmed", "pending", "failed", "applying"].includes(state) && v.after !== null && proposalReadable(support, name, p) ? memoryParts(v.after).body : undefined;
      lines.push({ id: item.id, title: proposalReadable(support, name, p) ? item.title : "a memory the rules now hide", state, forAll: (item.scope ?? v.scope) === "all", ...(kept === undefined ? {} : { kept }) });
    }
    return outcomesNote(lines);
  }

  /** The turn of the session being replaced that writes its recap. `notice`, if there is one, is posted once it has started. */
  private async writeRecap(reason: HandoffCause | "move" | "engine", notice?: string, extra?: string, confined = false): Promise<RecapResult> {
    const { store, conv, name } = this.d;
    const old = store.activeSession(name)!;
    const parts: string[] = [];
    // The notes the session has not read yet (how its asks ended) go into the recap turn: it is the session's last.
    const recapNotes = this.takeNotes();
    const notesUpTo = this.liveNotes;
    this.liveNotes = 0;
    const turn = this.d.runner.startTurn({
      resume: old.id,
      prompt: recapPrompt(reason, this.workerLines(), recapNotes, extra),
      role: "main",
      ...this.warmOn(old),
      roster: this.rosterPrompt(old),
      onText: (text) => void parts.push(text),
      ...(confined ? { confined: {} } : {}),
    });
    if (notice !== undefined) await conv.post(name, notice, { kind: "note" }).catch(() => undefined);
    conv.setState(name, "working");
    const result = await turn.done.finally(() => conv.setState(name, "idle"));
    this.touch(result);
    this.measured(old.id, result);
    await this.bookMain(old.id, result.totalCostUsd, "the recap's");
    if (result.limit) return { kind: "limited", resetsAt: result.limit.resetsAt };
    if (!result.ok || parts.length === 0) return { kind: "failed" };
    return { kind: "written", recap: parts.join("\n\n"), notesUpTo };
  }

  /**
   * Replaces the session of a Clot moving onto a repository, from a recap. It has its own synchronous outcome: nothing is
   * moved when it fails. The chat stays one chat: a note marks where the old session ended and the new one begins.
   *
   * Returns "paused" or "resumed" when the recap turn hit the usage limit: the old session stays active.
   */
  private async moveSession(): Promise<"done" | "failed" | "paused" | "resumed"> {
    const { store, conv, name } = this.d;
    const old = store.activeSession(name)!;
    const words = HANDOFF_TEXT.move;
    const written = await this.writeRecap("move", words.notice);
    if (written.kind === "limited") {
      this.d.onLimit?.(written.resetsAt);
      return this.pause(written.resetsAt);
    }
    if (written.kind === "failed") {
      await conv.post(name, words.failed, { kind: "note" });
      return "failed";
    }
    // Saved before anything is announced: from here the new session is the live one,
    // and the recap is kept, even if a call below fails or the daemon stops.
    store.inTransaction(() => {
      // The recap has them now; a note that arrived while it was written stays for the next session.
      if (written.notesUpTo > 0) store.clearNotes(name, written.notesUpTo);
      store.createSession({ id: this.d.newId(), clot: name, seed: written.recap, seedReason: "move" });
      store.audit.drop(old.id);
    });
    await this.d.onSessionClosed?.(name).catch((error) => console.error(`[${name}] the after-rollover hook failed:`, error));
    await conv.post(name, `${words.intro}\n\n${written.recap}`, { kind: "note", recap: true }).catch((error) => console.error(`[${name}] handoff: posting the new session's first note failed:`, error));
    return "done";
  }
}
