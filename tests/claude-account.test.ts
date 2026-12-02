import { describe, expect, it, vi } from "vitest";
import { accountRun, ClaudeAccounts, DEAD_LOGIN_MESSAGE } from "../src/agent/claude-account.js";

const TOKEN_ENV = { CLAUDE_CODE_OAUTH_TOKEN: "tok", GH_TOKEN: "g" };
const LOGIN_ENV = { GH_TOKEN: "g" };
type Status = { loggedIn: boolean; email?: string } | Error;

function setup(over: { own?: string[]; status?: Status } = {}) {
  const ownLogins = new Set<string>(over.own ?? []);
  const envs: Record<string, Record<string, string>[]> = {};
  const posts: [string, string][] = [];
  const logs: string[] = [];
  let now = 1_000_000;
  let status: Status = over.status ?? { loggedIn: true, email: "owner@example.com" };
  const authStatus = vi.fn(async () => {
    if (status instanceof Error) throw status;
    return status;
  });
  const accounts = new ClaudeAccounts({
    ownLogins,
    runnerOf: (clot) => ({ setEnv: (env) => void (envs[clot] ??= []).push(env) }),
    envFor: (own) => (own ? LOGIN_ENV : TOKEN_ENV),
    authStatus,
    post: (clot, text) => void posts.push([clot, text]),
    now: () => now,
    log: (text) => void logs.push(text),
  });
  return {
    accounts,
    ownLogins,
    envs,
    posts,
    logs,
    authStatus,
    advance: (ms: number) => void (now += ms),
    setStatus: (s: Status) => void (status = s),
  };
}
const TEN_MIN = 10 * 60_000;
type Result = { ok: boolean; error?: string };

