import { randomUUID } from "node:crypto";
import { CONTINUE_TEXT, GO_ON_TEXT, noRepoWorkerSystemPrompt, workerSystemPrompt } from "./agent/prompts.js";
import type { AgentRunner, CallGate, TurnHandle, TurnResult } from "./agent/runner.js";
import { describeGate, type GateState } from "./gates.js";
import { chooseWorker, DEFAULT_MODELS, modelLabel, MODELS, roleOfModel, type Plan, type RoleChoices, type WorkerRole } from "./models.js";
import type { BookArgs } from "./spend.js";
import { demoteFences, WORKER_WIDGET_LINE } from "@clots/claritee";
import type { Store, WorkerOrigin, WorkerRow } from "./store.js";
import type { Effort, ModelName } from "./types.js";
import type { SharedTools, TurnContext } from "./tools.js";
import { FROM_DAEMON, FROM_MAIN, fromWorker, prLink, ReportBuffer, workerBranch, workerPrompt } from "./worker-turn.js";

const MINUTE = 60_000;
const TIME_LIMIT_MS = 90 * MINUTE;
const RETRY_MS = [1 * MINUTE, 5 * MINUTE, 15 * MINUTE];
const RESTART_PACE_MS = 30_000;
const IDLE_EXPIRY_MS = 7 * 24 * 60 * MINUTE;
const HOUR = 60 * MINUTE;
const MAX_LISTED = 20;
/** The state key that keeps the usage limit's reset, in Unix milliseconds, across a restart. */
const PAUSE_KEY = "workers-paused-until";
const MAX_BRIEF = 20_000;
/** Set while a worker's next turn is to begin a new session, since its Clot moved to another engine. */
const afresh = (id: string) => `worker-afresh:${id}`;
const MOVED = "Your session could not come along to the program you run in now";
/** How many messages a worker may send to other workers in a day. */
export const PEER_MESSAGES_PER_DAY = 20;

export interface WorkersDeps {
  /** The daemon's tools a worker shares with its main session, made for one of its turns. Absent in tests that need none. */
  tools?(ctx: TurnContext): SharedTools;
  /** How a worker's call that needs the user's say is put to them. */
  calls?(clot: string, worker: { id: string; title: string; outsider: boolean; turn: number; worktree: string }): CallGate;
  /** What the main session's prompt says of the services both reach (the Composio accounts), added to a new worker's. */
  promptNote?(): string;
  /** The Clot's memory folder, which its workers share with its main session: brought up to date before a worker's turn, looked at after it. */
  memory?: { beforeTurn(clot: string): Promise<void>; afterTurn(clot: string, turn: { outsider: boolean }): Promise<void> };
  /** What goes when a worker does: its browser tabs and its saved screenshots. */
  browser?: {
    closeOwner(clot: string, owner: string): Promise<void>;
    removeChecks(clot: string, id: string): Promise<void>;
  };
  /** Teach: a worker the daemon started to write a taught skill. Its first turn is a dry run, and its report goes to the Teach card, never to the main session. */
  teach?: {
    owns(workerId: string): boolean;
    report(workerId: string, outcome: { ok: boolean; text: string }): Promise<void>;
    workerStopped(workerId: string): void;
  };
  store: Store;
  /** The Clot's SdkRunner. */
  runnerFor(clot: string): AgentRunner;
  /** The worktree steps in a Clot's container (container.ts), injectable for tests. */
  container: {
    defaultBranch(clot: string): Promise<string>;
    addWorktree(clot: string, o: { workerId: string; branch: string | null; base: string | null }): Promise<string>;
    removeWorktree(clot: string, path: string): Promise<void>;
    worktreeExists(clot: string, path: string): Promise<boolean>;
    sessionExists(clot: string, sessionId: string): Promise<boolean>;
    /** Removes Claude Code's record of a session, whose ID a new one is to have. */
    removeSession?(clot: string, sessionId: string): Promise<void>;
    /** Whether the checkout's history holds a commit. */
    holdsCommit?(clot: string, path: string, sha: string): Promise<boolean>;
  };
  /** A commit the daemon put on a worker's branch for an approved project change; undefined when there is none. */
  advance?(slug: string, branch: string): string | undefined;
  /** A worker's turn ended: what waited for its branch can go on. */
  yielded?(slug: string): void;
  /** The pull requests GitHub has for a branch. Absent in tests that do not need it. */
  prsForBranch?(clot: string, branch: string, repo: string): Promise<{ number: number; url: string; state: string; isCrossRepository?: boolean }[]>;
  /** Whether the Clot is in the configuration. A queued worker of a removed Clot waits. */
  knows(clot: string): boolean;
  /** The Clot's repository as owner/name, lowercased, or null for a Clot with no repository. */
  repoOf(clot: string): string | null;
  limit: number;
  now: () => number;
  newId: () => string;
  /** Four hex digits for a branch name. */
  random: () => string;
  /** A repeating timer; returns its cancel. */
  every(ms: number, fn: () => void): () => void;
  /** A one-off timer; returns its cancel. */
  after(ms: number, fn: () => void): () => void;
  /** Starts the Clot's drain, so a row stored for its main session runs. */
  kick(clot: string): void;
  /** Pauses the Clot until the usage limit resets, posting the notice in its chat. */
  pause(clot: string, resetsAt: number): Promise<void>;
  /** Puts the workers a turn started in the Clot's chat as one card, once per turn. The card follows their state by itself. */
  announce(clot: string, turnId: string): Promise<void>;
  /** What the scarce and lead-in gates say now. Absent: no gate. */
  gate?: () => GateState;
  timeZone?: string;
  /** The spend log: books a worker turn's cost. */
  book?: (a: BookArgs) => Promise<void>;
  /** The Clots whose sessions run on the engine. */
  engine?: {
    has(clot: string): boolean;
    /** The Clots are moving to another engine: no new worker of this one starts, or nothing of its workers does. Absent: never. */
    moving?(clot: string): "new" | "all" | undefined;
    /** Whether the Clot's turns can start on it now; `engineBack` is called once they can again. */
    ready(clot: string): boolean;
  };
  /** The plan a Clot runs on, and what is chosen for each kind of work on it. Absent: the defaults on a Claude plan. */
  models?: (clot: string) => { plan: Plan; choices: RoleChoices };
}

/** What a main session is told of a worker that went on from a summary of its own work. */
export const compactedLine = (times: number): string =>
  `[This worker's context was compacted ${times === 1 ? "once" : `${times} times`} since its last report. It went on from a summary, so check details from before that against the branch or the pull request.]`;

