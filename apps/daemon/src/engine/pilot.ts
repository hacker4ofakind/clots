import type { RunnerOptions } from "../agent/runner.js";
import { roleOfModel, WORKER_ROLES, type Plan, type RoleChoices, type WorkerRole } from "../models.js";
import { EngineApiError } from "./api.js";
import { ChatGptLogin } from "./chatgpt-login.js";
import { ClotTools } from "./clot-tools.js";
import { EngineContainer, PROBE_FOLDER, type EngineStateName } from "./container.js";
import { EngineHub } from "./events.js";
import { EngineFolders, type FolderKind, type FoldersOptions } from "./folder.js";
import { engineModel, PROVIDERS, type EngineModel } from "./models.js";
import { EngineRunner, type EngineRunnerDeps } from "./runner.js";
import type { EngineSessions } from "./sessions.js";

/** As it stands for the Clots of one plan. `signed-out`: it runs, and their turns wait for a sign-in to ChatGPT. */
export type EngineState = { state: "off" | "ready" | "restarting" | "failed" | "signed-out"; reason?: string };

/** An outage shorter than this is not shown. */
const SHOW_AFTER_MS = 5_000;
const SIGN_IN_POLL_MS = 5_000;
/** How long a change of the Claude sign-in waits for running turns. */
const QUIET_MS = 2 * 60_000;
/** How long the engine may take to run as it is to, running turns included. */
const REMAKE_MS = 6 * 60_000;
/** How long Claude's models may take to be listed before that is called a failure. */
const CLAUDE_MS = 60_000;
/** How long turns wait after a refused sign-in. */
const SIGN_IN_RETRY_MS = 5 * 60_000;

export interface PilotOptions {
  /** The plan of each Clot, and the plans of those that run on the engine. Read at each use. */
  planOf(clot: string): Plan;
  plans(): Plan[];
  sessions: EngineSessions;
  container: ConstructorParameters<typeof EngineContainer>[0];
  folders: Omit<FoldersOptions, "source" | "write" | "models" | "plan">;
  /** What is chosen for each kind of work on a plan, read at each use. */
  models(plan: Plan): RoleChoices;
  /** What turns run on, for tests. */
  modelOf?: EngineRunnerDeps["modelOf"];
  /** The docker name of a Clot's container and its helper, for tests. */
  containerOf?: (clot: string) => string;
  tools?: ClotTools;
  /** Where what is known of the ChatGPT account is kept, for after a restart. Absent: nowhere. */
  account?: { get(): string | undefined; set(value: string): void };
  /** The state changed for the Clots of a plan, for the web app. */
  onState(state: EngineState, plan: Plan): void;
  /** The ChatGPT plan said how much of it is used. */
  onUsage?(): void;
  /** The engine has started, or one that ran was joined. */
  onUp?(): void;
  /** The turns of a plan's Clots can start again. */
  onReady(plan: Plan): void;
  log?: (line: string) => void;
  showAfterMs?: number;
  signInRetryMs?: number;
  quietMs?: number;
}

/**
 * The engine under every Clot that runs on it, and how it stands for each plan: one plan's sign-in holds back the Clots on that plan
 * alone. It is started beside the daemon and never holds it up.
 */
export class EnginePilot {
  readonly hub: EngineHub;
  private engine: EngineContainer;
  /** Signing in to ChatGPT from the app. */
  readonly login: ChatGptLogin;
  private now: Record<Plan, EngineState> = { claude: { state: "ready" }, chatgpt: { state: "ready" } };
  /** Whether Claude's models are there to run on. */
  private claude = false;
  private signedIn = false;
  private emailOf: string | undefined;
  /** It is about to be started again, and no turn starts before that. */
  private renewing = false;
  /** Counts the looks for a sign-in: an earlier one, or one from before a sign-out, says nothing any more. */
  private looks = 0;
  /** Told why the engine cannot be started, while somebody waits for it. */
  private failing: ((reason: string) => void) | undefined;
  private showing: NodeJS.Timeout | undefined;
  private connecting: NodeJS.Timeout | undefined;
  private asking: NodeJS.Timeout | undefined;

