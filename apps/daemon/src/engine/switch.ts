import { ENGINE_TEXT } from "../audit/handoff.js";
import type { MoveRecap } from "../clot.js";
import type { EngineName } from "../config.js";
import type { Store } from "../store.js";

/** What runs the sessions of the Clots on Claude now. Set at the first start, and then only by a switch that came to its end. */
const CURRENT = "engine:current";
/** The Clot whose sessions run on the engine with a ChatGPT plan, whatever runs the others. */
const CHATGPT = "engine:chatgpt-clot";
/** Set once the chats were told that the move waits for a limit. */
const WAITING = "engine:move-waiting";
/** So many Clots write their recaps at once. */
const AT_ONCE = 2;
const RETRY_MS = 5_000;

/**
 * Which engine serves. A database with sessions of Claude Code's and no word of it is from before the engine: those are to be moved, so
 * what is configured counts only for a fresh install.
 */
export function currentEngine(store: Store, configured: EngineName): EngineName {
  const kept = store.getState(CURRENT);
  if (kept === "opencode" || kept === "claude-code") return kept;
  const first = store.hasClaudeCodeSessions() ? "claude-code" : configured;
  store.setState(CURRENT, first);
  return first;
}

/** The Clot on the ChatGPT plan. `named` is what an old configuration's `engineTest` says: it counts once, and for a Clot whose session is not Claude Code's. */
export function chatgptClot(store: Store, named: string | undefined, exists: (clot: string) => boolean): string | undefined {
  const kept = store.getState(CHATGPT);
  if (kept !== undefined) return exists(kept) ? kept : undefined;
  if (named === undefined || !exists(named)) return undefined;
  const session = store.activeSession(named);
  if (session?.started && !store.engine.get(session.id)) return undefined;
  store.setState(CHATGPT, named);
  return named;
}

/** The Clot on the ChatGPT plan was deleted: one made later with its name is another. */
export function forgetChatgptClot(store: Store, clot: string): void {
  store.deleteStateIf(CHATGPT, clot);
}

/** A Clot as the switch needs it. */
export interface MovingClot {
  prepareMove(to: EngineName): Promise<MoveRecap>;
  move(): void;
  /** The engine it was to move to could not be started. */
  stay(to: EngineName): Promise<void>;
  introduceMove(): Promise<void>;
  kick(): void;
}

export interface EngineSwitchOptions {
  store: Store;
  /** The Clots on Claude, as they are at the moment. */
  clots(): Map<string, MovingClot>;
  workers: { ended(clots: () => string[]): Promise<void>; move(clot: string): void; engineBack(): void };
  engines: {
    /** Stops the one that serves and starts the other. Resolves once turns can run on it; throws the reason when they cannot. */
    start(to: EngineName): Promise<void>;
    /** From now on turns run on this one. It has been started. */
    serve(to: EngineName): Promise<void>;
  };
  post(clot: string, text: string): Promise<void>;
  /** A time of day, as the chats give it. */
  clock(ms: number): string;
  now(): number;
  after(ms: number, job: () => void): void;
  /** The banner of the Clots on Claude changed. */
  onState(): void;
  log?(line: string): void;
  retryMs?: number;
}

export interface SignInHolders {
  /** Whether a Clot on ChatGPT needs the engine, whoever has the Claude sign-in. */
  chatgpt(): boolean;
  /** Whether the engine is to have the Claude sign-in from now on. */
  engineHas(claude: boolean): void;
  claudeCode: { release(): Promise<unknown>; signedIn(): Promise<unknown> };
  engine: { bring(): Promise<void>; stop(): Promise<void>; start(): void };
}

/** Starts one engine in the stead of the other. Only one place may use the sign-in, so what had it lets go of it first. */
export async function changeEngine(to: EngineName, o: SignInHolders): Promise<void> {
  o.engineHas(to === "opencode");
  if (to === "opencode") {
    await o.claudeCode.release();
    await o.engine.bring();
    return;
  }
  await o.engine.stop();
  // For a Clot on ChatGPT it starts again, without the sign-in. Nobody else waits for that: after a failed move it may never start.
  if (o.chatgpt()) o.engine.start();
  // Read anew: it may have been renewed or made by the engine.
  await o.claudeCode.signedIn();
}

export type SwitchOutcome = "done" | "waiting" | "failed";

/**
 * Moves every Clot on Claude from one engine to the other, all at once, since only one of them may use the sign-in. Each Clot's session
 * writes a recap while the Clots go on working; then running workers end, the queues are held, what has run since is summed up again,
 * and the engines change places. Nothing of it counts until the one transaction at the end, so a stop at any point goes on from the
 * recaps that were written.
 */