/** A live turn, from the moment it takes a place. The handle is set once the worktree is ready. */
interface Slot {
  handle?: TurnHandle;
  /** What was pushed into the running turn: one that never reaches the session waits for the next. */
  pushed: { id: string; text: string }[];
  done?: Promise<unknown>;
  place: number;
  buffer: ReportBuffer;
  lastStep: string | null;
  timedOut: boolean;
  cancel: (() => void)[];
}

/**
 * Owns every worker: its row, its worktree, its turns, the limit of live turns across the daemon,
 * and the lines it posts. The main session's tools and GitHub's pull request events call into it,
 * and what a worker reports goes back to the main session as an inbox row.
 */
export class Workers {
  /** The Clots on a plan of their own that is spent, until when: nobody else waits for it. */
  private spent = new Map<string, number>();
  private live = new Map<string, Slot>();
  /** Workers whose turn ends, or has ended, because they wait on the user (a browser ask, the user's control): no report goes to the main session for that turn. */
  private waiting = new Set<string>();
  /** Workers whose current turn called `wait`: only that turn's report is suppressed. `waiting` outlives the turn until the answer. */
  private endsWaiting = new Set<string>();
  /** Branches the daemon is committing to: no worker of one starts until it is done. */
  private heldBranches = new Map<string, number>();
  private ready = false;
  private dispatching = false;
  private again = false;
  /** Unix milliseconds until which no worker turn starts: the account's usage limit. */
  private pausedUntil: number | null = null;
  private cancelWake?: () => void;
  /** After a restart, starts are spaced out until the queue has emptied once. */
  private pacing = false;
  private nextStartAt = 0;
  private paceTimer?: () => void;

  constructor(private d: WorkersDeps) {}

  /** The zone the gate's wording uses, changed in the configuration. */
  setTimeZone(timeZone: string): void {
    this.d.timeZone = timeZone;
  }

  /** Changes how many worker turns run at once, from the next one that starts. */
  setLimit(limit: number): void {
    this.d.limit = limit;
    this.wake();
  }

  /** The main session's start_session. Returns the text the tool gives back. */
  async start(clot: string, a: { title: string; brief: string; role?: WorkerRole; model?: ModelName; effort?: Effort; urgent: boolean; gateOk: boolean; outsider?: boolean; turnId?: string; handoffId?: string; id?: string; origin?: WorkerOrigin }): Promise<string> {
    const { store } = this.d;
    const title = a.title.trim();
    if (title.length < 3 || title.length > 80) return "Refused: the title must be 3 to 80 characters.";
    if (a.brief.trim() === "" || a.brief.length > MAX_BRIEF) return `Refused: the brief must be given, and at most ${MAX_BRIEF} characters.`;
    const { plan, choices } = this.models(clot);
    const runs = chooseWorker(plan, choices, a);
    if (typeof runs === "string") return `Refused: ${runs}.`;
    // Finished workers (idle, nothing waiting for them) pile up in the list: at the limit the oldest are stopped to make room, as
    // stop_worker would (the branch and pull request stay). Only a full list of workers that are busy or waited on refuses.
    const retired: string[] = [];
    while (store.listedWorkers(clot).length >= MAX_LISTED) {
      const finished = store.listedWorkers(clot).find((w) => w.status === "idle" && !this.live.has(w.id) && !this.waiting.has(w.id) && !store.hasWorkerMessages(w.id));
      if (!finished) return `Refused: ${clot} already has ${MAX_LISTED} workers listed, all busy or waiting. Stop one first.`;
      await this.stop(clot, finished.id);
      retired.push(finished.title);
    }
    const made = retired.length === 0 ? "" : ` (The list was full, so the finished worker${retired.length === 1 ? "" : "s"} ${retired.map((t) => `"${t}"`).join(", ")} ${retired.length === 1 ? "was" : "were"} stopped; ${retired.length === 1 ? "its" : "their"} branch stays.)`;

    const id = a.id ?? this.d.newId();
    const noRepo = this.d.repoOf(clot) === null;
    const branch = workerBranch(title, this.d.random);
    store.createWorker({ id, clot, title, brief: a.brief, model: runs.model, effort: runs.effort, role: a.role ?? "everyday", branch, base: null, worktree: noRepo ? `/workspace/workers/${id}` : `/workspace/worktrees/${id}`, urgent: a.urgent, gateOk: a.gateOk, outsider: a.outsider === true, turnId: a.turnId ?? null, handoffId: a.handoffId ?? null, origin: a.origin ?? null });
    // The card goes up with the first worker of a turn, before any of them can say anything.
    if (a.turnId !== undefined) await this.d.announce(clot, a.turnId).catch(() => undefined);
    store.queueWorker(id);
    const short = shortId(id);

    // Under a gate a worker the daemon did not mark as allowed waits in the queue until the gate lifts.
    if (this.heldByGate(store.getWorker(id)!)) {
      const why = describeGate(this.gate(), this.d.timeZone ?? "UTC", this.d.now());
      return `Queued worker ${short} on branch ${branch}: usage is tight (${why}). It starts when that lifts.${made}`;
    }
    if (this.heldByEngine(clot) || this.heldByMove(store.getWorker(id)!)) return `Queued worker ${short} on branch ${branch}: it starts when the engine is ready.${made}`;
    if (this.canStartNow(clot)) {
      const failure = await this.begin(store.getWorker(id)!);
      if (failure !== undefined) return `Not started: ${failure}.${made}`;
      return `Started worker ${short} on branch ${branch}. Its report reaches you as a turn of its own.${made}`;
    }
    return `Queued worker ${short} on branch ${branch}: ${this.live.size} workers are running. It starts when a place is free.${made}`;
  }

  /** Teach's writer: an everyday worker, started by the daemon with the id its Teach card already holds. `started` is false when it was refused or could not start. */
  async startTeach(clot: string, a: { id: string; title: string; brief: string }): Promise<{ started: boolean; text: string }> {
    const text = await this.start(clot, { title: a.title, brief: a.brief, role: "everyday", urgent: false, gateOk: true, id: a.id });
    return { started: /^(Started|Queued) worker/.test(text), text };
  }

  /**
   * The main session's message_worker, and a worker's (`from`, a worker of the same Clot). A message from an outsider's turn, or from a
   * worker that carries an outsider's text, marks the worker as an outsider's for good.
   */
  async message(clot: string, id: string, text: string, outsider = false, from?: WorkerRow): Promise<string> {
    const w = this.find(clot, id);
    if (typeof w === "string") return w;
    if (w.status !== "queued" && w.status !== "running" && w.status !== "idle") return `Refused: worker ${shortId(w.id)} is ${w.status}; start a new one instead.`;
    if (outsider && !w.outsider) this.d.store.setWorker(w.id, { outsider: true });
    // A worker's message carries its sender on its first line; the main session's gets its own when the turn is built.
    const stored = from === undefined ? text : `${fromWorker(shortId(from.id), from.title)}\n${text}`;
    if (this.push(w.id, from === undefined ? `${FROM_MAIN}\n${text}` : stored, stored)) return `Delivered to worker ${shortId(w.id)}, into its running turn.`;
    this.d.store.addWorkerMessage(w.id, stored);
    if (this.d.store.getWorker(w.id)!.status === "idle") {
      this.d.store.queueWorker(w.id);
      this.dispatch();
    }
    return `Sent to worker ${shortId(w.id)}. It reads it at the start of its next turn.`;
  }

