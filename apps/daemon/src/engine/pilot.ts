import type { RunnerOptions } from "../agent/runner.js";
import type { WorkerModel } from "../types.js";
import { EngineApiError } from "./api.js";
import { ClotTools } from "./clot-tools.js";
import { EngineContainer, PROBE_FOLDER, type EngineStateName } from "./container.js";
import { EngineHub } from "./events.js";
import { EngineFolders, type FoldersOptions } from "./folder.js";
import { EngineRunner } from "./runner.js";
import type { EngineSessions } from "./sessions.js";

/** A model of the engine, with how hard it thinks. */
export interface EngineModel {
  providerID: string;
  id: string;
  /** "" for a model that has no such choice. */
  variant: string;
  /** How it is shown: "Astra high". */
  label: string;
}

const openai = (id: string, variant: string, name: string): EngineModel => ({ providerID: "openai", id, variant, label: `${name} ${variant}` });

/** The test Clot's models, by the names the tools use today. The effort a call names is not looked at. */
export const PILOT_MODELS: Record<"main" | WorkerModel, EngineModel> = {
  main: openai("gpt-6.3-astra", "medium", "Astra"),
  opus: openai("gpt-6.3-astra", "high", "Astra"),
  sonnet: openai("gpt-6.2-sol", "high", "Sol"),
  haiku: openai("gpt-6.2-sol", "medium", "Sol"),
};
export type EngineModels = typeof PILOT_MODELS;

export type EngineState = { state: "off" | "ready" | "restarting" | "failed"; reason?: string };

export const TAKEN_CLOT = "Choose a new Clot for the engine test.";
const SIGNED_OUT = "it is not signed in to ChatGPT";
export const SIGN_IN = "docker exec -it clots-engine sh -c 'set -a; . /engine/run/env; exec opencode --server http://127.0.0.1:4096 auth login openai --method chatgpt-headless'";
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
  models?: EngineModels;
  /** The docker name of a Clot's container and its helper, for tests. */
  containerOf?: (clot: string) => string;
  tools?: ClotTools;
  /** The state changed, for the web app. */
  onState(state: EngineState): void;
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
  private models: EngineModels;
  private now: EngineState = { state: "ready" };
  private signedIn = false;
  private showing: NodeJS.Timeout | undefined;
  private asking: NodeJS.Timeout | undefined;

  constructor(private o: PilotOptions) {
    this.clot = o.clot;
    this.models = o.models ?? PILOT_MODELS;
    const tools = o.tools ?? new ClotTools();
    this.engine = new EngineContainer({ log: o.log, ...o.container, onState: (state, reason) => this.changed(state, reason) });
    const folders = new EngineFolders({ ...o.folders, source: tools, write: (folder, files) => this.engine.writeFolder(folder, files), models: this.models });
    this.hub = new EngineHub({ engine: this.engine, sessions: o.sessions, folders, tools, container: o.containerOf, log: o.log });
    this.engine.onUp(() => void this.lookForSignIn());
    this.engine.onDown(() => {
      this.signedIn = false;
      clearTimeout(this.asking);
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
    return new EngineRunner({ ...options, onAuthError: () => this.signedOut() }, { hub: this.hub, models: this.models });
  }

  label(model: WorkerModel): string {
    return this.models[model].label;
  }

  private show(state: EngineState): void {
    clearTimeout(this.showing);
    this.showing = undefined;
    if (state.state === this.now.state && state.reason === this.now.reason) return;
    this.now = state;
    this.o.onState(state);
  }

  private outage(): void {
    if (this.showing !== undefined || this.now.state !== "ready") return;
    this.showing = setTimeout(() => this.show({ state: "restarting" }), this.o.showAfterMs ?? SHOW_AFTER_MS);
  }

  private changed(state: EngineStateName, reason?: string): void {
    if (state === "restarting") this.outage();
    if (state === "failed") this.show({ state: "failed", reason: reason ?? "the reason is not known" });
  }

  /** An engine that is up but signed out is there to be signed in to; turns wait. */
  private async lookForSignIn(): Promise<void> {
    clearTimeout(this.asking);
    const engine = this.engine.current;
    if (!engine) return;
    const listed = async () => (await this.hub.api<{ data: { id: string; providerID: string }[] }>("GET", "/api/model", { folder: PROBE_FOLDER })).data.some((one) => one.id === this.models.main.id && one.providerID === this.models.main.providerID);
    const told = Date.now();
    let said = false;
    const look = async (): Promise<void> => {
      if (this.engine.current !== engine) return;
      if (await listed().catch(() => false)) {
        await this.hub.heard().catch(() => undefined);
        if (this.engine.current !== engine) return;
        this.signedIn = true;
        this.show({ state: "ready" });
        this.o.onReady();
        return;
      }
      // The models are listed some seconds after the start: only then is their absence a sign.
      if (!said && Date.now() - told > 30_000) {
        said = true;
        this.log(`${SIGNED_OUT}. Sign in with: ${SIGN_IN}`);
        this.show({ state: "failed", reason: SIGNED_OUT });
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
    this.log(`its ChatGPT sign-in was refused. Sign in again with: ${SIGN_IN}`);
    if (!this.signedIn) return;
    this.signedIn = false;
    this.show({ state: "failed", reason: SIGNED_OUT });
    // Nothing tells of a new sign-in, and a refused one is still listed: after a while the next turn finds out.
    clearTimeout(this.asking);
    this.asking = setTimeout(() => void this.lookForSignIn(), this.o.signInRetryMs ?? SIGN_IN_RETRY_MS);
  }

  /** The daemon stops: its turns are ended, to be taken up again, and the engine goes on. */
  async shutdown(): Promise<void> {
    clearTimeout(this.showing);
    clearTimeout(this.asking);
    await Promise.race([this.hub.endAll(), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    this.hub.close();
    this.engine.detach();
  }
}

/** Why a Clot cannot try the engine, if it cannot: its session is Claude Code's, which the engine does not have. */
export const refusal = (session: { id: string; started: boolean } | undefined, sessions: Pick<EngineSessions, "get">): string | undefined => (session?.started && !sessions.get(session.id) ? TAKEN_CLOT : undefined);
