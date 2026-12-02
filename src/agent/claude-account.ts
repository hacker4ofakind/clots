/** What Settings shows for a Clot's Claude login. `email` is empty when the CLI reports the login but not whose it is. */
export type ClaudeAccountState = { state: "signed-in"; email: string } | { state: "expired" } | { state: "signed-out" };

export const DEAD_LOGIN_MESSAGE = "My Claude sign-in stopped working. Sign in again in Settings › General.";
/** Stands in for the CLI's own error when a session on the `.env` token cannot authenticate: its text says to run `/login`, which a Clots user cannot. */
export const DEAD_TOKEN_MESSAGE = "The server's Claude token isn't working. Sign me in under Settings › General, or replace the token in the server's `.env` file.";

/** The state read from the container is trusted for this long. */
const STATUS_TTL_MS = 10 * 60_000;

/**
 * Which Clots run on a Claude login of their own, as opposed to the `.env` token.
 *
 * A login is made in the Clot's container (see claude-login.ts), so signing in only has to tell the Clot's
 * runner to stop passing the token (`setEnv`), which sessions started afterwards obey. The other way round,
 * a turn on the login that ends in an authentication error moves the Clot back to the token at once and says
 * so in its chat, once. The state Settings shows is re-read from the container (`claude auth status`) when it is over
 * 10 minutes old; a login that has come back (someone signed in by hand) clears the expiry.
 *
 * `ownLogins` is shared with the daemon, which looks things up in it at each use (the usage meter, the sweep).
 */
export class ClaudeAccounts {
  private readonly ownLogins: Set<string>;
  private readonly expired = new Set<string>();
  /** Expiries already announced in a chat: one post per expiry. */
  private readonly told = new Set<string>();
  private readonly cache = new Map<string, { readAt: number; email?: string }>();
  /** Counts each Clot's sign-ins, expiries and recoveries: a status read that began before one of them is out of date. */
  private readonly changes = new Map<string, number>();
  private readonly now: () => number;

  constructor(
    private readonly o: {
      ownLogins: Set<string>;
      runnerOf: (clot: string) => { setEnv(env: Record<string, string>): void } | undefined;
      /** The secrets a session gets, with or without a login of its own. */
      envFor: (ownLogin: boolean) => Record<string, string>;
      authStatus: (clot: string) => Promise<{ loggedIn: boolean; email?: string }>;
      post: (clot: string, text: string) => void;
      /** The daemon's log. */
      log?: (text: string) => void;
      now?: () => number;
    },
  ) {
    this.ownLogins = o.ownLogins;
    this.now = o.now ?? Date.now;
  }

  async account(clot: string): Promise<ClaudeAccountState> {
    // A Clot that never had a login has nothing to read, and its container may not even be running.
    if (!this.ownLogins.has(clot) && !this.expired.has(clot)) return { state: "signed-out" };
    const cached = this.cache.get(clot);
    if (!cached || this.now() - cached.readAt >= STATUS_TTL_MS) await this.refresh(clot, true);
    if (this.ownLogins.has(clot)) return { state: "signed-in", email: this.cache.get(clot)?.email ?? "" };
    return this.expired.has(clot) ? { state: "expired" } : { state: "signed-out" };
  }

  /** The email last read for the Clot's login, without asking the container: the checklist's detail line. */
  cachedEmail(clot: string): string | undefined {
    return this.ownLogins.has(clot) ? this.cache.get(clot)?.email : undefined;
  }

  /** A login was made in the Clot's container. Returns the account's email, when it can be read. */
  async onSignedIn(clot: string): Promise<string | undefined> {
    this.changed(clot);
    this.ownLogins.add(clot);
    this.expired.delete(clot);
    this.told.delete(clot);
    this.o.runnerOf(clot)?.setEnv(this.o.envFor(true));
    const before = this.changes.get(clot);
    const status = await this.o.authStatus(clot).catch(() => undefined);
    // Found dead while its email was read: the expiry stands.
    if (this.changes.get(clot) !== before) return undefined;
    this.cache.set(clot, { readAt: this.now(), ...(status?.email === undefined ? {} : { email: status.email }) });
    return status?.email;
  }

  /** A turn or one-off run on the Clot's own login ended in an authentication error (the runner reports no others). */
  onAuthError(clot: string): void {
    if (this.ownLogins.has(clot)) this.expire(clot, true);
    // The check at start-up drops a dead login without a word; a turn that began on it still ends here, and the chat then says why.
    else if (this.expired.has(clot)) this.tell(clot);
  }

  /** The Clot's container has started: when it holds a login, its email is read in the background and a login that no longer works is dropped. */
  noteStarted(clot: string, ownLogin: boolean): void {
    if (!ownLogin) return;
    this.ownLogins.add(clot);
    void this.refresh(clot, false);
  }

  private changed(clot: string): void {
    this.changes.set(clot, (this.changes.get(clot) ?? 0) + 1);
  }

  private expire(clot: string, post: boolean): void {
    this.changed(clot);
    this.ownLogins.delete(clot);
    this.o.runnerOf(clot)?.setEnv(this.o.envFor(false));
    this.expired.add(clot);
    this.cache.set(clot, { readAt: this.now() });
    this.o.log?.(`[${clot}] the container's own login stopped working: signing in with the token from .env`);
    if (post) this.tell(clot);
  }

  private tell(clot: string): void {
    if (this.told.has(clot)) return;
    this.told.add(clot);
    this.o.post(clot, DEAD_LOGIN_MESSAGE);
  }

  private async refresh(clot: string, post: boolean): Promise<void> {
    let status: { loggedIn: boolean; email?: string };
    const before = this.changes.get(clot);
    try {
      status = await this.o.authStatus(clot);
    } catch {
      if (this.changes.get(clot) !== before) return;
      // The container could not be asked: keep what is known, and try again after the next interval.
      const known = this.cache.get(clot);
      this.cache.set(clot, { readAt: this.now(), ...(known?.email === undefined ? {} : { email: known.email }) });
      return;
    }
    if (this.changes.get(clot) !== before) return;
    if (status.loggedIn) {
      if (!this.ownLogins.has(clot)) {
        this.changed(clot);
        this.ownLogins.add(clot);
        this.expired.delete(clot);
        this.told.delete(clot);
        this.o.runnerOf(clot)?.setEnv(this.o.envFor(true));
      }
      this.cache.set(clot, { readAt: this.now(), ...(status.email === undefined ? {} : { email: status.email }) });
    } else if (this.ownLogins.has(clot)) {
      this.expire(clot, post);
    } else {
      this.cache.set(clot, { readAt: this.now() });
    }
  }
}

/**
 * The sweep's `run`: a one-off session in the first Clot that has a login of its own, looked up at each call so a
 * sign-in takes effect without a restart. With none, it skips.
 */
export function accountRun<Req, Res extends { ok: boolean; error?: string }>(o: {
  names: () => string[];
  ownLogins: ReadonlySet<string>;
  runnerOf: (clot: string) => { runOneOff(req: Req): Promise<Res> } | undefined;
  /** Told which Clot a run started in, since the first with a login can change while it runs. */
  ran?: (clot: string) => void;
}): (req: Req) => Promise<Res> {
  return async (req) => {
    const clot = o.names().find((name) => o.ownLogins.has(name));
    const runner = clot === undefined ? undefined : o.runnerOf(clot);
    if (runner !== undefined) o.ran?.(clot!);
    // The type is the caller's one-off result: it has `ok` and `error`, and the skip says nothing else.
    return runner === undefined ? ({ ok: false, error: "no claude.ai login" } as Res) : runner.runOneOff(req);
  };
}