  /**
   * A worker's message_worker: a note to another worker of its own Clot, to share what one learned or settle an overlap. It goes the way
   * the main session's does. A worker sends at most PEER_MESSAGES_PER_DAY a day, so two workers cannot keep each other running.
   */
  async messageFrom(clot: string, fromId: string, id: string, text: string): Promise<string> {
    const from = this.d.store.getWorker(fromId);
    if (!from || from.clot !== clot) return "Refused: you are not a worker of this Clot.";
    const to = this.find(clot, id);
    if (typeof to === "string") return `${to} list_workers shows the workers you can message.`;
    if (to.id === from.id) return "Refused: that is you.";
    const key = `worker-messages:${from.id}:${new Date(this.d.now()).toISOString().slice(0, 10)}`;
    const sent = Number(this.d.store.getState(key) ?? "0");
    if (sent >= PEER_MESSAGES_PER_DAY) return `Refused: you sent ${PEER_MESSAGES_PER_DAY} messages to other workers today, which is the limit. Say what is left in your report.`;
    const answer = await this.message(clot, to.id, text, from.outsider, from);
    if (!answer.startsWith("Refused")) this.d.store.setState(key, String(sent + 1));
    return answer;
  }

  /** A worker's list_workers: its Clot's listed workers, itself marked. */
  listFor(clot: string, self: string): string {
    const lines = this.d.store
      .listedWorkers(clot)
      .map((w) => `- ${shortId(w.id)} "${w.title}"${w.id === self ? " (you)" : ""}: ${w.status}, branch ${w.branch ?? "none"}, pull request ${w.prUrl ?? "none yet"}`);
    return lines.length === 0 ? "No workers are listed." : `The workers of ${clot}. message_worker takes the id.\n${lines.join("\n")}`;
  }

  /** The main session's stop_worker. Its branch and pull request stay. */
  async stop(clot: string, id: string): Promise<string> {
    const w = this.find(clot, id);
    if (typeof w === "string") return w;
    if (w.status === "stopped" || w.status === "closed") return `Worker ${shortId(w.id)} is already ${w.status}.`;
    // Set first: the turn's end must not overwrite it.
    this.d.store.setWorker(w.id, { status: "stopped" });
    this.waiting.delete(w.id);
    this.endsWaiting.delete(w.id);
    this.d.teach?.workerStopped(w.id);
    await this.endLive(w.id);
    await this.d.container.removeWorktree(w.clot, w.worktree).catch((error) => console.error(`[${w.clot}] removing worker ${w.id}'s worktree failed:`, error));
    await this.releaseBrowser(w);
    this.dispatch();
    return `Stopped worker ${shortId(w.id)}. Its branch${w.prUrl ? " and pull request stay" : " stays"}.`;
  }

  /** A worker is about to end its turn because it waits on the user. Its report is not sent to the main session for that turn. */
  wait(id: string): void {
    this.waiting.add(id);
    this.endsWaiting.add(id);
  }

  /** Undoes `wait` for a worker that is not waiting after all (the question could not be put to the user). */
  stopWaiting(id: string): void {
    this.waiting.delete(id);
    this.endsWaiting.delete(id);
  }

  /**
   * What the daemon tells a worker that waited on the user: how the ask ended, or that the browser was given back. It goes the way a
   * message from the main session does: into the running turn, else it starts the worker's next one. Safe to call for a worker that is gone.
   * Returns the number of the turn that reads it, or undefined for a worker that is gone.
   */
  async resume(clot: string, id: string, text: string): Promise<number | undefined> {
    const w = this.d.store.getWorker(id);
    if (!w || w.clot !== clot || (w.status !== "queued" && w.status !== "running" && w.status !== "idle")) {
      this.waiting.delete(id);
      this.endsWaiting.delete(id);
      return undefined;
    }
    const note = `${FROM_DAEMON}\n${text}`;
    const { turnSeq } = w;
    if (this.push(id, note, note)) {
      this.waiting.delete(id);
      this.endsWaiting.delete(id);
      return turnSeq;
    }
    this.d.store.addWorkerMessage(id, note);
    // A turn still ending keeps `waiting` for `finish`, which queues the worker for the message; an idle worker starts at once.
    if (this.d.store.getWorker(id)!.status === "idle") {
      this.waiting.delete(id);
      this.endsWaiting.delete(id);
      this.d.store.queueWorker(id);
      this.dispatch();
    }
    return turnSeq + 1;
  }

  /** What a worker whose session is gone gets to go on from. */
  private startAgainNote(w: WorkerRow, why = "The record of your session was lost"): string {
    // The last row it sent: a turn that waited or was cut off sends none.
    let last: string | undefined;
    for (let seq = w.turnSeq; seq > 0 && last === undefined; seq -= 1) last = this.d.store.inboxText(`worker:${w.id}:${seq}`);
    const place = [w.branch === null ? "" : `Your branch is ${w.branch}`, w.prUrl === null ? "" : `your pull request is ${w.prUrl}`].filter((part) => part !== "").join(", and ");
    return `${FROM_DAEMON}\n${why}, so you start again from this. Your brief was:\n${w.brief}${last === undefined ? "" : `\n\nWhat you last sent the main session:\n${last}`}${place === "" ? "" : `\n\n${place}.`} Read \`git log\` and the diff of your work before you go on.`;
  }

  /** Puts a message into the worker's running turn, if it takes one. `stored` is what waits for the next turn should it not arrive. */
  private push(workerId: string, text: string, stored: string): boolean {
    const slot = this.live.get(workerId);
    const id = randomUUID();
    if (!slot?.handle?.push(text, undefined, id)) return false;
    slot.pushed.push({ id, text: stored });
    return true;
  }

  /** Whether a running worker turn of the Clot carries an outsider's text. */
  outsiderRunning(clot: string): boolean {
    return [...this.live.keys()].some((id) => {
      const w = this.d.store.getWorker(id);
      return w?.clot === clot && w.outsider;
    });
  }

  /** A worker's ask_main. */
  askMain(id: string, question: string): string {
    this.d.store.setWorker(id, { asked: question });
    return "Asked. End your turn now; the answer arrives as your next message.";
  }

