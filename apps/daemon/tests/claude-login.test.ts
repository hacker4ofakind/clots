import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeLogin, extractLoginUrl, LoginClosedError, type LoginExec, type LoginProcess } from "../src/agent/claude-login.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/claude-login/${name}`, import.meta.url), "utf8");
const URL_PROMPT = fixture("url-prompt.txt");
const URL_TTY = fixture("url-prompt-tty.txt");
const URL_IN_PROMPT = /https:\/\/claude\.ai\/oauth\/authorize\?\S+/.exec(URL_PROMPT)![0];

const GENERIC = "Sign-in didn't finish. Try again.";
const REJECTED = "That code didn't work. Start over and try again.";
const CODE = "SECRETCODEvalue1234567890#statepart987654321";

class FakeProcess implements LoginProcess {
  stdout = new PassThrough();
  written: string[] = [];
  stdin = new PassThrough();
  killed = 0;
  private events = new EventEmitter();
  constructor() {
    this.stdin.on("data", (d: Buffer) => this.written.push(d.toString()));
  }
  kill() {
    this.killed++;
  }
  onExit(cb: (code: number | null) => void) {
    this.events.on("exit", cb);
  }
  print(text: string) {
    this.stdout.write(text);
  }
  /** Like the real process: the exit is reported once everything it printed has been delivered. */
  exit(code: number | null) {
    this.stdout.once("end", () => this.events.emit("exit", code));
    this.stdout.end();
  }
}

function setup(over: { move?: boolean; email?: string | undefined; timeouts?: { urlMs: number; finishMs: number; checkingMs: number } } = {}) {
  const procs: FakeProcess[] = [];
  const spawned: { dir: string }[] = [];
  const calls: string[] = [];
  const exec: LoginExec = {
    killLoginProcesses: vi.fn(async () => void calls.push("pkill")),
    moveAttemptCredentials: vi.fn(async (d: string) => {
      calls.push(`move:${d}`);
      return over.move ?? true;
    }),
    removeAttemptFolder: vi.fn(async (d: string) => void calls.push(`rm:${d}`)),
  };
  const onSignedIn = vi.fn(async () => ("email" in over ? over.email : "owner@example.com"));
  const login = new ClaudeLogin({
    spawn: (dir) => {
      const p = new FakeProcess();
      procs.push(p);
      spawned.push({ dir });
      return p;
    },
    exec,
    onSignedIn,
    ...(over.timeouts ? { timeouts: over.timeouts } : {}),
  });
  return { login, procs, spawned, calls, exec, onSignedIn };
}

/** Lets the async start (pkill, then spawn) and any stream callbacks run. */
const settle = () => vi.advanceTimersByTimeAsync(0);

