import { describe, expect, it, vi } from "vitest";
import { accountRun, ClaudeAccount, DEAD_LOGIN_MESSAGE, type LoginCopy, type LoginHome } from "../src/agent/claude-account.js";

const TOKEN_ENV = { CLAUDE_CODE_OAUTH_TOKEN: "tok", GH_TOKEN: "g" };
const LOGIN_ENV = { GH_TOKEN: "g" };
const HOUR = 60 * 60_000;
const MINUTE = 60_000;
type Result = { ok: boolean; error?: string };

function setup(o: { signedIn?: boolean; expired?: boolean; expiresIn?: number } = {}) {
  let now = 1_000_000;
  let issued = 0;
  const copyOf = (expiresIn: number): LoginCopy => ({ credentials: { accessToken: `access-${(issued += 1)}`, expiresAt: now + expiresIn }, account: { emailAddress: "owner@example.com" } });
  const stored: { expired?: boolean; login?: LoginCopy; leftover?: boolean } = o.expired ? { expired: true } : o.signedIn === false ? {} : { login: copyOf(o.expiresIn ?? 8 * HOUR) };
  let renewal: "renewed" | "rejected" | "failed" = "renewed";
  const home: LoginHome = {
    ensure: vi.fn(async () => undefined),
    read: vi.fn(async () => ({ ...stored })),
    renew: vi.fn(async () => {
      if (renewal === "renewed") stored.login = copyOf(8 * HOUR);
      return renewal;
    }),
    markExpired: vi.fn(async () => {
      stored.expired = true;
    }),
    remove: vi.fn(async () => {
      delete stored.login;
      delete stored.expired;
      delete stored.leftover;
      return { ended: true, clean: true };
    }),
  };
  /** What each Clot's container holds, and the ones that cannot be written to. */
  const held: Record<string, string | null> = {};
  const down = new Set<string>();
  const writes: string[] = [];
  const ownLogins = new Set<string>();
  const envs: Record<string, Record<string, string>[]> = {};
  const posts: [string | undefined, string][] = [];
  const signingIn = { now: false };
  const account = new ClaudeAccount({
    ownLogins,
    home,
    writeCopy: async (clot, login) => {
      if (down.has(clot)) throw new Error("container stopped");
      writes.push(clot);
      held[clot] = login?.credentials.accessToken ?? null;
    },
    runnerOf: (clot) => ({ setEnv: (env) => void (envs[clot] ??= []).push(env) }),
    envFor: (own) => (own ? LOGIN_ENV : TOKEN_ENV),
    post: (clot, text) => void posts.push([clot, text]),
    now: () => now,
    ifNoneSigningIn: async (job) => (signingIn.now ? undefined : job()),
  });
  return {
    account,
    home,
    held,
    down,
    writes,
    ownLogins,
    envs,
    posts,
    stored,
    signingIn,
    copyOf,
    advance: (ms: number) => void (now += ms),
    renewalIs: (r: typeof renewal) => void (renewal = r),
    /** Waits for everything queued before it. */
    settle: () => account.attach("settle").then(() => account.detach("settle")),
    async ready(...clots: string[]) {
      await account.prepare();
      for (const clot of clots) await account.attach(clot);
    },
  };
}