  /** A pull request opened or closed on GitHub. Ignores one from a fork, and branches no worker has. */
  async onPullRequest(a: { repo: string; branch: string; headRepo: string; number: number; url: string; action: "opened" | "closed" | "synchronize" }): Promise<void> {
    const repo = a.repo.toLowerCase();
    if (a.headRepo.toLowerCase() !== repo) return;
    const w = this.workerOnBranch(repo, a.branch);
    if (!w) return;
    if (a.action === "opened") this.d.store.setWorker(w.id, { prNumber: a.number, prUrl: a.url, prRepo: repo });
    else if (a.action === "closed") await this.closeForPullRequest(w);
  }

  /** The worker's pull request was merged or closed: it is closed, and the main session is woken to decide what comes next. */
  private async closeForPullRequest(w: WorkerRow): Promise<void> {
    await this.close(w, `Worker ${shortId(w.id)} "${w.title}": its pull request was merged or closed, and its worktree removed.`);
    if (!this.d.teach?.owns(w.id)) this.tellMain(w, `worker:${w.id}:closed`, `[Worker ${shortId(w.id)}, "${w.title}": its pull request${w.prUrl === null ? "" : ` ${w.prUrl}`} was merged or closed, so the worker is closed and its worktree removed. Sent by the daemon.]`);
  }

  /** The account's usage limit was reached, by a worker or a main session. resetsAt is in Unix seconds. */
  onLimit(resetsAt: number): void {
    const until = resetsAt * 1000;
    if (this.pausedUntil !== null && this.pausedUntil >= until) return;
    this.pausedUntil = until;
    // Kept, so a restart before the reset still waits for it.
    this.d.store.setState(PAUSE_KEY, String(until));
    this.setWake(until);
  }

  private setWake(until: number): void {
    this.cancelWake?.();
    this.cancelWake = this.d.after(Math.max(0, until - this.d.now()), () => this.resumeAfterLimit());
  }

  /**
   * Database only, before the Clots start: their first turns can start workers. Every worker that
   * was waiting goes back in the queue: one cut off by a restart or by the usage limit, one waiting
   * to retry a turn that failed to start, one with messages. A pause still in force holds them back.
   */
  recover(): void {
    const { store } = this.d;
    const paused = Number(store.getState(PAUSE_KEY) ?? "0");
    if (paused > this.d.now()) this.pausedUntil = paused;
    for (const w of store.workersWithStatus("running")) {
      store.setWorker(w.id, { interrupted: true });
      store.queueWorker(w.id);
    }
    for (const w of store.workersWithStatus("idle")) {
      if (store.hasWorkerMessages(w.id) || w.interrupted || w.retries > 0) store.queueWorker(w.id);
    }
  }

  /** After the Clots have started: drops workers whose worktree is gone, checks GitHub, then starts the queue. */
  async startUp(): Promise<void> {
    const { store } = this.d;
    for (const w of [...store.workersWithStatus("queued"), ...store.workersWithStatus("idle")]) {
      if (!this.d.knows(w.clot) || !this.hasPlace(w)) continue;
      if (await this.d.container.worktreeExists(w.clot, w.worktree)) continue;
      store.setWorker(w.id, { status: "failed", failure: "its worktree is gone" });
      store.addNote(w.clot, `Worker ${shortId(w.id)} "${w.title}" could not be resumed: its worktree is gone. Its branch is kept.`);
      if (!this.d.teach?.owns(w.id)) this.tellMain(w, `worker:${w.id}:failed`, `[Worker ${shortId(w.id)}, "${w.title}", could not be resumed: its worktree is gone. Its branch is kept. Sent by the daemon.]`);
    }
    await this.reconcile();
    // Here and not in `recover`: which plan a Clot is on is known only once the Clots have started.
    for (const w of [...store.workersWithStatus("queued"), ...store.workersWithStatus("idle")]) {
      const until = this.sharesPlan(w.clot) ? undefined : store.getClot(w.clot)?.pausedUntil;
      if (until && until * 1000 > this.d.now()) this.holdSpent(w.clot, until);
    }
    if (this.pausedUntil !== null) this.setWake(this.pausedUntil);
    this.d.every(HOUR, () => void this.reconcile().then(() => this.expire()));
    this.ready = true;
    this.pacing = true;
    this.dispatch();
  }

  /** One line per listed worker, for the main session's prompt. */
  lines(clot: string): string[] {
    return this.d.store
      .listedWorkers(clot)
      .map((w) => `- ${shortId(w.id)} "${w.title}": ${w.status}, ${modelLabel(w.model, w.effort)}, branch ${w.branch ?? "none"}, pull request ${w.prUrl ?? "none yet"}`);
  }

  private gate(): GateState {
    return this.d.gate?.() ?? { holds: null };
  }

  private onEngine(clot: string): boolean {
    return this.d.engine?.has(clot) === true;
  }

  /** The Claude plan is every Clot's on it: its limit and the gates hold them all. A Clot on another plan waits for that alone. */
  private sharesPlan(clot: string): boolean {
    return this.models(clot).plan === "claude";
  }

  private models(clot: string): { plan: Plan; choices: RoleChoices } {
    return this.d.models?.(clot) ?? { plan: "claude", choices: DEFAULT_MODELS.claude };
  }

  /** What a worker runs on. One whose Clot is on another plan now goes on with the same kind of work's choice there. */
  private runsOn(worker: WorkerRow): { model: string; effort: Effort } {
    const { plan, choices } = this.models(worker.clot);
    let { model, effort } = worker;
    if (MODELS[model].plan !== plan) {
      ({ model, effort } = choices[worker.role ?? roleOfModel(model)]);
      this.d.store.setWorker(worker.id, { model, effort });
    }
    return { model: MODELS[model].id, effort };
  }

  /** Its engine is not there, or its plan is spent: the worker waits, and nothing of it is used up. */
  private heldByEngine(clot: string): boolean {
    return (this.onEngine(clot) && !this.d.engine!.ready(clot)) || (!this.sharesPlan(clot) && (this.spent.get(clot) ?? 0) > this.d.now());
  }

  private heldByMove(w: WorkerRow): boolean {
    const moving = this.d.engine?.moving?.(w.clot);
    return moving === "all" || (moving === "new" && !this.hasPlace(w));
  }

  /** Resolves once no turn of these Clots' workers is running. */
  async ended(clots: () => string[]): Promise<void> {
    for (;;) {
      const mine = [...this.live.entries()].filter(([id]) => clots().includes(this.d.store.getWorker(id)?.clot ?? ""));
      if (mine.length === 0) return;
      // One that is still being prepared has no turn to wait for yet.
      await Promise.race([...mine.flatMap(([, slot]) => slot.done ?? []), new Promise((resolve) => setTimeout(resolve, 1_000))]);
    }
  }