export class EngineSwitch {
  /** "recaps": no new worker starts. "workers": no worker's turn starts. "held": no chat's either. */
  private stage: "off" | "recaps" | "workers" | "held" = "off";
  private failure: string | undefined;
  private running: Promise<SwitchOutcome> | undefined;

  constructor(private o: EngineSwitchOptions) {}

  /** Why the Clots are still on the old engine, when the new one could not be started. */
  failed(): string | undefined {
    return this.failure;
  }

  /** What may not start of a Clot's workers now. */
  holdsWorkers(): "new" | "all" | undefined {
    return this.stage === "off" ? undefined : this.stage === "recaps" ? "new" : "all";
  }

  holdsChats(): boolean {
    return this.stage === "held";
  }

  /** "waiting": the plan's limit has to end first, and it goes on by itself then. "failed": the old engine serves, until the next start. */
  switchEngine(to: EngineName): Promise<SwitchOutcome> {
    return (this.running ??= this.run(to).finally(() => (this.running = undefined)));
  }

  private async run(to: EngineName): Promise<SwitchOutcome> {
    const { store } = this.o;
    const from = store.getState(CURRENT) as EngineName | undefined;
    if (from === to) return "done";
    this.log(`moving the Clots to ${to}`);
    try {
      // The Clots work on meanwhile, and their running workers end.
      this.stage = "recaps";
      let limit = await this.recaps(to);
      if (limit !== undefined) return await this.wait(limit, to);
      this.stage = "workers";
      await this.o.workers.ended(() => [...this.o.clots().keys()]);
      this.stage = "held";
      // Once more: what ran since the recap is in none.
      limit = await this.recaps(to);
      if (limit !== undefined) return await this.wait(limit, to);

      try {
        await this.o.engines.start(to);
        store.inTransaction(() => {
          for (const [name, clot] of this.o.clots()) {
            clot.move();
            this.o.workers.move(name);
          }
          store.deleteState(WAITING);
          store.setState(CURRENT, to);
        });
      } catch (error) {
        const reason = (error instanceof Error ? error.message : String(error)).replace(/\.$/, "");
        // It follows "Still on the old engine: ", and says what to do.
        this.failure = `the new one can't start. ${reason.charAt(0).toUpperCase()}${reason.slice(1)}. Restart the daemon to try again`;
        this.log(`${to} could not be started, so the Clots stay on ${from}: ${reason}`);
        await this.o.engines.start(from ?? "claude-code").catch((again) => this.log(`${from} is not ready yet either: ${again instanceof Error ? again.message : again}`));
        for (const [name, clot] of this.o.clots()) await clot.stay(to).catch((again) => this.log(`${name}: telling its chat failed: ${again}`));
        this.o.onState();
        return "failed";
      }
      await this.o.engines.serve(to);
      this.log(`the Clots run on ${to}`);
      for (const [name, clot] of this.o.clots()) await clot.introduceMove().catch((error) => this.log(`${name}: its first note failed: ${error}`));
      this.o.onState();
      return "done";
    } finally {
      this.stage = "off";
      for (const clot of this.o.clots().values()) clot.kick();
      this.o.workers.engineBack();
    }
  }

  /** Has every Clot sum up its session, two at a time. Returns when the plan's limit ends (ms) if it kept one from it. */
  private async recaps(to: EngineName): Promise<number | undefined> {
    const waiting = [...this.o.clots().values()];
    let limit: number | undefined;
    const lane = async (): Promise<void> => {
      for (let clot = waiting.shift(); clot; clot = waiting.shift()) {
        for (;;) {
          // The limit is every Clot's: once one has met it, no other is asked.
          if (limit !== undefined) return;
          const got = await clot.prepareMove(to);
          if (got === "ready") break;
          if (typeof got === "object") limit = Math.max(limit ?? 0, got.resetsAt * 1000);
          else await new Promise((resolve) => setTimeout(resolve, this.o.retryMs ?? RETRY_MS));
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, lane));
    return limit;
  }

  private async wait(until: number, to: EngineName): Promise<"waiting"> {
    const { store } = this.o;
    const time = this.o.clock(until);
    this.log(`the move waits until the usage limit resets at ${time}`);
    if (store.getState(WAITING) === undefined) {
      store.setState(WAITING, "1");
      for (const name of this.o.clots().keys()) await this.o.post(name, ENGINE_TEXT[to].waits(time)).catch(() => undefined);
    }
    // A moment later than the Clots' own resume, which takes up the turns that the limit cut off.
    this.o.after(Math.max(0, until - this.o.now()) + 5_000, () => void this.switchEngine(to).catch((error) => this.log(`the move failed: ${error}`)));
    return "waiting";
  }

  private log(line: string): void {
    (this.o.log ?? ((text) => console.log(`[engine] ${text}`)))(line);
  }
}