describe("ClaudeAccount", () => {
  it("gives every Clot a copy of the one login, and runs them on it", async () => {
    const s = setup();
    await s.ready("Home", "Test");
    expect(s.account.state()).toEqual({ state: "signed-in", email: "owner@example.com" });
    expect(s.held).toEqual({ Home: "access-1", Test: "access-1" });
    expect([...s.ownLogins]).toEqual(["Home", "Test"]);
    expect(s.envs.Test).toEqual([LOGIN_ENV]);
  });

  it("signs every Clot out, which then runs on the token", async () => {
    const s = setup();
    await s.ready("Home", "Test");
    expect(await s.account.signOut()).toBeUndefined();
    expect(s.account.state()).toEqual({ state: "signed-out" });
    expect(s.held).toEqual({ Home: null, Test: null });
    expect(s.ownLogins.size).toBe(0);
    expect(s.envs.Test!.at(-1)).toEqual(TOKEN_ENV);
    // The user did it: nothing is said in a chat.
    expect(s.posts).toEqual([]);
  });

  it("says what a sign-out could not finish, and keeps trying to take the copy out", async () => {
    const s = setup();
    await s.ready("Home", "Test");
    s.down.add("Test");
    vi.mocked(s.home.remove).mockImplementationOnce(async () => {
      delete s.stored.login;
      return { ended: false, clean: true };
    });
    const notice = await s.account.signOut();
    expect(notice).toContain("end it at claude.ai too");
    expect(notice).toContain("couldn't be removed from Test yet");
    expect(s.held).toEqual({ Home: null, Test: "access-1" });
    await s.account.keepFresh();
    s.down.delete("Test");
    await s.account.keepFresh();
    expect(s.held.Test).toBe("access-1");
    s.advance(5 * MINUTE);
    await s.account.keepFresh();
    expect(s.held.Test).toBeNull();
    const writes = s.writes.length;
    s.advance(HOUR);
    await s.account.keepFresh();
    expect(s.writes).toHaveLength(writes);
  });

  it("takes the copies out when only a leftover stays, claims nothing it does not know, and removes the leftover later", async () => {
    const s = setup();
    await s.ready("Home");
    vi.mocked(s.home.remove).mockImplementationOnce(async () => {
      delete s.stored.login;
      return { ended: false, clean: false };
    });
    const notice = await s.account.signOut();
    expect(notice).toContain("end it at claude.ai too");
    expect(notice).toContain("leftover of the sign-in");
    expect(s.held).toEqual({ Home: null });
    await s.account.keepFresh();
    expect(s.home.remove).toHaveBeenCalledTimes(2);
    s.advance(HOUR);
    await s.account.keepFresh();
    expect(s.home.remove).toHaveBeenCalledTimes(2);
  });

  it("removes a leftover it finds at its start, but never beside a sign-in", async () => {
    const s = setup({ signedIn: false });
    s.stored.leftover = true;
    await s.ready("Home");
    s.signingIn.now = true;
    await s.account.keepFresh();
    expect(s.home.remove).not.toHaveBeenCalled();
    s.signingIn.now = false;
    s.advance(5 * MINUTE);
    await s.account.keepFresh();
    await s.account.keepFresh();
    expect(s.home.remove).toHaveBeenCalledTimes(1);
  });

  it("stays signed in when the login could not be removed", async () => {
    const s = setup();
    await s.ready("Home");
    vi.mocked(s.home.remove).mockResolvedValueOnce({ ended: false, clean: false });
    await expect(s.account.signOut()).rejects.toThrow("still there");
    expect(s.account.state().state).toBe("signed-in");
    expect(s.held).toEqual({ Home: "access-1" });
  });

  it("takes any login out of a Clot's container when nobody is signed in", async () => {
    const s = setup({ signedIn: false });
    await s.ready("Home");
    expect(s.account.state()).toEqual({ state: "signed-out" });
    expect(s.held).toEqual({ Home: null });
    expect(s.ownLogins.size).toBe(0);
    expect(s.envs.Home).toEqual([TOKEN_ENV]);
  });

  it("takes nothing out of a container while the login cannot be read, and reads it again later", async () => {
    const s = setup();
    vi.mocked(s.home.read).mockRejectedValueOnce(new Error("docker is down"));
    await expect(s.account.prepare()).rejects.toThrow();
    await s.account.attach("Home");
    expect(s.writes).toEqual([]);
    expect(s.envs.Home).toEqual([TOKEN_ENV]);
    await s.account.keepFresh();
    expect(s.held.Home).toBe("access-1");
    expect(s.envs.Home!.at(-1)).toEqual(LOGIN_ENV);
  });

  it("a sign-in reaches every Clot at once, and gives the email", async () => {
    const s = setup({ signedIn: false });
    await s.ready("Home", "Test");
    s.stored.login = s.copyOf(8 * HOUR);
    expect(await s.account.onSignedIn()).toBe("owner@example.com");
    expect(s.held).toEqual({ Home: "access-1", Test: "access-1" });
    expect([...s.ownLogins]).toEqual(["Home", "Test"]);
  });

  it("renews the login half an hour before it runs out, and not before", async () => {
    const s = setup();
    await s.ready("Home", "Test");
    s.advance(7 * HOUR);
    await s.account.keepFresh();
    expect(s.home.renew).not.toHaveBeenCalled();
    s.advance(31 * MINUTE);
    await s.account.keepFresh();
    await s.account.keepFresh();
    expect(s.home.renew).toHaveBeenCalledTimes(1);
    expect(s.held).toEqual({ Home: "access-2", Test: "access-2" });
  });

  it("keeps the Clots on a login that could not be renewed while it lasts, then on the token until it can", async () => {
    const s = setup();
    await s.ready("Home");
    s.renewalIs("failed");
    s.advance(7 * HOUR + 40 * MINUTE);
    await s.account.keepFresh();
    await s.account.keepFresh();
    expect(s.home.renew).toHaveBeenCalledTimes(1);
    expect(s.ownLogins.has("Home")).toBe(true);
    s.advance(21 * MINUTE);
    await s.account.keepFresh();
    expect(s.ownLogins.has("Home")).toBe(false);
    expect(s.envs.Home!.at(-1)).toEqual(TOKEN_ENV);
    expect(s.posts).toEqual([]);
    s.renewalIs("renewed");
    s.advance(6 * MINUTE);
    await s.account.keepFresh();
    expect(s.ownLogins.has("Home")).toBe(true);
    expect(s.account.state().state).toBe("signed-in");
  });

  it("a rejected renewal ends the sign-in: every Clot goes back to the token and it is said once", async () => {
    const s = setup();
    await s.ready("Home", "Test");
    s.renewalIs("rejected");
    s.account.onAuthError("Test");
    s.account.onAuthError("Home");
    await s.settle();
    expect(s.account.state()).toEqual({ state: "expired" });
    expect(s.home.markExpired).toHaveBeenCalledTimes(1);
    expect(s.held).toMatchObject({ Home: null, Test: null });
    expect(s.ownLogins.size).toBe(0);
    expect(s.envs.Home!.at(-1)).toEqual(TOKEN_ENV);
    expect(s.posts).toEqual([["Test", DEAD_LOGIN_MESSAGE]]);
  });

  it("says nothing at start of a login already found dead", async () => {
    const s = setup({ expired: true });
    await s.ready("Home");
    expect(s.account.state()).toEqual({ state: "expired" });
    expect(s.posts).toEqual([]);
  });

  it("renews after a failed turn, and ends the sign-in when the renewed one fails too", async () => {
    const s = setup();
    await s.ready("Home");
    s.account.onAuthError("Home");
    await s.settle();
    expect(s.held.Home).toBe("access-2");
    expect(s.account.state().state).toBe("signed-in");
    expect(s.posts).toEqual([]);
    s.account.onAuthError("Home");
    await s.settle();
    expect(s.account.state()).toEqual({ state: "expired" });
    expect(s.posts).toEqual([["Home", DEAD_LOGIN_MESSAGE]]);
  });

  it("ignores a failure that a renewal has overtaken", async () => {
    const s = setup();
    await s.ready("Home");
    s.advance(8 * HOUR);
    const renewing = s.account.keepFresh();
    s.account.onAuthError("Home");
    await renewing;
    await s.settle();
    expect(s.home.renew).toHaveBeenCalledTimes(1);
    expect(s.account.state().state).toBe("signed-in");
  });

  it("hands the copy again, later, to a container that would not take it", async () => {
    const s = setup();
    s.down.add("Test");
    await s.ready("Home", "Test");
    expect(s.ownLogins.has("Test")).toBe(false);
    expect(s.envs.Test).toEqual([TOKEN_ENV]);
    s.down.clear();
    await s.account.keepFresh();
    expect(s.held.Test).toBe("access-1");
    expect(s.ownLogins.has("Test")).toBe(true);
    // The Clot that had it is left alone.
    expect(s.writes).toEqual(["Home", "Test"]);
  });

  it("a container that will not take the copy holds up no renewal", async () => {
    const s = setup();
    s.down.add("Test");
    await s.ready("Home", "Test");
    await s.account.keepFresh();
    s.account.onAuthError("Home");
    await s.settle();
    expect(s.home.renew).toHaveBeenCalledTimes(1);
    expect(s.held.Home).toBe("access-2");
  });

  it("leaves a Clot on another engine without a login, and takes out the one it had", async () => {
    const s = setup();
    await s.ready("Home", "Pilot");
    await s.account.leaveOut("Pilot");
    expect(s.held).toEqual({ Home: "access-1", Pilot: null });
    await s.account.onSignedIn();
    s.advance(24 * HOUR);
    await s.account.keepFresh();
    expect(s.held.Pilot).toBeNull();
    expect([...s.ownLogins]).toEqual(["Home"]);
    s.down.add("Pilot");
    await expect(s.account.leaveOut("Pilot")).rejects.toThrow();
  });

  it("forgets a Clot that is removed", async () => {
    const s = setup();
    await s.ready("Home", "Test");
    s.account.detach("Test");
    s.writes.length = 0;
    await s.account.onSignedIn();
    expect(s.writes).toEqual(["Home"]);
    expect([...s.ownLogins]).toEqual(["Home"]);
  });
});

describe("accountRun (the sweep's run)", () => {
  const request = {} as never;

  it("skips when no Clot holds the login", async () => {
    const run = accountRun({ names: () => ["Home", "Test"], ownLogins: new Set<string>(), runnerOf: () => ({ runOneOff: async (): Promise<Result> => ({ ok: true }) }) });
    const result = await run(request);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("no claude.ai login");
  });

  it("runs in the first Clot that holds the login, looked up at each call, with no restart", async () => {
    const ownLogins = new Set<string>();
    const ran: string[] = [];
    const told: string[] = [];
    const run = accountRun({
      names: () => ["Home", "Test", "Other"],
      ownLogins,
      ran: (clot) => void told.push(clot),
      runnerOf: (clot) => ({
        runOneOff: async (): Promise<Result> => {
          ran.push(clot);
          return { ok: true };
        },
      }),
    });
    expect((await run(request)).ok).toBe(false);
    ownLogins.add("Other");
    ownLogins.add("Test");
    expect((await run(request)).ok).toBe(true);
    expect(ran).toEqual(["Test"]);
    ownLogins.delete("Test");
    await run(request);
    expect(ran).toEqual(["Test", "Other"]);
    expect(told).toEqual(["Test", "Other"]);
  });
});