  /** The Clot moves to another engine, in the transaction of the switch: each of its workers begins a new session with its next turn. */
  move(clot: string): void {
    for (const w of this.d.store.listedWorkers(clot)) if (w.started) this.d.store.setState(afresh(w.id), "1");
  }

  /** The engine is there again: its workers start a few seconds apart. */
  engineBack(): void {
    this.pacing = true;
    this.dispatch();
  }

  /** Keeps the workers of one Clot, on a plan of its own, until that plan's limit ends. */
  holdSpent(clot: string, resetsAt: number): void {
    const until = resetsAt * 1000;
    if ((this.spent.get(clot) ?? 0) >= until) return;
    this.spent.set(clot, until);
    this.d.after(Math.max(0, until - this.d.now()), () => {
      if (this.spent.get(clot) !== until) return;
      this.spent.delete(clot);
      for (const w of this.d.store.workersWithStatus("idle")) if (w.clot === clot && w.interrupted) this.d.store.queueWorker(w.id);
      this.dispatch();
    });
  }

  /** A gate holds, and the worker may not start under it. A follow-up to a worker that already has a place is never held. */
  private heldByGate(w: WorkerRow): boolean {
    return this.sharesPlan(w.clot) && this.gate().holds !== null && !w.gateOk && !this.hasPlace(w);
  }

