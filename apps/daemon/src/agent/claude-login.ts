import { randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

/**
 * Signs the login container in to Claude with `claude auth login --claudeai`, from the web UI: the one sign-in every Clot uses.
 *
 * The CLI prints a sign-in URL and waits for the code claude.ai shows after sign-in. The daemon
 * hands the URL to the UI (it never opens it) and writes the user's code to the login's stdin.
 * Each attempt signs in to a fresh config folder in the container: only an attempt that exits
 * cleanly and leaves valid credentials there replaces the login (`moveAttemptCredentials`),
 * so a failed or abandoned attempt never touches a working one.
 *
 * The code is never logged, stored or put in an error: the output after the code is only matched
 * against a short list of known CLI lines, and the failure texts below are fixed.
 */

export type LoginAttempt =
  | { id: string; state: "starting" }
  | { id: string; state: "waiting"; url: string }
  | { id: string; state: "checking" }
  | { id: string; state: "done"; email?: string }
  | { id: string; state: "failed"; error: string };

/** What the daemon starts for one attempt. `stdout` carries the CLI's stdout and stderr together; `onExit` fires once that stream has ended. */
export interface LoginProcess {
  stdout: NodeJS.ReadableStream;
  stdin: NodeJS.WritableStream;
  kill(): void;
  onExit(cb: (code: number | null) => void): void;
}

export interface LoginExec {
  /** Stops any sign-in in the container: killing the `docker exec` client leaves the process inside running. */
  killLoginProcesses(): Promise<void>;
  /** Moves a valid attempt's credentials (and account) into place. False when the attempt left none, or invalid ones. */
  moveAttemptCredentials(attemptDir: string): Promise<boolean>;
  removeAttemptFolder(attemptDir: string): Promise<void>;
}

export interface LoginTimeouts {
  urlMs: number;
  finishMs: number;
  checkingMs: number;
}

export const LOGIN_TIMEOUTS: LoginTimeouts = { urlMs: 30_000, finishMs: 10 * 60_000, checkingMs: 60_000 };

export const LOGIN_FAILED = "Sign-in didn't finish. Try again.";
export const CODE_REJECTED = "That code didn't work. Start over and try again.";

/** Where an attempt signs in: a folder of its own on the login's volume, so the final move is a rename. */
export const attemptDirOf = (id: string): string => `/home/clot/.claude-login-${id}`;

const MAX_BUFFER = 64 * 1024;

/** The CLI's lines for a code it will not take (see tests/fixtures/claude-login). Only these ever name a rejected code. */
const REJECTION_LINES = [/That code wasn['’]t accepted/, /Couldn['’]t log in/, /doesn['’]t look like the full code/];

// OSC (hyperlinks, titles) and CSI (colours, cursor) escapes, and carriage returns, as a tty prints them.
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const CSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** The sign-in URL in what the CLI has printed so far. A URL counts only once whitespace follows it, so a half-arrived one is never taken. */
export function extractLoginUrl(buffer: string): string | undefined {
  const text = buffer.replace(OSC, "").replace(CSI, "").replace(/\r/g, "");
  for (const m of text.matchAll(/https?:\/\/\S+/g)) {
    const end = m.index + m[0].length;
    if (end < text.length) return m[0];
  }
  return undefined;
}

/** The URL reaches the UI only when it is claude.ai or console.anthropic.com over https. */
function isAllowedUrl(url: string): boolean {
  if (!url.startsWith("https://claude.ai/") && !url.startsWith("https://console.anthropic.com/")) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.username === "" && u.password === "" && (u.hostname === "claude.ai" || u.hostname === "console.anthropic.com");
  } catch {
    return false;
  }
}

interface Entry {
  dir: string;
  attempt: LoginAttempt;
  proc?: LoginProcess;
  buffer: string;
  /** Output after the code went in. */
  after: string;
  finished: boolean;
  /** The CLI has exited well and its credentials are being moved into place: past here the attempt can no longer be cancelled or time out. */
  committing?: boolean;
  /** Settled once what follows the CLI's exit is over. */
  ending?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}

/** A sign-in asked for while a sign-out is under way. */
export class LoginClosedError extends Error {}

export class ClaudeLogin {
  /** How many sign-outs are under way: no sign-in starts meanwhile. */
  private closed = 0;
  private entry?: Entry;
  /** The latest cleanup of the login processes: they run one after another. */
  private cleanup: Promise<void> = Promise.resolve();
  private readonly timeouts: LoginTimeouts;

  constructor(
    private readonly o: {
      spawn: (attemptDir: string) => LoginProcess;
      exec: LoginExec;
      /** Called once a login has been moved into place. Returns the account's email, when it can be read. */
      onSignedIn: () => Promise<string | undefined>;
      timeouts?: LoginTimeouts;
    },
  ) {
    this.timeouts = o.timeouts ?? LOGIN_TIMEOUTS;
  }

  /** The latest attempt: the running one, or the last one that finished (until the next start). */
  attempt(): LoginAttempt | null {
    return this.entry?.attempt ?? null;
  }

  /** Starts an attempt, or returns the one already running. */
  start(): LoginAttempt {
    if (this.closed > 0) throw new LoginClosedError();
    const running = this.entry;
    if (running && !running.finished) return running.attempt;
    const id = randomBytes(8).toString("hex");
    const entry: Entry = { dir: attemptDirOf(id), attempt: { id, state: "starting" }, buffer: "", after: "", finished: false };
    this.entry = entry;
    // Bounds the wait for earlier cleanups; the new process then gets the whole URL window.
    this.arm(entry, 2 * this.timeouts.urlMs);
    void this.launch(entry);
    return entry.attempt;
  }

  /** Hands the user's code to the login. Does nothing for a stale attempt id or an attempt that is not waiting for one. */
  submitCode(attemptId: string, code: string): LoginAttempt {
    const entry = this.entry;
    if (!entry) return { id: attemptId, state: "failed", error: LOGIN_FAILED };
    if (entry.finished || entry.committing || entry.attempt.id !== attemptId || entry.attempt.state !== "waiting" || !entry.proc) return entry.attempt;
    // The output so far holds the URL; what follows may echo the code, so it is only ever matched, never kept.
    entry.buffer = "";
    entry.after = "";
    entry.attempt = { id: attemptId, state: "checking" };
    this.arm(entry, this.timeouts.checkingMs);
    entry.proc.stdin.write(`${code}\n`);
    return entry.attempt;
  }

  /** Start over, or Stop signing in. Ends the attempt and clears it, unless its login is already being moved into place. */
  cancel(attemptId: string): void {
    const entry = this.entry;
    if (!entry || entry.attempt.id !== attemptId || (entry.committing && !entry.finished)) return;
    if (!entry.finished) this.fail(entry, LOGIN_FAILED, true);
    this.entry = undefined;
  }

  /** Runs a sign-out with no sign-in beside it: one under way is ended, or waited for once its login is being moved into place. */
  async whileClosed<T>(job: () => Promise<T>): Promise<T> {
    this.closed += 1;
    try {
      const { entry } = this;
      if (entry?.committing && !entry.finished) await entry.ending;
      if (entry) this.cancel(entry.attempt.id);
      return await job();
    } finally {
      this.closed -= 1;
    }
  }

  /** Runs a job with no sign-in beside it, unless one is under way: then nothing is done. */
  async ifIdle<T>(job: () => Promise<T>): Promise<T | undefined> {
    if (this.entry && !this.entry.finished) return undefined;
    this.closed += 1;
    try {
      return await job();
    } finally {
      this.closed -= 1;
    }
  }

  private async launch(entry: Entry): Promise<void> {
    try {
      // What a crashed daemon left running would answer the new URL's code too.
      await this.killStrays();
      if (entry.finished) return;
      this.arm(entry, this.timeouts.urlMs);
      const proc = this.o.spawn(entry.dir);
      entry.proc = proc;
      const decoder = new StringDecoder("utf8");
      proc.stdout.on("data", (chunk: Buffer | string) => this.onOutput(entry, typeof chunk === "string" ? chunk : decoder.write(chunk)));
      proc.onExit((code) => (entry.ending = this.onExit(entry, code)));
    } catch {
      this.fail(entry, LOGIN_FAILED, true);
    }
  }

  private onOutput(entry: Entry, text: string): void {
    if (entry.finished) return;
    if (entry.attempt.state === "starting") {
      entry.buffer = (entry.buffer + text).slice(-MAX_BUFFER);
      const url = extractLoginUrl(entry.buffer);
      if (url === undefined) return;
      if (!isAllowedUrl(url)) {
        this.fail(entry, LOGIN_FAILED, true);
        return;
      }
      console.log("[claude] sign-in URL captured");
      entry.attempt = { id: entry.attempt.id, state: "waiting", url };
      this.arm(entry, this.timeouts.finishMs);
    } else if (entry.attempt.state === "checking") {
      entry.after = (entry.after + text).slice(-MAX_BUFFER);
      if (REJECTION_LINES.some((re) => re.test(entry.after))) this.fail(entry, CODE_REJECTED, true);
    }
  }

  private async onExit(entry: Entry, code: number | null): Promise<void> {
    if (entry.finished) return;
    const rejected = REJECTION_LINES.some((re) => re.test(entry.after));
    if (code !== 0) return this.fail(entry, rejected ? CODE_REJECTED : LOGIN_FAILED, false);
    try {
      // Once the move starts the live login may already be replaced, so the outcome has to reach the Clots.
      entry.committing = true;
      clearTimeout(entry.timer);
      // Exit 0 alone proves nothing (Ctrl-C also exits 0): the credentials the attempt left decide.
      if (!(await this.o.exec.moveAttemptCredentials(entry.dir))) return this.fail(entry, LOGIN_FAILED, false);
      // Before the sign-in is taken up, which may restart the container it is in.
      await this.o.exec.removeAttemptFolder(entry.dir).catch(() => undefined);
      const email = await this.o.onSignedIn();
      this.finish(entry, email === undefined ? { id: entry.attempt.id, state: "done" } : { id: entry.attempt.id, state: "done", email });
    } catch {
      this.fail(entry, LOGIN_FAILED, false);
    }
  }

  /** A pkill matches every sign-in, so each one waits for the one before: a late one would end a newer attempt's login. */
  private killStrays(): Promise<void> {
    this.cleanup = this.cleanup.then(() => this.o.exec.killLoginProcesses()).catch(() => undefined);
    return this.cleanup;
  }

  /** (Re)starts the one timer an attempt has: no URL, no code, or no verdict in time. */
  private arm(entry: Entry, ms: number): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.fail(entry, LOGIN_FAILED, true), ms);
  }

  private finish(entry: Entry, attempt: LoginAttempt): void {
    entry.finished = true;
    entry.attempt = attempt;
    entry.buffer = "";
    entry.after = "";
    clearTimeout(entry.timer);
  }

  /** Ends the attempt as failed with one of the fixed texts. `kill` is false when the process has already exited. */
  private fail(entry: Entry, error: string, kill: boolean): void {
    if (entry.finished) return;
    this.finish(entry, { id: entry.attempt.id, state: "failed", error });
    if (kill) {
      try {
        entry.proc?.kill();
      } catch {
        // already gone
      }
      void this.killStrays();
    }
    void this.o.exec.removeAttemptFolder(entry.dir).catch(() => undefined);
  }
}