async function toWaiting(s: ReturnType<typeof setup>) {
  s.login.start();
  await settle();
  s.procs[0]!.print(URL_PROMPT);
  await settle();
  return s.login.attempt()!;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("extractLoginUrl", () => {
  it("finds the URL in the captured prompt", () => {
    expect(extractLoginUrl(URL_PROMPT)).toBe(URL_IN_PROMPT);
  });
  it("finds it through the tty capture's carriage returns and hyperlink escapes", () => {
    expect(extractLoginUrl(URL_TTY)).toMatch(/^https:\/\/claude\.ai\/oauth\/authorize\?z-[\w-]+$/);
  });
  it("finds it through ANSI colour codes", () => {
    expect(extractLoginUrl("visit:\n\u001b[4m\u001b[34mhttps://claude.ai/oauth/authorize?z-abc_DEF-123\u001b[0m\n> ")).toBe("https://claude.ai/oauth/authorize?z-abc_DEF-123");
  });
  it("takes nothing until whitespace follows, so a half-arrived URL is never used", () => {
    const cut = URL_PROMPT.indexOf("?z-") + 8;
    expect(extractLoginUrl(URL_PROMPT.slice(0, cut))).toBeUndefined();
    expect(extractLoginUrl(URL_PROMPT.slice(0, URL_PROMPT.indexOf("\nPaste")))).toBeUndefined();
    expect(extractLoginUrl(URL_PROMPT)).toBeDefined();
  });
  it("returns nothing when there is no URL", () => {
    expect(extractLoginUrl("Opening browser to sign in…\n")).toBeUndefined();
  });
});

describe("ClaudeLogin", () => {
  it("starts, spawns in a fresh folder after clearing stray logins, and captures the URL", async () => {
    const s = setup();
    const first = s.login.start();
    expect(first.state).toBe("starting");
    await settle();
    expect(s.calls[0]).toBe("pkill");
    expect(s.spawned).toHaveLength(1);
    expect(s.spawned[0]!.dir).toMatch(/^\/home\/clot\/\.claude-login-[a-z0-9]+$/);
    s.procs[0]!.print(URL_PROMPT);
    await settle();
    expect(s.login.attempt()).toEqual({ id: first.id, state: "waiting", url: URL_IN_PROMPT });
  });

  it("captures a URL that arrives split across chunks", async () => {
    const s = setup();
    s.login.start();
    await settle();
    const cut = URL_PROMPT.indexOf("?z-") + 10;
    s.procs[0]!.print(URL_PROMPT.slice(0, cut));
    await settle();
    expect(s.login.attempt()!.state).toBe("starting");
    s.procs[0]!.print(URL_PROMPT.slice(cut));
    await settle();
    expect(s.login.attempt()).toMatchObject({ state: "waiting", url: URL_IN_PROMPT });
  });

  it("captures the URL from the tty capture", async () => {
    const s = setup();
    s.login.start();
    await settle();
    s.procs[0]!.print(URL_TTY);
    await settle();
    expect(s.login.attempt()).toMatchObject({ state: "waiting", url: expect.stringMatching(/^https:\/\/claude\.ai\/oauth\/authorize\?z-/) });
  });

  it("accepts console.anthropic.com too", async () => {
    const s = setup();
    s.login.start();
    await settle();
    s.procs[0]!.print("visit:\nhttps://console.anthropic.com/oauth/authorize?z-x\n> ");
    await settle();
    expect(s.login.attempt()!.state).toBe("waiting");
  });

  it.each(["https://evil.example/oauth/authorize?z-x", "https://claude.ai.evil.example/x", "http://claude.ai/x", "https://claude.ai@evil.example/x"])(
    "ends the attempt, kills it and never sends the URL when it is %s",
    async (url) => {
      const s = setup();
      s.login.start();
      await settle();
      s.procs[0]!.print(`visit:\n${url}\n> `);
      await settle();
      const a = s.login.attempt()!;
      expect(a).toMatchObject({ state: "failed", error: GENERIC });
      expect(JSON.stringify(a)).not.toContain("evil");
      expect(s.procs[0]!.killed).toBe(1);
      expect(s.calls.filter((c) => c === "pkill")).toHaveLength(2);
      expect(s.calls.some((c) => c.startsWith("rm:"))).toBe(true);
    },
  );

  it("times out without a URL, with a kill and a pkill", async () => {
    const s = setup();
    s.login.start();
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.login.attempt()).toMatchObject({ state: "failed", error: GENERIC });
    expect(s.procs[0]!.killed).toBe(1);
    expect(s.calls.filter((c) => c === "pkill")).toHaveLength(2);
  });

  it("times out 10 minutes after the URL", async () => {
    const s = setup();
    await toWaiting(s);
    await vi.advanceTimersByTimeAsync(599_000);
    expect(s.login.attempt()!.state).toBe("waiting");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.login.attempt()).toMatchObject({ state: "failed", error: GENERIC });
    expect(s.procs[0]!.killed).toBe(1);
    expect(s.calls.filter((c) => c === "pkill")).toHaveLength(2);
  });

  it("times out a check that lasts over 60 seconds", async () => {
    const s = setup();
    const a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    expect(s.login.attempt()!.state).toBe("checking");
    await vi.advanceTimersByTimeAsync(61_000);
    expect(s.login.attempt()).toMatchObject({ state: "failed", error: GENERIC });
    expect(s.procs[0]!.killed).toBe(1);
    expect(s.calls.filter((c) => c === "pkill")).toHaveLength(2);
  });

  it("writes the code as one line and moves to checking", async () => {
    const s = setup();
    const a = await toWaiting(s);
    const after = s.login.submitCode(a.id, CODE);
    expect(after).toEqual({ id: a.id, state: "checking" });
    expect(s.procs[0]!.written.join("")).toBe(`${CODE}\n`);
  });

  it("writes a double Finish once", async () => {
    const s = setup();
    const a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    const again = s.login.submitCode(a.id, CODE);
    expect(again.state).toBe("checking");
    expect(s.procs[0]!.written).toHaveLength(1);
  });

  it("ignores a code for another attempt id, or while not waiting", async () => {
    const s = setup();
    s.login.start();
    await settle();
    const starting = s.login.attempt()!;
    expect(s.login.submitCode(starting.id, CODE)).toEqual(starting);
    s.procs[0]!.print(URL_PROMPT);
    await settle();
    const waiting = s.login.attempt()!;
    expect(s.login.submitCode("stale", CODE)).toEqual(waiting);
    expect(s.procs[0]!.written).toHaveLength(0);
    expect(setup().login.submitCode(waiting.id, CODE).state).toBe("failed");
  });

  it("gives the rejected-code text when the CLI rejects the code", async () => {
    const s = setup();
    const a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    s.procs[0]!.print(fixture("code-rejected.txt"));
    s.procs[0]!.exit(1);
    await settle();
    expect(s.login.attempt()).toMatchObject({ state: "failed", error: REJECTED });
    expect(s.calls.some((c) => c.startsWith("move:"))).toBe(false);
  });

  it("gives the rejected-code text, and kills, when the CLI says the code is not whole and waits again", async () => {
    const s = setup();
    const a = await toWaiting(s);
    s.login.submitCode(a.id, "nohash");
    s.procs[0]!.print(fixture("code-format-error.txt"));
    await settle();
    expect(s.login.attempt()).toMatchObject({ state: "failed", error: REJECTED });
    expect(s.procs[0]!.killed).toBe(1);
    expect(s.calls.filter((c) => c === "pkill")).toHaveLength(2);
  });

  it("recognises the rejection when its text is split across chunks", async () => {
    const s = setup();
    const a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    const text = fixture("code-rejected.txt");
    s.procs[0]!.print(text.slice(0, 20));
    await settle();
    s.procs[0]!.print(text.slice(20));
    await settle();
    expect(s.login.attempt()).toMatchObject({ state: "failed", error: REJECTED });
  });

  it("gives the generic text for any other non-zero exit", async () => {
    const s = setup();
    const a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    s.procs[0]!.print("something unexpected\n");
    s.procs[0]!.exit(2);
    await settle();
    expect(s.login.attempt()).toMatchObject({ state: "failed", error: GENERIC });
  });

  it("fails on exit 0 with no valid credentials", async () => {
    const s = setup({ move: false });
    const a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    s.procs[0]!.print(fixture("success.txt"));
    s.procs[0]!.exit(0);
    await settle();
    expect(s.login.attempt()).toMatchObject({ state: "failed", error: GENERIC });
    expect(s.onSignedIn).not.toHaveBeenCalled();
  });

  it("signs in on exit 0 with valid credentials: moves them, calls onSignedIn once, reports the email", async () => {
    const s = setup();
    const a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    s.procs[0]!.print(fixture("success.txt"));
    s.procs[0]!.exit(0);
    await settle();
    expect(s.login.attempt()).toEqual({ id: a.id, state: "done", email: "owner@example.com" });
    expect(s.onSignedIn).toHaveBeenCalledTimes(1);
    expect(s.exec.moveAttemptCredentials).toHaveBeenCalledWith(s.spawned[0]!.dir);
  });

  it("is done without an email when onSignedIn finds none", async () => {
    const s = setup({ email: undefined });
    const a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    s.procs[0]!.exit(0);
    await settle();
    expect(s.login.attempt()).toEqual({ id: a.id, state: "done" });
  });

  it("fails when onSignedIn throws", async () => {
    const s = setup();
    s.onSignedIn.mockRejectedValueOnce(new Error("boom"));
    const a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    s.procs[0]!.exit(0);
    await settle();
    expect(s.login.attempt()).toMatchObject({ state: "failed", error: GENERIC });
  });

  it("removes the attempt folder on success, failure, timeout and cancel", async () => {
    // success
    let s = setup();
    let a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    s.procs[0]!.exit(0);
    await settle();
    expect(s.calls).toContain(`rm:${s.spawned[0]!.dir}`);
    // failure
    s = setup();
    a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    s.procs[0]!.print(fixture("code-rejected.txt"));
    s.procs[0]!.exit(1);
    await settle();
    expect(s.calls).toContain(`rm:${s.spawned[0]!.dir}`);
    // timeout
    s = setup();
    await toWaiting(s);
    await vi.advanceTimersByTimeAsync(601_000);
    expect(s.calls).toContain(`rm:${s.spawned[0]!.dir}`);
    // cancel
    s = setup();
    a = await toWaiting(s);
    s.login.cancel(a.id);
    await settle();
    expect(s.calls).toContain(`rm:${s.spawned[0]!.dir}`);
    expect(s.procs[0]!.killed).toBe(1);
    expect(s.calls.filter((c) => c === "pkill")).toHaveLength(2);
  });

  it("clears the attempt on cancel and ignores a cancel for another id", async () => {
    const s = setup();
    const a = await toWaiting(s);
    s.login.cancel("stale");
    expect(s.login.attempt()!.state).toBe("waiting");
    s.login.cancel(a.id);
    expect(s.login.attempt()).toBeNull();
    s.procs[0]!.exit(0);
    await settle();
    expect(s.onSignedIn).not.toHaveBeenCalled();
  });

  it("does not cancel or time out once the credentials are being moved into place", async () => {
    const s = setup();
    let release!: (moved: boolean) => void;
    vi.mocked(s.exec.moveAttemptCredentials).mockImplementation(() => new Promise<boolean>((resolve) => (release = resolve)));
    const a = await toWaiting(s);
    s.login.submitCode(a.id, CODE);
    s.procs[0]!.exit(0);
    await settle();
    s.login.cancel(a.id);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(s.login.attempt()).toEqual({ id: a.id, state: "checking" });
    release(true);
    await settle();
    expect(s.onSignedIn).toHaveBeenCalledTimes(1);
    expect(s.login.attempt()).toEqual({ id: a.id, state: "done", email: "owner@example.com" });
  });

  it("starts the next login only after the old one's cleanup has finished", async () => {
    const s = setup();
    const a = await toWaiting(s);
    let release!: () => void;
    vi.mocked(s.exec.killLoginProcesses).mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
    s.login.cancel(a.id);
    s.login.start();
    await settle();
    expect(s.spawned).toHaveLength(1);
    release();
    await settle();
    expect(s.spawned).toHaveLength(2);
  });

  it("returns the running attempt for a second start, without spawning", async () => {
    const s = setup();
    const a = await toWaiting(s);
    const again = s.login.start();
    expect(again).toEqual(a);
    await settle();
    expect(s.spawned).toHaveLength(1);
    // also while still starting
    const t = setup();
    const one = t.login.start();
    const two = t.login.start();
    await settle();
    expect(two.id).toBe(one.id);
    expect(t.spawned).toHaveLength(1);
  });

  it("gives the new process its whole URL window after a slow cleanup", async () => {
    const s = setup();
    let release!: () => void;
    vi.mocked(s.exec.killLoginProcesses).mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
    s.login.start();
    await vi.advanceTimersByTimeAsync(25_000);
    release();
    await settle();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.login.attempt()!.state).toBe("starting");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(s.login.attempt()!.state).toBe("failed");
  });

  it("still ends an attempt whose cleanup never returns", async () => {
    const s = setup();
    vi.mocked(s.exec.killLoginProcesses).mockImplementationOnce(() => new Promise<void>(() => undefined));
    s.login.start();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(s.login.attempt()!.state).toBe("failed");
    expect(s.spawned).toHaveLength(0);
  });

  it("keeps a failed attempt readable, and a new start replaces it", async () => {
    const s = setup();
    s.login.start();
    await settle();
    await vi.advanceTimersByTimeAsync(31_000);
    const failed = s.login.attempt()!;
    expect(failed.state).toBe("failed");
    expect(s.login.attempt()).toEqual(failed);
    const next = s.login.start();
    expect(next.state).toBe("starting");
    expect(next.id).not.toBe(failed.id);
  });

  it("uses shorter timeouts when given", async () => {
    const s = setup({ timeouts: { urlMs: 1000, finishMs: 2000, checkingMs: 500 } });
    s.login.start();
    await settle();
    await vi.advanceTimersByTimeAsync(1100);
    expect(s.login.attempt()!.state).toBe("failed");
  });

  it("never lets the code reach a console call or an error", async () => {
    const calls: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void calls.push(args.map(String).join(" "))));
    try {
      const s = setup();
      const a = await toWaiting(s);
      s.login.submitCode(a.id, CODE);
      // The CLI's echo of the code (a tty prints it) and a rejection.
      s.procs[0]!.print(`${CODE}\r\n`);
      s.procs[0]!.print(fixture("code-rejected.txt"));
      s.procs[0]!.exit(1);
      await settle();
      const b = await (async () => {
        s.login.start();
        await settle();
        return s.login.attempt()!;
      })();
      expect(JSON.stringify(b)).not.toContain(CODE);
      expect(JSON.stringify(s.login.attempt())).not.toContain("SECRETCODE");
    } finally {
      spies.forEach((x) => x.mockRestore());
    }
    expect(calls.join("\n")).not.toContain("SECRETCODE");
    expect(calls.join("\n")).not.toContain("statepart");
    expect(calls.join("\n")).not.toContain("oauth/authorize");
  });

  it("logs the URL capture without the URL", async () => {
    const calls: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void calls.push(args.map(String).join(" ")));
    try {
      const s = setup();
      await toWaiting(s);
    } finally {
      spy.mockRestore();
    }
    expect(calls.join("\n")).toContain("sign-in URL captured");
    expect(calls.join("\n")).not.toContain("https://");
  });

  it("lets a sign-out wait for a login being moved into place, and starts none beside it", async () => {
    const s = setup();
    let release!: (moved: boolean) => void;
    vi.mocked(s.exec.moveAttemptCredentials).mockImplementation(() => new Promise<boolean>((resolve) => (release = resolve)));
    await toWaiting(s);
    s.login.submitCode(s.login.attempt()!.id, CODE);
    s.procs[0]!.exit(0);
    await settle();
    const order: string[] = [];
    s.onSignedIn.mockImplementation(async () => (order.push("signed in"), "owner@example.com"));
    const out = s.login.whileClosed(async () => void order.push("signed out"));
    await settle();
    expect(order).toEqual([]);
    expect(() => s.login.start()).toThrow(LoginClosedError);
    release(true);
    await settle();
    await out;
    expect(order).toEqual(["signed in", "signed out"]);
    expect(s.login.start().state).toBe("starting");
  });

  it("does a job only while nobody is signing in, and lets nobody start beside it", async () => {
    const s = setup();
    let release!: () => void;
    const job = vi.fn(() => new Promise<string>((resolve) => (release = () => resolve("done"))));
    const run = s.login.ifIdle(job);
    expect(() => s.login.start()).toThrow(LoginClosedError);
    release();
    expect(await run).toBe("done");
    await toWaiting(s);
    expect(await s.login.ifIdle(job)).toBeUndefined();
    expect(job).toHaveBeenCalledTimes(1);
  });

  it("ends a sign-in that still waits for its code when someone signs out", async () => {
    const s = setup();
    await toWaiting(s);
    await s.login.whileClosed(async () => undefined);
    expect(s.login.attempt()).toBeNull();
    expect(s.procs[0]!.killed).toBe(1);
  });

});