  /**
   * Keeps every worker off a branch while the daemon commits to it. Undefined while a turn is running on it: it is never
   * cut off for this. Returns what lets the branch go again.
   */
  holdBranch(slug: string, branch: string): (() => void) | undefined {
    const on = [...this.live.keys()].flatMap((id) => this.d.store.getWorker(id) ?? []);
    if (on.some((w) => w.branch === branch && (this.d.repoOf(w.clot) ?? w.prRepo ?? slug) === slug)) return undefined;
    const key = `${slug}\n${branch}`;
    this.heldBranches.set(key, (this.heldBranches.get(key) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = this.heldBranches.get(key)! - 1;
      if (left > 0) this.heldBranches.set(key, left);
      else this.heldBranches.delete(key);
      this.dispatch();
    };
  }

  private branchHeld(w: WorkerRow): boolean {
    return w.branch !== null && this.heldBranches.has(`${this.d.repoOf(w.clot) ?? w.prRepo ?? ""}\n${w.branch}`);
  }

  /** The daemon's commit on the worker's branch that its checkout does not hold. One that cannot be checked counts as missing. */
  private async behind(w: WorkerRow): Promise<string | undefined> {
    const repo = this.d.repoOf(w.clot) ?? w.prRepo;
    const sha = repo === null || w.branch === null ? undefined : this.d.advance?.(repo, w.branch);
    if (sha === undefined) return undefined;
    return (await this.d.container.holdsCommit?.(w.clot, w.worktree, sha).catch(() => false)) ? undefined : sha;
  }

  /** The gate has lifted, or the queue may have changed: look at the queue again. */
  wake(): void {
    this.dispatch();
  }

  private canStartNow(clot: string): boolean {
    return this.ready && !this.pausedFor(clot) && this.live.size < this.d.limit && !this.pacing;
  }

  /** Whether the account's usage limit is in force for the workers. */
  isPaused(): boolean {
    return this.paused();
  }

  /** The account's limit is Claude's. */
  private pausedFor(clot: string): boolean {
    return this.sharesPlan(clot) && this.paused();
  }

  private paused(): boolean {
    return this.pausedUntil !== null && this.pausedUntil > this.d.now();
  }

  /** A worker of this Clot by its ID or the first 8 characters of it. */
  private find(clot: string, id: string): WorkerRow | string {
    const key = id.trim().toLowerCase();
    const matches = this.d.store.workersOf(clot).filter((w) => w.id === key || (key.length >= 8 && w.id.startsWith(key)));
    return matches.length === 1 ? matches[0] : `No worker ${id} here.`;
  }

  private workerOnBranch(repo: string, branch: string): WorkerRow | undefined {
    for (const w of this.d.store.workersOnBranch(branch)) {
      if (w.status === "closed") continue;
      if (this.d.repoOf(w.clot) === repo || (this.d.repoOf(w.clot) === null && (w.prRepo === null || w.prRepo === repo))) return w;
    }
    return undefined;
  }

  /** Whether the worker's place was made: a worktree is made with its first turn. */
  private hasPlace(w: WorkerRow): boolean {
    return w.base !== null || w.started || w.turnSeq > 0;
  }

  /** Starts the queued workers that fit. Only one dispatch runs at a time; a call made meanwhile runs it again. */
  private dispatch(): void {
    if (!this.ready) return;
    if (this.dispatching) {
      this.again = true;
      return;
    }
    this.dispatching = true;
    try {
      do {
        this.again = false;
        const queue = this.d.store.queuedWorkers().filter((w) => this.d.knows(w.clot) && !this.live.has(w.id) && !this.pausedFor(w.clot) && !this.heldByGate(w) && !this.branchHeld(w) && !this.heldByEngine(w.clot) && !this.heldByMove(w));
        if (queue.length === 0) this.pacing = false;
        for (const w of queue) {
          if (this.live.size >= this.d.limit) break;
          if (this.pacing) {
            const wait = this.nextStartAt - this.d.now();
            if (wait > 0) {
              this.paceTimer?.();
              this.paceTimer = this.d.after(wait, () => this.dispatch());
              break;
            }
            this.nextStartAt = this.d.now() + RESTART_PACE_MS;
          }
          // A Teach writer that was queued has already been told it started: a failure in setup goes to its card.
          void this.begin(w).then((failure) => {
            if (failure === undefined) return;
            if (this.d.teach?.owns(w.id)) return this.endTeach(w, false, failure);
            // A worker the start itself could not start is told to the main session by the tool's answer; one that waited in the queue is told here.
            if (this.d.store.getWorker(w.id)?.status === "failed") this.tellMain(w, `worker:${w.id}:failed`, `[Worker ${shortId(w.id)}, "${w.title}", failed to start: ${failure}. Sent by the daemon.]`);
          });
        }
      } while (this.again);
    } finally {
      this.dispatching = false;
    }
  }

  /**
   * Runs one turn of a worker. Takes its place before the first await, so that nothing can start
   * the same worker twice or go over the limit. Returns why it could not start, if it could not.
   */
  private async begin(w: WorkerRow): Promise<string | undefined> {
    const { store } = this.d;
    const used = new Set([...this.live.values()].map((s) => s.place));
    let place = 0;
    while (used.has(place)) place += 1;
    const slot: Slot = { place, buffer: new ReportBuffer(), lastStep: w.lastStep, timedOut: false, cancel: [], pushed: [] };
    this.live.set(w.id, slot);
    store.setWorker(w.id, { status: "running" });

    // A stop or a closed pull request can come during any await below. They set the status first,
    // so it is checked after each: the turn does not start, and a worktree made meanwhile goes.
    const cancelled = async (made: boolean): Promise<boolean> => {
      if (store.getWorker(w.id)!.status === "running") return false;
      this.live.delete(w.id);
      if (made) await this.d.container.removeWorktree(w.clot, w.worktree).catch((error) => console.error(`[${w.clot}] removing worker ${w.id}'s worktree failed:`, error));
      this.dispatch();
      return true;
    };

    let worker = w;
    try {
      if (!this.hasPlace(w)) {
        const noRepo = this.d.repoOf(w.clot) === null;
        const base = noRepo ? null : await this.d.container.defaultBranch(w.clot);
        if (await cancelled(false)) return undefined;
        await this.d.container.addWorktree(w.clot, { workerId: w.id, branch: w.branch, base });
        store.setWorker(w.id, { base });
        if (await cancelled(true)) return undefined;
        worker = store.getWorker(w.id)!;
      } else if (await this.closedOnGithub(w)) {
        return "its pull request was merged or closed";
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (await cancelled(false)) return undefined;
      this.live.delete(w.id);
      store.setWorker(w.id, { status: "failed", failure: reason });
      this.dispatch();
      return reason;
    }
    if (await cancelled(false)) return undefined;

    const first = worker.turnSeq === 0 && !worker.started;
    // Of a Clot that moved to another engine, which has no record of the session, or an old one: the worker begins again from its brief.
    const left = store.getState(afresh(w.id)) !== undefined;
    if (left && !this.onEngine(w.clot)) await this.d.container.removeSession?.(w.clot, w.id).catch((error) => console.error(`[${w.clot}] removing worker ${w.id}'s old session failed:`, error));
    // The engine may still hold the one from before the worker left it: it gets another there, and its cost goes on.
    if (left && this.onEngine(w.clot) && store.engine.get(w.id)) store.engine.begin(w.id, w.clot);
    const resume = !left && (worker.started || (!this.onEngine(w.clot) && (await this.d.container.sessionExists(w.clot, w.id).catch(() => false))));
    if (await cancelled(false)) return undefined;
    const missing = await this.behind(worker);
    if (await cancelled(false)) return undefined;
    const waiting = store.takeWorkerMessages(w.id);
    const messages = left ? [this.startAgainNote(worker, MOVED), ...waiting] : waiting;
    /** The new session has begun: from here on it is the worker's. */
    const begun = () => {
      if (store.getState(afresh(w.id)) !== undefined) store.deleteState(afresh(w.id));
    };
    const seq = worker.turnSeq + 1;
    store.setWorker(w.id, { asked: null, interrupted: false, turnSeq: seq, idleSince: null });
    const repo = this.d.repoOf(w.clot);
    const branch = worker.branch ?? "";
    // The worker shares the main session's memory folder, which the daemon writes between turns: brought up to date first.
    await this.d.memory?.beforeTurn(w.clot).catch((error) => console.error(`[${w.clot}] syncing global memories failed:`, error));
    if (await cancelled(false)) return undefined;
    slot.handle = this.d.runnerFor(w.clot).startTurn({
      role: "worker",
      ...(resume ? { resume: w.id } : { newSessionId: w.id }),
      prompt: workerPrompt({ interrupted: !left && worker.interrupted, brief: first ? worker.brief : undefined, messages: missing === undefined ? messages : [`${FROM_DAEMON}\n${advanceNote(missing, branch)}`, ...messages], continueText: this.onEngine(w.clot) ? GO_ON_TEXT : CONTINUE_TEXT }),
      ...this.runsOn(worker),
      cwd: worker.worktree,
      systemPrompt: (repo === null ? noRepoWorkerSystemPrompt(w.clot, branch) : workerSystemPrompt(w.clot, branch)) + (this.d.promptNote?.() ?? ""),
      guard: { branch: worker.branch, base: worker.base, repo, behind: async () => { const sha = await this.behind(worker); return sha === undefined ? undefined : advanceNote(sha, branch); } },
      workerTools: {
        askMain: async ({ question }) => this.askMain(w.id, question),
        listWorkers: async () => this.listFor(w.clot, w.id),
        messageWorker: ({ id, text }) => this.messageFrom(w.clot, w.id, id, text),
        ...this.d.tools?.(this.context(worker)),
      },
      ...(this.d.calls ? { calls: this.d.calls(w.clot, { id: w.id, title: worker.title, outsider: worker.outsider, turn: seq, worktree: worker.worktree }) } : {}),
      env: { PORT: String(4100 + 10 * place) },
      onText: (text) => {
        begun();
        slot.buffer.onText(text);
      },
      onStep: (step) => {
        begun();
        slot.buffer.onStep();
        slot.lastStep = step;
        store.setWorker(w.id, { lastStep: step });
      },
    });
    slot.cancel.push(
      this.d.after(TIME_LIMIT_MS, () => {
        slot.timedOut = true;
        slot.handle?.stop();
      }),
    );
    slot.done = slot.handle.done.then(
      (result) => {
        if (result.ok || result.responded) begun();
        // The note on the move is written again for a turn that did not reach the session.
        return this.finish(w.id, seq, slot, result, waiting);
      },
      (error) => console.error(`[${w.clot}] worker ${w.id}:`, error),
    );
    return undefined;
  }

  /**
   * The turn a worker's tools are made for: the kind and events of the main-session turn that started it, and its own outsider mark (it
   * carries any outsider text it was told since). One started before workers kept their origin counts as a worker-report turn.
   */
  private context(w: WorkerRow): TurnContext {
    const events = (w.origin?.events ?? []).flatMap((id) => this.d.store.getEvent(id) ?? []);
    return {
      clot: w.clot,
      kind: w.origin?.kind ?? "worker",
      outsider: w.outsider,
      ...(events.length === 1 ? { event: events[0] } : events.length > 1 ? { digest: events } : {}),
      worker: { id: w.id, title: w.title, ...(this.d.teach?.owns(w.id) ? { dryRun: true } : {}) },
    };
  }

  /** Writes what a turn's end means, in one transaction with the row for the main session, then starts the next worker. */
  private async finish(id: string, seq: number, slot: Slot, result: TurnResult, messages: string[]): Promise<void> {
    const { store } = this.d;
    for (const cancel of slot.cancel) cancel();
    this.live.delete(id);
    const waited = this.endsWaiting.delete(id);
    const w = store.getWorker(id)!;
    // Booked first: the turn cost what it cost whatever became of the worker.
    await this.d.book?.({ clot: w.clot, who: `worker:${id}`, sessionId: id, total: result.totalCostUsd }).catch((error) => console.error(`[${w.clot}] booking worker ${id}'s cost failed:`, error));
    // A global memory the worker wrote spreads, or is asked about when it carries outsider text, as one from a main-session turn does.
    await this.d.memory?.afterTurn(w.clot, { outsider: w.outsider }).catch((error) => console.error(`[${w.clot}] checking global memories after worker ${id} failed:`, error));
    try {
      if (result.compactions) store.setWorker(id, { compactions: w.compactions + result.compactions });
      if (w.status !== "running") return;

      const unsent = new Set(result.undelivered ?? []);
      const lost = slot.pushed.filter(({ id }) => unsent.has(id)).map(({ text }) => text);

      if (result.interrupted && !slot.timedOut) {
        // An outage, not a failure: what it was to read goes back, unless its session has it, and it runs again when it can.
        const reached = result.responded === true;
        for (const message of reached ? lost : [...messages, ...lost]) store.addWorkerMessage(id, message);
        store.setWorker(id, { status: "idle", interrupted: reached || w.interrupted, started: w.started || reached, ...(reached ? {} : { turnSeq: seq - 1 }) });
        store.queueWorker(id);
        return;
      }
      if (result.missing) {
        // Its session is gone from the engine: a new one gets what it needs to go on.
        for (const message of [this.startAgainNote(w), ...messages, ...lost]) store.addWorkerMessage(id, message);
        store.setWorker(id, { status: "idle", interrupted: false, started: false });
        store.queueWorker(id);
        return;
      }
      const started = w.started || result.responded === true || result.ok;
      const name = `"${w.title}"`;
      const rowId = `worker:${id}:${seq}`;
      const unheard = !result.limit && !slot.timedOut && !result.ok && !result.responded;
      // What never reached the session is read by the next turn, and with it what this one was to read and did not.
      for (const message of unheard ? [...messages, ...lost] : lost) store.addWorkerMessage(id, message);

      if (result.limit) {
        store.setWorker(id, { status: "idle", interrupted: true, started, idleSince: this.d.now() });
        const alone = !this.sharesPlan(w.clot);
        const first = alone ? (this.spent.get(w.clot) ?? 0) <= this.d.now() : this.pausedUntil === null || !this.paused();
        // A plan that is that Clot's alone: the others' workers go on.
        if (alone) this.holdSpent(w.clot, result.limit.resetsAt);
        else this.onLimit(result.limit.resetsAt);
        if (first) await this.d.pause(w.clot, result.limit.resetsAt);
        // After the pause, so the Clot does not start a turn into the limit. The row waits for the reset, and the worker carries on by itself then.
        if (!this.d.teach?.owns(id)) this.tellMain(w, rowId, `[Worker ${shortId(id)}, ${name}, was cut off by the usage limit. It carries on by itself after the reset at ${this.clock(result.limit.resetsAt * 1000)}. Sent by the daemon.]`);
        return;
      }

      if (!result.ok && !slot.timedOut && !result.responded) {
        // Nothing came back: Docker, the container or the spawn. Tried again later, with what it was to read.
        const retries = w.retries + 1;
        if (retries <= RETRY_MS.length) {
          // The turn did not happen: the next one is the same turn again, with the same brief.
          store.setWorker(id, { status: "idle", interrupted: w.interrupted, retries, started, turnSeq: seq - 1 });
          this.d.after(RETRY_MS[retries - 1], () => {
            if (store.getWorker(id)?.status !== "idle") return;
            store.queueWorker(id);
            this.dispatch();
          });
          return;
        }
        if (this.d.teach?.owns(id)) {
          await this.endTeach(w, false, "its session could not be started");
          return;
        }
        this.toMainAndSet(w, rowId, `[Worker ${shortId(id)}, ${name}, failed: its session could not be started.]`, { status: "failed", failure: "its session could not be started", retries });
          return;
      }

      if (slot.timedOut || !result.ok) {
        const reason = slot.timedOut ? "ran past 90 minutes" : "its session ended with an error";
        if (this.d.teach?.owns(id)) {
          await this.endTeach(w, false, reason);
          return;
        }
        this.toMainAndSet(w, rowId, `[Worker ${shortId(id)}, ${name}, failed: ${reason}.]`, { status: "idle", started, retries: 0, idleSince: this.d.now() });
          return;
      }

      // The turn ended waiting on the user: the worker is resumed with the outcome, and nothing is reported for it.
      if (waited && w.asked === null) {
        store.setWorker(id, { status: "idle", started, retries: 0, idleSince: this.d.now() });
        // Still waiting on the user's answer, so `waiting` stays (no retirement); an answer that came meanwhile ends it.
        if (store.hasWorkerMessages(id)) this.waiting.delete(id);
        return;
      }

      // A Teach writer's report is for its card: the main session never hears of it.
      if (this.d.teach?.owns(id)) {
        await this.endTeach(w, w.asked === null, w.asked ?? slot.buffer.report());
        return;
      }

      // A widget in a report is for nobody: it reaches the main session as source, with a line saying so. The main session writes its own.
      const rawReport = slot.buffer.report();
      const shownReport = demoteFences(rawReport);
      const report = shownReport === rawReport ? rawReport : `${shownReport}

${WORKER_WIDGET_LINE}`;
      // The link is a hint until GitHub confirms it: it gives a worker of a Clot with no repository the repository to ask
      // about, so a missed webhook is still caught by the hourly check.
      const link = w.prUrl === null ? prLink(report) : undefined;
      const parsed = link === undefined ? undefined : /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(link);
      const fromLink = parsed ? { prUrl: link, prRepo: w.prRepo ?? parsed[1].toLowerCase(), prNumber: Number(parsed[2]) } : {};
      const change = { status: "idle" as const, started, retries: 0, idleSince: this.d.now(), ...fromLink };
      if (w.asked !== null) {
        const under = report.trim() === "" ? "" : `\n\n[What it wrote after asking:]\n${report}`;
        this.toMainAndSet(w, rowId, `[Question from worker ${shortId(id)}, ${name}. Answer it with message_worker, or ask the user.]\n${w.asked}${under}`, change);
        return;
      }
      this.toMainAndSet(w, rowId, `[Report from worker ${shortId(id)}, ${name}. Written by your worker, not by the user.]\n${report}`, change);
    } finally {
      const now = store.getWorker(id)!;
      if (now.status === "idle" && store.hasWorkerMessages(id) && now.retries === 0) store.queueWorker(id);
      const repo = this.d.repoOf(now.clot) ?? now.prRepo;
      // Told before the next turn starts, so that a commit waiting for the branch gets its moment.
      if (repo !== null) this.d.yielded?.(repo);
      this.dispatch();
    }
  }

  /** The worker's new state and the main session's row, written together, then the main session is woken. */
  private toMainAndSet(w: WorkerRow, rowId: string, text: string, change: Parameters<Store["setWorker"]>[1]): void {
    const { store } = this.d;
    const session = store.activeSession(w.clot);
    store.inTransaction(() => {
      store.setWorker(w.id, change);
      if (session) this.enqueueFor(w.id, rowId, text);
    });
    this.d.kick(w.clot);
  }

  /** A row for the main session about a worker's end that changes nothing in the worker's own row, then the main session is woken. Once per `rowId`. */
  private tellMain(w: WorkerRow, rowId: string, text: string): void {
    const { store } = this.d;
    if (!store.activeSession(w.clot)) return;
    store.inTransaction(() => this.enqueueFor(w.id, rowId, text));
    this.d.kick(w.clot);
  }

  /** The row itself, in the caller's transaction. It says, once, when the worker's context was compacted since the last one. */
  private enqueueFor(id: string, rowId: string, text: string): void {
    const { store } = this.d;
    const now = store.getWorker(id)!;
    const told = now.compactions === 0 ? text : text.replace(/^.*/, (heading) => `${heading}\n${compactedLine(now.compactions)}`);
    const stored = store.enqueue({ id: rowId, clot: now.clot, text: told, receivedAt: this.d.now(), kind: "worker", workerId: id, outsider: now.outsider, handoffId: now.handoffId });
    if (stored && now.compactions > 0) store.setWorker(id, { compactions: 0 });
  }

  private clock(ms: number): string {
    return new Intl.DateTimeFormat("en-GB", { timeZone: this.d.timeZone ?? "UTC", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
  }

  /** Stops the worker's live turn, if it has one, and waits for its end. */
  private async endLive(id: string): Promise<void> {
    const slot = this.live.get(id);
    if (!slot) return;
    slot.handle?.stop();
    await slot.done;
  }

  /** A worker's tabs close and its saved screenshots (`~/checks/<id>`) go with its worktree. */
  private async releaseBrowser(w: WorkerRow): Promise<void> {
    if (!this.d.browser) return;
    await this.d.browser.closeOwner(w.clot, w.id).catch((error) => console.error(`[${w.clot}] closing worker ${w.id}'s tabs failed:`, error));
    await this.d.browser.removeChecks(w.clot, w.id).catch((error) => console.error(`[${w.clot}] removing worker ${w.id}'s screenshots failed:`, error));
  }

  /** A Teach writer is done, whatever came of it: its card is told, and its worktree and tabs go with no note in the chat. */
  private async endTeach(w: WorkerRow, ok: boolean, text: string): Promise<void> {
    this.d.store.setWorker(w.id, { status: "closed", started: true });
    await this.d.teach!.report(w.id, { ok, text }).catch((error) => console.error(`[${w.clot}] reporting Teach worker ${w.id} failed:`, error));
    await this.d.container.removeWorktree(w.clot, w.worktree).catch((error) => console.error(`[${w.clot}] removing worker ${w.id}'s worktree failed:`, error));
    await this.releaseBrowser(w);
  }

  private async close(w: WorkerRow, note: string): Promise<void> {
    this.d.store.setWorker(w.id, { status: "closed" });
    await this.endLive(w.id);
    await this.d.container.removeWorktree(w.clot, w.worktree).catch((error) => console.error(`[${w.clot}] removing worker ${w.id}'s worktree failed:`, error));
    await this.releaseBrowser(w);
    this.d.store.addNote(w.clot, note);
    this.dispatch();
  }

  /** The usage limit has reset: every worker it cut off carries on. */
  private resumeAfterLimit(): void {
    this.pausedUntil = null;
    this.d.store.setState(PAUSE_KEY, "0");
    for (const w of this.d.store.workersWithStatus("idle")) if (w.interrupted) this.d.store.queueWorker(w.id);
    this.dispatch();
  }

  /** Asks GitHub about a worker's pull request. True when it was merged or closed, and the worker has been closed. */
  private async closedOnGithub(w: WorkerRow): Promise<boolean> {
    const repo = this.d.repoOf(w.clot) ?? w.prRepo;
    if (!this.d.prsForBranch || w.branch === null || repo === null) return false;
    const found = await this.d.prsForBranch(w.clot, w.branch, repo).catch(() => undefined);
    // A fork's branch can have the same name: only the repository's own pull requests count,
    // and the one the worker is known to have comes first.
    const own = (found ?? []).filter((pr) => pr.isCrossRepository !== true).sort((a, b) => b.number - a.number);
    const pr = own.find((p) => p.number === w.prNumber) ?? own[0];
    if (!pr) return false;
    if (pr.state === "OPEN") {
      if (w.prNumber !== pr.number) this.d.store.setWorker(w.id, { prNumber: pr.number, prUrl: pr.url, prRepo: repo });
      return false;
    }
    if (this.live.get(w.id)?.handle === undefined) this.live.delete(w.id);
    await this.closeForPullRequest(w);
    return true;
  }

  /** A missed webhook is not sent again, so GitHub is asked about every listed worker's pull request. */
  private async reconcile(): Promise<void> {
    for (const w of this.listedEverywhere()) {
      if (this.live.has(w.id)) continue;
      await this.closedOnGithub(w).catch((error) => console.error(`[${w.clot}] checking worker ${w.id}'s pull request failed:`, error));
    }
  }

  /** A worker idle for a week with no pull request is closed. */
  private async expire(): Promise<void> {
    for (const w of this.d.store.workersWithStatus("idle")) {
      if (w.prUrl !== null || w.idleSince === null || this.d.now() - w.idleSince < IDLE_EXPIRY_MS) continue;
      await this.close(w, `Worker ${shortId(w.id)} "${w.title}" was idle for 7 days with no pull request, so it was closed and its worktree removed.`);
    }
  }

  private listedEverywhere(): WorkerRow[] {
    const { store } = this.d;
    return [...store.workersWithStatus("queued"), ...store.workersWithStatus("idle"), ...store.workersWithStatus("running")];
  }
}

/** What a worker is told of a commit the daemon made on its branch, and what a push without it is refused with. */
const advanceNote = (sha: string, branch: string) => `The user approved a change to the project's own guidance, and it was committed to your branch as ${sha.slice(0, 12)}. Bring it in before you change or push anything: \`git fetch origin ${branch}\` and \`git rebase origin/${branch}\`. Keep that commit as it is.`;

/** How a worker is named to the main session and the user: the first 8 characters of its ID. */
export function shortId(id: string): string {
  return id.slice(0, 8);
}
