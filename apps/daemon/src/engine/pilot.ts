import type { RunnerOptions } from "../agent/runner.js";
import { MODELS, WORKER_ROLES, type ModelChoice, type RoleChoices, type WorkerRole } from "../models.js";
import { EngineApiError } from "./api.js";
import { ChatGptLogin } from "./chatgpt-login.js";
import { ClotTools } from "./clot-tools.js";
import { EngineContainer, PROBE_FOLDER, type EngineStateName } from "./container.js";
import { EngineHub } from "./events.js";
import { EngineFolders, type FoldersOptions } from "./folder.js";
import { EngineRunner, type EngineRunnerDeps } from "./runner.js";
import type { EngineSessions } from "./sessions.js";

/** A model of the engine, with how hard it thinks. */
export interface EngineModel {
  providerID: string;
  id: string;
  /** "" for a model that has no such choice. */
  variant: string;
}

export const engineModel = ({ model, effort }: ModelChoice): EngineModel => ({ providerID: "openai", id: MODELS[model].id, variant: effort });

/** `signed-out`: it runs, and its turns wait for a sign-in to ChatGPT. */
export type EngineState = { state: "off" | "ready" | "restarting" | "failed" | "signed-out"; reason?: string };

export const TAKEN_CLOT = "Choose a new Clot for the engine test.";
/** An outage shorter than this is not shown. */
const SHOW_AFTER_MS = 5_000;
const SIGN_IN_POLL_MS = 5_000;
/** How long turns wait after a refused sign-in. */
const SIGN_IN_RETRY_MS = 5 * 60_000;

export interface PilotOptions {
  clot: string;
  sessions: EngineSessions;
  container: ConstructorParameters<typeof EngineContainer>[0];
  folders: Omit<FoldersOptions, "source" | "write" | "models">;
  /** What is chosen for each kind of work, read at each use. */
  models(): RoleChoices;
  /** What turns run on, for tests. */
  modelOf?: EngineRunnerDeps["modelOf"];
  /** The docker name of a Clot's container and its helper, for tests. */
  containerOf?: (clot: string) => string;
  tools?: ClotTools;
  /** Where what is known of the ChatGPT account is kept, for after a restart. Absent: nowhere. */
  account?: { get(): string | undefined; set(value: string): void };
  /** The state changed, for the web app. */
  onState(state: EngineState): void;
  /** The plan said how much of it is used. */
  onUsage?(): void;
  /** Turns can start again. */
  onReady(): void;
  log?: (line: string) => void;
  showAfterMs?: number;
  signInRetryMs?: number;
}

/** The engine under the one Clot that tries it. It is started beside the daemon and never holds it up. */
export class EnginePilot {
  readonly clot: string;
  readonly hub: EngineHub;
  private engine: EngineContainer;
  /** Signing in to ChatGPT from the app. */
  readonly login: ChatGptLogin;
  private now: EngineState = { state: "ready" };
  private signedIn = false;
  private emailOf: string | undefined;
  /** Counts the looks for a sign-in: an earlier one, or one from before a sign-out, says nothing any more. */
  private looks = 0;
  private showing: NodeJS.Timeout | undefined;
  private asking: NodeJS.Timeout | undefined;

  constructor(private o: PilotOptions) {
    this.clot = o.clot;
    const tools = o.tools ?? new ClotTools();
    this.engine = new EngineContainer({ log: o.log, ...o.container, onState: (state, reason) => this.changed(state, reason) });
    const folders = new EngineFolders({ ...o.folders, source: tools, write: (folder, files) => this.engine.writeFolder(folder, files), models: () => Object.fromEntries(WORKER_ROLES.map((role) => [role, engineModel(o.models()[role])])) as Record<WorkerRole, EngineModel> });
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
    this.engine.onUp(() => void this.lookForSignIn());
    this.engine.onDown(() => {
      this.signedIn = false;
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

  /** Whether a turn can start now. */
  ready(): boolean {
    return this.engine.current !== undefined && this.signedIn;
  }

  state(): EngineState {
    return this.now;
  }

  runner(options: RunnerOptions): EngineRunner {
    return new EngineRunner({ ...options, onAuthError: () => this.signedOut() }, { hub: this.hub, ...(this.o.modelOf ? { modelOf: this.o.modelOf } : {}) });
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
    this.o.onState(this.now);
  }

  /** Whether the engine is up, signed in or not: it can be signed in to. */
  up(): boolean {
    return this.engine.current !== undefined;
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
    this.show({ state: "signed-out" });
    void this.lookForSignIn();
  }

  private show(state: EngineState): void {
    clearTimeout(this.showing);
    this.showing = undefined;
    if (state.state === this.now.state && state.reason === this.now.reason) return;
    this.now = state;
    this.o.onState(state);
  }

  private outage(): void {
    if (this.showing !== undefined || (this.now.state !== "ready" && this.now.state !== "signed-out")) return;
    this.showing = setTimeout(() => this.show({ state: "restarting" }), this.o.showAfterMs ?? SHOW_AFTER_MS);
  }

  private changed(state: EngineStateName, reason?: string): void {
    if (state === "restarting") this.outage();
    if (state === "failed") this.show({ state: "failed", reason: reason ?? "the reason is not known" });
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
    const listed = async () => (await this.hub.api<{ data: { id: string; providerID: string }[] }>("GET", "/api/model", { folder: PROBE_FOLDER })).data.some((one) => one.providerID === "openai") && (this.o.modelOf !== undefined || (await this.login.connections()).length > 0);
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
        this.show({ state: "ready" });
        void this.readAccount();
        this.o.onReady();
        return;
      }
      // The models are listed some seconds after the start: only then is their absence a sign.
      if (!said && Date.now() - told > 30_000) {
        said = true;
        this.log("it is not signed in to ChatGPT. Sign in under Settings › Models.");
        this.show({ state: "signed-out" });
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
    this.show({ state: "signed-out" });
    // Nothing tells of a new sign-in, and a refused one is still listed: after a while the next turn finds out.
    clearTimeout(this.asking);
    this.asking = setTimeout(() => void this.lookForSignIn(), this.o.signInRetryMs ?? SIGN_IN_RETRY_MS);
  }

  /** The daemon stops: its turns are ended, to be taken up again, and the engine goes on. */
  async shutdown(): Promise<void> {
    clearTimeout(this.showing);
    clearTimeout(this.asking);
    this.login.lost();
    await Promise.race([this.hub.endAll(), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    this.hub.close();
    this.engine.detach();
  }
}

/** Why a Clot cannot try the engine, if it cannot: its session is Claude Code's, which the engine does not have. */
export const refusal = (session: { id: string; started: boolean } | undefined, sessions: Pick<EngineSessions, "get">): string | undefined => (session?.started && !sessions.get(session.id) ? TAKEN_CLOT : undefined);