  constructor(private o: PilotOptions) {
    const tools = o.tools ?? new ClotTools();
    this.engine = new EngineContainer({ log: o.log, ...o.container, onState: (state, reason) => this.changed(state, reason) });
    const folders = new EngineFolders({ ...o.folders, source: tools, write: (folder, files) => this.engine.writeFolder(folder, files), plan: o.planOf, models: (clot, kind) => this.ranks(clot, kind) });
    this.hub = new EngineHub({ engine: this.engine, sessions: o.sessions, folders, tools, container: o.containerOf, log: o.log });
    try {
      const kept = JSON.parse(o.account?.get() ?? "{}") as { email?: string; plan?: EngineHub["plan"] };
      this.emailOf = kept.email;
      this.hub.plan = Array.isArray(kept.plan) ? kept.plan : [];
    } catch {
      // Known again with the next sign-in and turn.
    }
    this.hub.onPlan = () => {
      this.keepAccount();
      o.onUsage?.();
    };
    this.login = new ChatGptLogin({
      api: (method, at, body) => this.hub.api(method, at, { ...(body === undefined ? {} : { body }), folder: PROBE_FOLDER }),
      onSignedIn: () => void this.lookForSignIn(),
      log: (line) => this.log(line),
    });
    this.engine.onUp(() => {
      this.renewing = false;
      this.o.onUp?.();
      if (this.serves("chatgpt")) void this.lookForSignIn();
      if (this.serves("claude")) void this.connectClaude();
    });
    this.engine.onDown(() => {
      this.signedIn = this.claude = false;
      clearTimeout(this.connecting);
      clearTimeout(this.asking);
      this.looks += 1;
      this.login.lost();
    });
  }

  private log(line: string): void {
    (this.o.log ?? ((text) => console.log(`[engine] ${text}`)))(line);
  }

  /** Begins to start the engine, and returns at once. */
  start(): void {
    this.outage();
    this.engine.start().catch(() => undefined);
  }

  serves(plan: Plan): boolean {
    return this.o.plans().includes(plan);
  }

  /** What an agent's file means by one of Claude's ranks: that model, at the effort of the session's kind of work, or the one chosen for its kind of work on another plan. */
  private ranks(clot: string, kind: FolderKind): Record<WorkerRole, EngineModel> {
    const plan = this.o.planOf(clot);
    const choices = this.o.models(plan);
    if (plan === "claude") {
      const { effort } = choices[kind === "main" ? "main" : "everyday"];
      const ranks = (["opus", "sonnet", "haiku"] as const).map((model) => [roleOfModel(model), engineModel({ model, effort })]);
      return Object.fromEntries(ranks) as Record<WorkerRole, EngineModel>;
    }
    return Object.fromEntries(WORKER_ROLES.map((role) => [role, engineModel(choices[role])])) as Record<WorkerRole, EngineModel>;
  }

  /** Whether a turn of a Clot on this plan can start now. */
  ready(plan: Plan): boolean {
    return this.engine.current !== undefined && !this.renewing && (plan === "claude" ? this.claude : this.signedIn);
  }

  state(plan: Plan): EngineState {
    return this.now[plan];
  }

  /** Starts the engine again for a changed Claude sign-in, once the running turns have ended; those that take long are ended, and go on after it. */
  renew(): void {
    if (this.renewing || this.engine.current === undefined) return;
    this.renewing = true;
    this.outage();
    void this.hub.quiet(this.o.quietMs ?? QUIET_MS).then(() => this.engine.restart("it is started again for the Claude sign-in"));
  }

  /**
   * Has the engine run as its container is to be made now, which a change of who uses the Claude sign-in changes: one that runs otherwise is
   * made anew, between turns. Resolves once it is up, and throws the reason when it is not in this time.
   */
  async remake(ms = REMAKE_MS): Promise<void> {
    const end = Date.now() + ms;
    await this.started(end);
    if (await this.engine.asWanted()) return;
    this.renewing = true;
    this.outage();
    await this.hub.quiet(Math.min(this.o.quietMs ?? QUIET_MS, Math.max(0, end - Date.now())));
    this.engine.restart("it is made anew for the Claude sign-in");
    await this.started(end);
  }

  private started(end: number): Promise<void> {
    let up = false;
    return this.within(end, () => up, () => this.engine.start().then(() => (up = true)));
  }

  /** The same, until turns on this plan can run. */
  async bring(plan: Plan, ms = REMAKE_MS): Promise<void> {
    const end = Date.now() + ms;
    await this.remake(ms);
    // One that was up already, and as wanted, has not been looked at for a plan that is new to it.
    if (plan === "claude" && !this.claude) void this.connectClaude();
    await this.within(end, () => this.ready(plan));
  }

