/** What Settings shows for the Claude sign-in. `email` is empty when the CLI left a login but not whose it is. */
export type ClaudeAccountState = { state: "signed-in"; email: string } | { state: "expired" } | { state: "signed-out" };

export const DEAD_LOGIN_MESSAGE = "The Claude sign-in stopped working. Sign in again in Settings › Models.";
/** Stands in for the CLI's own error when a session on the `.env` token cannot authenticate: its text says to run `/login`, which a Clots user cannot. */
export const DEAD_TOKEN_MESSAGE = "The server's Claude token isn't working. Sign in under Settings › Models, or replace the token in the server's `.env` file.";

/** The access token is renewed when it has less than this left. */
const RENEW_AHEAD_MS = 30 * 60_000;
/** What failed is not tried again sooner than this: a renewal that could not be made, a copy a Clot's container did not take. */
const RETRY_MS = 5 * 60_000;

/** What a Clot's container gets of the login: never the refresh token. */
export interface LoginCopy {
  credentials: { accessToken: string; expiresAt: number; scopes?: string[]; subscriptionType?: string; rateLimitTier?: string };
  /** Whose login it is, as the CLI records it (the email, the organization). */
  account?: Record<string, unknown>;
}

/** The one place the whole login is kept (see login-container.ts). */
export interface LoginHome {
  ensure(): Promise<void>;
  /** `login` is absent when nobody is signed in. `expired`: the refresh token was rejected. */
  read(): Promise<{ expired?: boolean; login?: LoginCopy; /** Nobody is signed in, but files that may hold a token are there. */ leftover?: boolean }>;
  /** Exchanges the refresh token for a new access token. `rejected`: the login is dead. `failed`: it could not be asked. */
  renew(): Promise<"renewed" | "rejected" | "failed">;
  markExpired(): Promise<void>;
  /** Removes the login. `ended`: Anthropic ended it too. `clean`: no token of it is left here. Neither is claimed when it is not known. */
  remove(): Promise<{ ended: boolean; clean: boolean }>;
}

/**
 * The one Claude login, which every Clot uses. It belongs to no Clot: the whole of it, refresh token included, stays in the login home, and
 * each Clot's container gets a copy with the access token alone. Only one place may use a refresh token, since the exchange replaces it, so
 * the daemon renews the login there before the access token runs out and hands the new copy to every Clot. A running session reads the
 * replaced file by itself.
 *
 * A Clot that holds the copy runs on it (`setEnv` drops the `.env` token for sessions started afterwards); any other runs on the token. A
 * turn that ends in an authentication error has the login renewed; a rejected renewal means the login is dead, which moves every Clot back
 * to the token and is said once in a chat.
 *
 * `ownLogins` is shared with the daemon, which looks things up in it at each use (the usage meter). Everything that changes the
 * login or a copy runs one at a time.
 */
export class ClaudeAccount {
  private readonly clots = new Set<string>();
  /** The Clots whose container may still hold a copy that is to go: tried again until it is out. */
  private readonly toClear = new Set<string>();
  /** The Clots that get no copy, and whose container may still hold one: tried again until it is out, whoever is signed in. */
  private readonly leaving = new Set<string>();
  private leaveFrom = 0;
  /** Nobody is signed in, but something of a login is still in its home, as read there: removing it is tried until it is gone. */
  private unclean = false;
  private status: "unread" | ClaudeAccountState["state"] = "unread";
  private copy?: LoginCopy;
  /** When the login may next be read or renewed, and when a missing copy may next be handed out: each backs off on its own. */
  private renewFrom = 0;
  private handFrom = 0;
  /** The copy in force was made because a turn failed: another failure on it means the login does not work, whatever the exchange said. */
  private forced = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(
    private readonly o: {
      /** The Clots whose container holds the current copy. */
      ownLogins: Set<string>;
      home: LoginHome;
      /** Puts the copy into a Clot's container, or takes the login out of it (`null`). */
      writeCopy: (clot: string, login: LoginCopy | null) => Promise<void>;
      runnerOf: (clot: string) => { setEnv(env: Record<string, string>): void } | undefined;
      /** The secrets a session gets, with or without the login. */
      envFor: (ownLogin: boolean) => Record<string, string>;
      /** `clot` is the one whose turn found the login dead, when a turn did. */
      post: (clot: string | undefined, text: string) => void;
      /** Runs a removal with no sign-in beside it, or not at all while one is under way. Absent: none ever is. */
      ifNoneSigningIn?: <T>(job: () => Promise<T>) => Promise<T | undefined>;
      /** The daemon's log. */
      log?: (text: string) => void;
      now?: () => number;
    },
  ) {
    this.now = o.now ?? Date.now;
  }

