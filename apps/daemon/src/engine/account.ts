import type { loginStatus } from "./claude-home.js";

/** What Settings shows for the Claude sign-in. `email` is empty when the CLI left a login but not whose it is. */
export type ClaudeAccountState = { state: "signed-in"; email: string } | { state: "expired" } | { state: "signed-out" };

export const DEAD_LOGIN_MESSAGE = "The Claude sign-in stopped working. Sign in again in Settings › Models.";
/** Stands in for the CLI's own error when a session on the `.env` token cannot authenticate: its text says to run `/login`, which a Clots user cannot. */
export const DEAD_TOKEN_MESSAGE = "The server's Claude token isn't working. Sign in under Settings › Models, or replace the token in the server's `.env` file.";

/** What failed is not tried again sooner than this. */
const RETRY_MS = 5 * 60_000;

export interface EngineAccountOptions {
  /** The sign-in's steps, in the engine's container. */
  home: {
    status(): ReturnType<typeof loginStatus>;
    markExpired(): Promise<void>;
    /** Takes the mark of an earlier login away. */
    unmarkExpired(): Promise<void>;
    remove(): Promise<{ ended: boolean; clean: boolean }>;
  };
  /** Whether the engine runs: a sign-in is made and removed in it. */
  up(): boolean;
  /** Starts the engine again, between turns: it then runs on the sign-in where there is one, else on the server's token. */
  restart(): void;
  /** What was last known, for until the engine is up. */
  kept?: { get(): string | undefined; set(value: string): void };
  /** `clot` is the one whose turn found the login dead. */
  post(clot: string | undefined, text: string): void;
  /** Runs a removal with no sign-in beside it, or not at all while one is under way. */
  ifNoneSigningIn?<T>(job: () => Promise<T>): Promise<T | undefined>;
  log?(text: string): void;
  now?(): number;
}

/**
 * The Claude sign-in, which only the engine holds. It is Claude Code's own, which renews it by itself: nothing here reads a
 * token or hands one out. What is known of it comes from `claude auth status`, and that it is dead from a turn that it failed.
 */
export class EngineClaudeAccount {
  private now: ClaudeAccountState = { state: "signed-out" };
  /** A failure is being put right: until the engine has started again, others come from the same cause. */
  private mending = false;
  /** Counts the sign-ins: an expiry that waits while another is made is of the one before. */
  private logins = 0;
  /** A sign-out is under way. */
  private leaving = false;
  /** Nobody is signed in, but something of a login may still be there. */
  private unclean = false;
  private retryFrom = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private o: EngineAccountOptions) {
    try {
      const kept = JSON.parse(o.kept?.get() ?? "null") as ClaudeAccountState | null;
      if (kept && ["signed-in", "expired", "signed-out"].includes(kept.state)) this.now = kept;
    } catch {
      // Read again once the engine is up.
    }
  }

  state(): ClaudeAccountState {
    return this.now;
  }

  /** The engine has started: what it holds is read again. */
  started(): Promise<void> {
    this.mending = false;
    return this.serial(() => this.read()).catch((error) => this.o.log?.(`[claude] the sign-in could not be read: ${said(error)}`));
  }

  /** Before a sign-in begins. */
  async prepare(): Promise<void> {
    if (!this.o.up()) throw new Error("the engine is not running");
  }

  onSignedIn(): Promise<string | undefined> {
    // A turn that still runs on what was there before says nothing of the new login when it is refused, nor does one refused just now.
    this.logins += 1;
    this.mending = true;
    return this.serial(async () => {
      try {
        // The mark of the login before can have been on its way while this one was made.
        await this.o.home.unmarkExpired();
        await this.read();
      } catch (error) {
        this.mending = false;
        throw error;
      }
      this.mending = this.now.state === "signed-in";
      this.o.restart();
      return this.now.state === "signed-in" && this.now.email !== "" ? this.now.email : undefined;
    });
  }

  /** Signs out: every Clot on Claude goes on with the token from `.env`. Says what was not finished, if anything. */
  signOut(): Promise<string | undefined> {
    return this.serial(async () => {
      await this.prepare();
      const { ended, clean } = await this.o.home.remove();
      this.leaving = true;
      await this.read().finally(() => (this.leaving = false));
      if (!clean && this.now.state === "signed-in") throw new Error("the login is still there");
      this.unclean ||= !clean;
      this.o.restart();
      if (!ended) this.o.log?.("[claude] signed out here, but the login could not be ended with Anthropic");
      const left = [ended ? "" : "Anthropic couldn't be reached to end the session: end it at claude.ai too.", clean ? "" : "A leftover of the sign-in is still on the server. Clots keeps trying to remove it."].filter((one) => one !== "");
      return left.length === 0 ? undefined : `Signed out. ${left.join(" ")}`;
    });
  }

  /** Called every minute: a leftover that could not be removed is tried again. */
  async keepFresh(): Promise<void> {
    const due = () => this.unclean && this.now.state !== "signed-in" && this.time() >= this.retryFrom && this.o.up();
    if (!due()) return;
    await this.serial(async () => {
      if (!due()) return;
      const remove = () => this.o.home.remove();
      const done = await (this.o.ifNoneSigningIn ? this.o.ifNoneSigningIn(remove) : remove()).catch(() => undefined);
      if (done?.clean) this.unclean = false;
      else this.retryFrom = this.time() + RETRY_MS;
    });
  }

  /**
   * A turn was refused for its sign-in. On the Claude sign-in that is then dead: the engine starts again on the token and the turn is run
   * again. On the token there is nothing to fall back to.
   */
  onAuthError(clot: string): "again" | undefined {
    if (this.mending) return "again";
    if (this.now.state !== "signed-in") return undefined;
    this.mending = true;
    this.set({ state: "expired" });
    this.o.log?.("[claude] the sign-in stopped working: signing in with the token from .env");
    const login = this.logins;
    void this.serial(async () => {
      if (login !== this.logins) return;
      await this.o.home.markExpired();
      // A sign-in was made meanwhile, and is taken up next.
      if (login !== this.logins) return;
      this.o.restart();
      this.o.post(clot, DEAD_LOGIN_MESSAGE);
    }).catch((error) => {
      // Without its mark a start would take the dead login again. Turns say that the sign-in does not work, until someone signs in.
      this.mending = false;
      this.o.log?.(`[claude] the expiry could not be recorded: ${said(error)}`);
    });
    return "again";
  }

  private async read(): Promise<void> {
    const { state, email, leftover } = await this.o.home.status();
    if (leftover !== undefined) this.unclean = leftover;
    // Claude Code empties a login that was refused to it, outside any turn too: nobody signed out.
    if (state === "signed-out" && this.now.state === "signed-in" && !this.leaving) {
      await this.o.home.markExpired().catch(() => undefined);
      this.set({ state: "expired" });
      return this.o.post(undefined, DEAD_LOGIN_MESSAGE);
    }
    this.set(state === "signed-in" ? { state, email: email ?? "" } : { state });
  }

  private set(state: ClaudeAccountState): void {
    this.now = state;
    this.o.kept?.set(JSON.stringify(state));
  }

  private time(): number {
    return this.o.now?.() ?? Date.now();
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

const said = (error: unknown): string => (error instanceof Error ? error.message : String(error));