describe("ClaudeAccounts", () => {
  it("reports a Clot with no login as signed out, without asking the container", async () => {
    const s = setup();
    expect(await s.accounts.account("Home")).toEqual({ state: "signed-out" });
    expect(s.authStatus).not.toHaveBeenCalled();
  });

  it("onSignedIn adds the Clot to ownLogins, switches its runner off the token, and returns the email", async () => {
    const s = setup();
    expect(await s.accounts.onSignedIn("Test")).toBe("owner@example.com");
    expect(s.ownLogins.has("Test")).toBe(true);
    expect(s.envs.Test).toEqual([LOGIN_ENV]);
    expect(await s.accounts.account("Test")).toEqual({ state: "signed-in", email: "owner@example.com" });
    expect(s.envs.Home).toBeUndefined();
  });

  it("onSignedIn still signs in when the email cannot be read", async () => {
    const s = setup({ status: new Error("down") });
    expect(await s.accounts.onSignedIn("Test")).toBeUndefined();
    expect(s.ownLogins.has("Test")).toBe(true);
    expect(s.envs.Test).toEqual([LOGIN_ENV]);
  });

  it("onSignedIn clears an expiry", async () => {
    const s = setup({ own: ["Test"] });
    s.accounts.onAuthError("Test");
    expect(await s.accounts.account("Test")).toEqual({ state: "expired" });
    await s.accounts.onSignedIn("Test");
    expect(await s.accounts.account("Test")).toEqual({ state: "signed-in", email: "owner@example.com" });
  });

  it("onAuthError removes the Clot from ownLogins, puts the token back in the env, marks it expired and posts once, even when fired twice", async () => {
    const s = setup({ own: ["Test"] });
    s.accounts.onAuthError("Test");
    s.accounts.onAuthError("Test");
    expect(s.ownLogins.has("Test")).toBe(false);
    expect(s.envs.Test).toEqual([TOKEN_ENV]);
    expect(s.posts).toEqual([["Test", DEAD_LOGIN_MESSAGE]]);
    expect(DEAD_LOGIN_MESSAGE).toBe("My Claude sign-in stopped working. Sign in again in Settings › General.");
    expect(await s.accounts.account("Test")).toEqual({ state: "expired" });
  });

  it("ignores an auth error from a Clot that runs on the token", () => {
    const s = setup();
    s.accounts.onAuthError("Home");
    expect(s.posts).toEqual([]);
    expect(s.envs.Home).toBeUndefined();
  });

  it("posts again for a second expiry after signing in again", async () => {
    const s = setup({ own: ["Test"] });
    s.accounts.onAuthError("Test");
    await s.accounts.onSignedIn("Test");
    s.accounts.onAuthError("Test");
    expect(s.posts).toHaveLength(2);
  });

  it("uses the cache for 10 minutes, then re-reads", async () => {
    const s = setup({ own: ["Test"] });
    expect(await s.accounts.account("Test")).toEqual({ state: "signed-in", email: "owner@example.com" });
    expect(s.authStatus).toHaveBeenCalledTimes(1);
    s.advance(TEN_MIN - 1000);
    await s.accounts.account("Test");
    expect(s.authStatus).toHaveBeenCalledTimes(1);
    s.advance(2000);
    await s.accounts.account("Test");
    expect(s.authStatus).toHaveBeenCalledTimes(2);
  });

  it("a recovered status clears expired and brings the login back", async () => {
    const s = setup({ own: ["Test"] });
    s.accounts.onAuthError("Test");
    expect(await s.accounts.account("Test")).toEqual({ state: "expired" });
    s.advance(TEN_MIN + 1);
    s.setStatus({ loggedIn: true, email: "owner@example.com" });
    expect(await s.accounts.account("Test")).toEqual({ state: "signed-in", email: "owner@example.com" });
    expect(s.ownLogins.has("Test")).toBe(true);
    expect(s.envs.Test).toEqual([TOKEN_ENV, LOGIN_ENV]);
  });

  it("an expired Clot stays expired while the container is still logged out", async () => {
    const s = setup({ own: ["Test"] });
    s.accounts.onAuthError("Test");
    s.advance(TEN_MIN + 1);
    s.setStatus({ loggedIn: false });
    expect(await s.accounts.account("Test")).toEqual({ state: "expired" });
  });

  it("a signed-in Clot whose re-read says logged out falls back to the token, and says so once", async () => {
    const s = setup({ own: ["Test"] });
    await s.accounts.account("Test");
    s.advance(TEN_MIN + 1);
    s.setStatus({ loggedIn: false });
    expect(await s.accounts.account("Test")).toEqual({ state: "expired" });
    expect(s.envs.Test).toEqual([TOKEN_ENV]);
    expect(s.posts).toEqual([["Test", DEAD_LOGIN_MESSAGE]]);
  });

  it("keeps what it knew when the container cannot be asked", async () => {
    const s = setup({ own: ["Test"] });
    await s.accounts.account("Test");
    s.advance(TEN_MIN + 1);
    s.setStatus(new Error("container stopped"));
    expect(await s.accounts.account("Test")).toEqual({ state: "signed-in", email: "owner@example.com" });
    expect(s.ownLogins.has("Test")).toBe(true);
  });

  it("noteStarted with a login reads the email in the background", async () => {
    const s = setup();
    s.accounts.noteStarted("Test", true);
    await vi.waitFor(() => expect(s.authStatus).toHaveBeenCalled());
    expect(s.ownLogins.has("Test")).toBe(true);
    expect(await s.accounts.account("Test")).toEqual({ state: "signed-in", email: "owner@example.com" });
    expect(s.authStatus).toHaveBeenCalledTimes(1);
  });

  it("a Clot started with a credentials file but a logged-out status is expired and on the token, with no post", async () => {
    const s = setup({ status: { loggedIn: false } });
    s.accounts.noteStarted("Test", true);
    await vi.waitFor(() => expect(s.envs.Test).toEqual([TOKEN_ENV]));
    expect(s.ownLogins.has("Test")).toBe(false);
    expect(await s.accounts.account("Test")).toEqual({ state: "expired" });
    expect(s.posts).toEqual([]);
  });

  const FOUND_DEAD = "[Test] the container's own login stopped working: signing in with the token from .env";

  it("logs an expiry once, however it is found", async () => {
    const byTurn = setup({ own: ["Test"] });
    byTurn.accounts.onAuthError("Test");
    byTurn.accounts.onAuthError("Test");
    expect(byTurn.logs).toEqual([FOUND_DEAD]);

    const byReread = setup({ own: ["Test"], status: { loggedIn: false } });
    await byReread.accounts.account("Test");
    expect(byReread.logs).toEqual([FOUND_DEAD]);

    const atStart = setup({ status: { loggedIn: false } });
    atStart.accounts.noteStarted("Test", true);
    await vi.waitFor(() => expect(atStart.logs).toEqual([FOUND_DEAD]));
  });

  it("posts the notice for a turn on the dead login that ends after the start-up check had already dropped it", async () => {
    const s = setup({ status: { loggedIn: false } });
    s.accounts.noteStarted("Test", true);
    await vi.waitFor(() => expect(s.envs.Test).toEqual([TOKEN_ENV]));
    s.accounts.onAuthError("Test");
    s.accounts.onAuthError("Test");
    expect(s.posts).toEqual([["Test", DEAD_LOGIN_MESSAGE]]);
    expect(s.logs).toHaveLength(1);
  });

  it.each([{ loggedIn: false }, { loggedIn: true, email: "old@example.com" }])("ignores a status read that began before a new sign-in (%o)", async (old) => {
    const s = setup({ own: ["Test"] });
    let answer!: (status: { loggedIn: boolean; email?: string }) => void;
    s.authStatus.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const reading = s.accounts.account("Test");
    await s.accounts.onSignedIn("Test");
    answer(old);
    expect(await reading).toEqual({ state: "signed-in", email: "owner@example.com" });
    expect(s.envs.Test).toEqual([LOGIN_ENV]);
    expect(s.posts).toEqual([]);
  });

  it("ignores a status read that began before the login was found dead", async () => {
    const s = setup({ own: ["Test"] });
    let answer!: (status: { loggedIn: boolean }) => void;
    s.authStatus.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const reading = s.accounts.account("Test");
    s.accounts.onAuthError("Test");
    answer({ loggedIn: true });
    expect(await reading).toEqual({ state: "expired" });
    expect(s.ownLogins.has("Test")).toBe(false);
  });

  it("gives no email, and keeps the expiry, when the new login is found dead while its email is read", async () => {
    const s = setup();
    let answer!: (status: { loggedIn: boolean; email?: string }) => void;
    s.authStatus.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const signing = s.accounts.onSignedIn("Test");
    s.accounts.onAuthError("Test");
    answer({ loggedIn: true, email: "owner@example.com" });
    expect(await signing).toBeUndefined();
    expect(await s.accounts.account("Test")).toEqual({ state: "expired" });
    expect(s.accounts.cachedEmail("Test")).toBeUndefined();
  });

  it("ignores an older signed-out read that arrives after a newer one restored the login", async () => {
    const s = setup({ own: ["Test"] });
    s.accounts.onAuthError("Test");
    s.advance(TEN_MIN + 1);
    const answers: ((status: { loggedIn: boolean }) => void)[] = [];
    s.authStatus.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const older = s.accounts.account("Test");
    const newer = s.accounts.account("Test");
    answers[1]!({ loggedIn: true });
    await newer;
    answers[0]!({ loggedIn: false });
    expect(await older).toEqual({ state: "signed-in", email: "" });
    expect(s.envs.Test).toEqual([TOKEN_ENV, LOGIN_ENV]);
  });

  it("noteStarted without a login does nothing", async () => {
    const s = setup();
    s.accounts.noteStarted("Home", false);
    expect(s.authStatus).not.toHaveBeenCalled();
    expect(await s.accounts.account("Home")).toEqual({ state: "signed-out" });
  });
});

describe("accountRun (the sweep's run)", () => {
  const request = { kind: "sweep" } as never;

  it("skips when no Clot has a login of its own", async () => {
    const run = accountRun({ names: () => ["Home", "Test"], ownLogins: new Set<string>(), runnerOf: () => ({ runOneOff: async (): Promise<Result> => ({ ok: true }) }) });
    const result = await run(request);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("no claude.ai login");
  });

  it("runs in the first Clot that has a login, looked up at each call, with no restart", async () => {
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