  state(): ClaudeAccountState {
    if (this.status === "signed-in") {
      const email = this.copy?.account?.emailAddress;
      return { state: "signed-in", email: typeof email === "string" ? email : "" };
    }
    return { state: this.status === "expired" ? "expired" : "signed-out" };
  }

  /** The login home is up, and what it holds has been read. */
  prepare(): Promise<void> {
    return this.serial(async () => {
      if (this.status === "unread") {
        await this.read();
        await this.handAll();
      } else await this.o.home.ensure();
    });
  }

  /** A Clot's container has started: it gets the copy, or has what it held taken out. */
  attach(clot: string): Promise<void> {
    return this.serial(async () => {
      this.clots.add(clot);
      this.leaving.delete(clot);
      await this.hand(clot);
    });
  }

  /** A Clot whose sessions do not run in its container: that holds no login, and none that an earlier start left there. One that cannot be reached is tried again. */
  leaveOut(clot: string): Promise<void> {
    return this.serial(async () => {
      this.clots.delete(clot);
      this.toClear.delete(clot);
      this.o.ownLogins.delete(clot);
      this.leaving.add(clot);
      await this.takeOut(clot);
    });
  }

  private async takeOut(clot: string): Promise<void> {
    await this.o.writeCopy(clot, null).then(
      () => this.leaving.delete(clot),
      (error) => {
        this.leaveFrom = this.now() + RETRY_MS;
        this.o.log?.(`[${clot}] the Claude sign-in could not be taken out of its container; it is tried again: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
  }

  /** Gives the login up to the engine: `stop` ends its container, once a renewal under way is over, which would otherwise lose it. */
  release(stop: () => Promise<void>): Promise<void> {
    return this.serial(stop);
  }

  /** Called every minute, whichever engine serves: takes out the copies that could not be taken out before. Reads nothing of the login. */
  async clearLeft(): Promise<void> {
    if (this.leaving.size === 0 || this.now() < this.leaveFrom) return;
    await this.serial(async () => {
      for (const clot of [...this.leaving]) await this.takeOut(clot);
    });
  }

  /** The Clot is gone. */
  detach(clot: string): void {
    this.leaving.delete(clot);
    this.clots.delete(clot);
    this.toClear.delete(clot);
    this.o.ownLogins.delete(clot);
  }

  /** A login was made in the login home. Returns the account's email, when it is known. */
  onSignedIn(): Promise<string | undefined> {
    return this.serial(async () => {
      this.forced = false;
      this.renewFrom = 0;
      await this.read();
      await this.handAll();
      const state = this.state();
      return state.state === "signed-in" && state.email !== "" ? state.email : undefined;
    });
  }

  /** Signs out: the login is removed, and every Clot goes on with the token from `.env`. Says what was not finished, if anything. */
  signOut(): Promise<string | undefined> {
    return this.serial(async () => {
      await this.o.home.ensure();
      const { ended, clean } = await this.o.home.remove();
      await this.read();
      if (!clean && this.state().state === "signed-in") throw new Error("the login is still there");
      if (!clean) this.unclean = true;
      this.forced = false;
      await this.handAll();
      if (!ended) this.o.log?.("[claude] signed out here, but the login could not be ended with Anthropic");
      const left = [...this.toClear];
      const said = [ended ? "" : "Anthropic couldn't be reached to end the session: end it at claude.ai too.", left.length === 0 ? "" : `A copy couldn't be removed from ${left.join(", ")} yet. Clots keeps trying.`, clean ? "" : "A leftover of the sign-in is still on the server. Clots keeps trying to remove it."].filter((one) => one !== "");
      return said.length === 0 ? undefined : `Signed out. ${said.join(" ")}`;
    });
  }

  /** Called every minute and before each turn: renews a login that is running out, and hands out what did not arrive. */
  keepFresh(): Promise<void> {
    // Asked before queueing, so a turn does not wait behind a sign-in when there is nothing to do.
    if (!this.due()) return Promise.resolve();
    return this.serial(async () => {
      if (!this.due()) return;
      if (this.status === "unread") {
        await this.read().catch((error) => this.failed("the sign-in could not be read", error));
        if (this.state().state !== "signed-in") return this.handAll();
      }
      if (this.expiring() && this.now() >= this.renewFrom) {
        if (await this.renew()) this.forced = false;
        return;
      }
      if (this.now() < this.handFrom) return;
      if (this.status !== "signed-in") {
        for (const clot of [...this.toClear]) await this.hand(clot);
        if (this.unclean) {
          const remove = () => this.o.home.remove();
          const done = await (this.o.ifNoneSigningIn ? this.o.ifNoneSigningIn(remove) : remove()).catch(() => undefined);
          if (done?.clean) this.unclean = false;
        }
        if (this.unclean || this.toClear.size > 0) this.handFrom = this.now() + RETRY_MS;
        return;
      }
      // Only the Clots that are missing it: handing it to the others again would discount their running sessions' failures.
      for (const clot of this.clots) if (!this.o.ownLogins.has(clot)) await this.hand(clot);
      if (this.o.ownLogins.size < this.clots.size) this.handFrom = this.now() + RETRY_MS;
    });
  }

  /** A turn or one-off run on the login ended in an authentication error (the runner reports no others, and none of an earlier copy's). */
  onAuthError(clot: string): void {
    const seen = this.copy;
    void this.serial(async () => {
      // Renewed, replaced or found dead since: the failure was of what is no longer in force.
      if (this.status !== "signed-in" || this.copy !== seen) return;
      if (this.forced) return this.expire(clot);
      if (this.now() >= this.renewFrom && (await this.renew(clot))) this.forced = true;
    }).catch((error) => this.failed("handling a failed sign-in", error));
  }

  private due(): boolean {
    const renewable = this.now() >= this.renewFrom;
    if (this.status === "unread") return renewable;
    if (this.status !== "signed-in") return (this.unclean || this.toClear.size > 0) && this.now() >= this.handFrom;
    return this.status === "signed-in" && ((this.expiring() && renewable) || (this.o.ownLogins.size < this.clots.size && this.now() >= this.handFrom));
  }

  private expiring(): boolean {
    return this.copy !== undefined && this.copy.credentials.expiresAt - this.now() < RENEW_AHEAD_MS;
  }

  private async read(): Promise<void> {
    await this.o.home.ensure();
    const stored = await this.o.home.read();
    this.copy = stored.expired ? undefined : stored.login;
    this.unclean = stored.leftover === true;
    this.status = stored.expired ? "expired" : stored.login ? "signed-in" : "signed-out";
  }

  private async renew(clot?: string): Promise<boolean> {
    const result = await this.o.home.renew().catch(() => "failed" as const);
    if (result === "rejected") {
      await this.expire(clot);
      return false;
    }
    if (result === "renewed") {
      await this.read();
      await this.handAll();
      return true;
    }
    this.failed("the sign-in could not be renewed; trying again in 5 minutes");
    // One that has run out is no use to a session: the Clots run on the token until it can be renewed.
    if (this.copy !== undefined && this.copy.credentials.expiresAt <= this.now()) await this.handAll();
    return false;
  }

  private async expire(clot?: string): Promise<void> {
    this.status = "expired";
    this.copy = undefined;
    await this.o.home.markExpired().catch((error) => this.failed("the expiry could not be recorded", error));
    this.o.log?.("[claude] the sign-in stopped working: signing in with the token from .env");
    await this.handAll();
    this.o.post(clot, DEAD_LOGIN_MESSAGE);
  }

  private async handAll(): Promise<void> {
    for (const clot of this.clots) await this.hand(clot);
  }

  private async hand(clot: string): Promise<void> {
    let written = false;
    // Nothing is taken out of a container before the login home has been read.
    if (this.status !== "unread") {
      try {
        await this.o.writeCopy(clot, this.copy ?? null);
        written = true;
      } catch (error) {
        this.o.log?.(`[${clot}] the Claude sign-in could not be put into its container: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // The Clot may have been removed while its copy was written.
    if (!this.clots.has(clot)) return;
    if (!written && this.status !== "unread" && this.copy === undefined) this.toClear.add(clot);
    else this.toClear.delete(clot);
    const usable = written && this.copy !== undefined && this.copy.credentials.expiresAt > this.now();
    if (usable) this.o.ownLogins.add(clot);
    else this.o.ownLogins.delete(clot);
    // Set even when nothing changed: the runner then ignores failures of sessions that began on the earlier copy.
    this.o.runnerOf(clot)?.setEnv(this.o.envFor(usable));
  }

  private failed(what: string, error?: unknown): void {
    this.renewFrom = this.now() + RETRY_MS;
    this.o.log?.(`[claude] ${what}${error === undefined ? "" : `: ${error instanceof Error ? error.message : String(error)}`}`);
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