  private async within(end: number, done: () => boolean, begin?: () => Promise<unknown>): Promise<void> {
    let reason: string | undefined;
    this.failing = (said) => (reason = said);
    try {
      void begin?.().catch(() => undefined);
      while (!done()) {
        if (reason !== undefined) throw new Error(reason);
        if (Date.now() > end) throw new Error("it did not get ready in time");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      this.failing = undefined;
    }
  }

  /** Ends the engine: no Clot runs on it any more. */
  async stop(): Promise<void> {
    clearTimeout(this.showing);
    this.showing = undefined;
    this.renewing = false;
    await this.hub.quiet(this.o.quietMs ?? QUIET_MS);
    await Promise.race([this.hub.endAll(), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    await this.engine.stop();
  }

  /** Puts a folder in place that is no Clot's. */
  writeFolder(folder: string, files: Record<string, string>): Promise<void> {
    return this.engine.writeFolder(folder, files);
  }

  /** Claude's own sign-in is the daemon's to look after (`onAuthError` of the options). */
  runner(options: RunnerOptions): EngineRunner {
    const chatgpt = this.o.planOf(options.clot) === "chatgpt";
    return new EngineRunner({ ...options, ...(chatgpt ? { onAuthError: () => this.signedOut() } : {}) }, { hub: this.hub, ...(this.o.modelOf ? { modelOf: this.o.modelOf } : {}) });
  }

  /** Whose ChatGPT account it is signed in to, when that is known. */
  email(): string | undefined {
    return this.emailOf;
  }

  private keepAccount(): void {
    this.o.account?.set(JSON.stringify({ ...(this.emailOf === undefined ? {} : { email: this.emailOf }), plan: this.hub.plan }));
  }

  /** Looks whose login it is. Another account's use is not this one's. */
  private async readAccount(): Promise<void> {
    const mine = this.looks;
    const email = await this.engine.chatGptEmail().catch(() => undefined);
    // Of a sign-in, or an engine, that has been replaced since.
    if (this.looks !== mine || !this.signedIn) return;
    if (email === undefined || email === this.emailOf) return;
    if (this.emailOf !== undefined) this.hub.plan = [];
    this.emailOf = email;
    this.keepAccount();
    // Told again though the state is the same: the page shows whose it is.
    this.o.onState(this.now.chatgpt, "chatgpt");
  }

  /** Whether the engine is up, signed in or not: it can be signed in to. */
  up(): boolean {
    return this.engine.current !== undefined;
  }

  /** Claude's models are listed only once its provider was connected, and that only once the folder's plugins have loaded: for each start. */
  private async connectClaude(): Promise<void> {
    const engine = this.engine.current;
    const over = () => engine === undefined || this.engine.current !== engine;
    const began = Date.now();
    let connected = false;
    const look = async (): Promise<void> => {
      if (over()) return;
      try {
        if (!connected) await this.hub.api("POST", "/api/integration/claude-agent/connect/external", { body: { methodID: "claude-login" }, folder: PROBE_FOLDER });
        connected = true;
        const { data } = await this.hub.api<{ data: { providerID: string }[] }>("GET", "/api/model", { folder: PROBE_FOLDER });
        if (data.some((one) => one.providerID === PROVIDERS.claude)) {
          await this.hub.heard();
          if (over()) return;
          this.claude = true;
          this.show("claude", { state: "ready" });
          this.o.onReady("claude");
          return;
        }
      } catch {
        // Too early: it is asked again.
      }
      if (over()) return;
      if (Date.now() - began > CLAUDE_MS) {
        this.failing?.("it does not offer Claude's models. Check the Claude sign-in under Settings › Models");
        this.show("claude", { state: "failed", reason: "it does not offer Claude's models. Check the Claude sign-in under Settings › Models" });
      }
      this.connecting = setTimeout(() => void look(), 500);
    };
    await look();
  }

  /** Signs out of ChatGPT: turns wait until someone signs in again. */
  async signOut(): Promise<void> {
    this.looks += 1;
    clearTimeout(this.asking);
    try {
      await this.login.signOut();
    } catch (error) {
      if (!this.signedIn && !this.login.signingOut) void this.lookForSignIn();
      throw error;
    }
    this.signedIn = false;
    this.emailOf = undefined;
    this.hub.plan = [];
    this.keepAccount();
    this.show("chatgpt", { state: "signed-out" });
    void this.lookForSignIn();
  }

  private show(plan: Plan, state: EngineState): void {
    const { [plan]: now } = this.now;
    if (state.state === now.state && state.reason === now.reason) return;
    this.now[plan] = state;
    this.o.onState(state, plan);
  }

  private showAll(state: EngineState, unless?: (now: EngineState) => boolean): void {
    clearTimeout(this.showing);
    this.showing = undefined;
    for (const plan of this.o.plans()) if (!unless?.(this.now[plan])) this.show(plan, state);
  }

  private outage(): void {
    if (this.showing !== undefined) return;
    // A plan whose turns can start again by then was not held up long enough to say so, and a failure stays told.
    this.showing = setTimeout(() => {
      this.showing = undefined;
      if (this.engine.current === undefined) this.showAll({ state: "restarting" }, (now) => now.state === "failed");
      else for (const plan of this.o.plans()) if (!this.ready(plan) && this.now[plan].state === "ready") this.show(plan, { state: "restarting" });
    }, this.o.showAfterMs ?? SHOW_AFTER_MS);
  }

  private changed(state: EngineStateName, reason?: string): void {
    if (state === "restarting") this.outage();
    if (state === "failed") this.failing?.(reason ?? "the reason is not known");
    if (state === "failed") this.showAll({ state: "failed", reason: reason ?? "the reason is not known" });
  }

  /** An engine that is up but signed out is there to be signed in to; turns wait. */
  private async lookForSignIn(): Promise<void> {
    clearTimeout(this.asking);
    const mine = (this.looks += 1);
    // The engine may have come up again meanwhile: whoever signs out looks once that is over.
    if (this.login.signingOut) return;
    const engine = this.engine.current;
    const over = () => this.engine.current !== engine || this.looks !== mine;
    if (!engine) return;
    const listed = async () => (await this.hub.api<{ data: { id: string; providerID: string }[] }>("GET", "/api/model", { folder: PROBE_FOLDER })).data.some((one) => one.providerID === PROVIDERS.chatgpt) && (this.o.modelOf !== undefined || (await this.login.connections()).length > 0);
    const told = Date.now();
    let said = false;
    const look = async (): Promise<void> => {
      if (over()) return;
      const there = await listed().catch(() => false);
      if (over()) return;
      if (there) {
        await this.hub.heard().catch(() => undefined);
        if (over()) return;
        this.signedIn = true;
        this.show("chatgpt", { state: "ready" });
        void this.readAccount();
        this.o.onReady("chatgpt");
        return;
      }
      // The models are listed some seconds after the start: only then is their absence a sign.
      if (!said && Date.now() - told > 30_000) {
        said = true;
        this.log("it is not signed in to ChatGPT. Sign in under Settings › Models.");
        this.show("chatgpt", { state: "signed-out" });
      }
      this.asking = setTimeout(() => void look(), said ? SIGN_IN_POLL_MS : 500);
    };
    await look();
  }

  /** Deletes what the engine need not keep any more. */
  async tidy(used: (sessionId: string) => boolean): Promise<void> {
    if (!this.engine.current) return;
    const remove = (id: string) => this.hub.api("DELETE", `/api/session/${id}`).then(() => undefined, (error) => (error instanceof EngineApiError && error.status === 404 ? undefined : Promise.reject(error)));
    const count = await this.o.sessions.tidy({ now: Date.now(), used, remove });
    if (count > 0) this.log(`deleted ${count} sessions that ended more than 30 days ago`);
  }

  private signedOut(): void {
    this.log("its ChatGPT sign-in was refused. Sign in again under Settings › Models.");
    if (!this.signedIn) return;
    this.signedIn = false;
    this.show("chatgpt", { state: "signed-out" });
    // Nothing tells of a new sign-in, and a refused one is still listed: after a while the next turn finds out.
    clearTimeout(this.asking);
    this.asking = setTimeout(() => void this.lookForSignIn(), this.o.signInRetryMs ?? SIGN_IN_RETRY_MS);
  }

  /** The daemon stops: its turns are ended, to be taken up again, and the engine goes on. */
  async shutdown(): Promise<void> {
    clearTimeout(this.showing);
    clearTimeout(this.asking);
    clearTimeout(this.connecting);
    this.login.lost();
    await Promise.race([this.hub.endAll(), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    this.hub.close();
    this.engine.detach();
  }
}

