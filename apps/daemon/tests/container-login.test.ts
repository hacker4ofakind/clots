import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MOVE_CREDENTIALS_SCRIPT, moveAttemptCredentials, READ_LOGIN_SCRIPT, REMOVE_LOGIN_SCRIPT, removeAttemptFolder, RENEW_SCRIPT, WRITE_COPY_SCRIPT } from "../src/agent/login-container.js";

describe("attempt folder arguments", () => {
  it("refuses a path that is not a login attempt folder", async () => {
    await expect(removeAttemptFolder("clot-x", "/home/clot/.claude")).rejects.toThrow();
    await expect(removeAttemptFolder("clot-x", "/home/clot/.claude-login-a/../../..")).rejects.toThrow();
    await expect(moveAttemptCredentials("clot-x", "/etc")).rejects.toThrow();
  });
});

describe("REMOVE_LOGIN_SCRIPT", () => {
  it("removes the login, a renewal's leftover and whose it was, and nothing else; also when there is none", () => {
    const home = mkdtempSync(join(tmpdir(), "clots-login-"));
    const run = () => execFileSync(process.execPath, ["-e", REMOVE_LOGIN_SCRIPT, home], { stdio: "pipe" }).toString();
    try {
      expect(run()).toBe("clean");
      mkdirSync(join(home, ".claude"));
      mkdirSync(join(home, ".claude-login-renew"));
      mkdirSync(join(home, ".claude-login-abc123"));
      writeFileSync(join(home, ".claude-login-abc123", ".credentials.json"), "x");
      const read = () => JSON.parse(execFileSync(process.execPath, ["-e", READ_LOGIN_SCRIPT, home], { stdio: "pipe" }).toString());
      expect(read()).toEqual({ leftover: true });
      writeFileSync(join(home, ".claude-login-renew", ".credentials.json"), "x");
      writeFileSync(join(home, ".claude", ".credentials.json"), "x");
      writeFileSync(join(home, ".claude", ".clots-expired"), "");
      writeFileSync(join(home, ".claude", "settings.json"), "{}");
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ machineID: "m", oauthAccount: { emailAddress: "a@b.c" } }));
      // What cannot be written does not keep a token here.
      mkdirSync(join(home, ".claude.json.tmp"));
      expect(run()).toBe("clean");
      rmSync(join(home, ".claude.json.tmp"), { recursive: true });
      expect(run()).toBe("clean");
      expect([".claude/.credentials.json", ".claude/.clots-expired", ".claude-login-renew", ".claude-login-abc123", ".claude/settings.json"].map((file) => existsSync(join(home, file)))).toEqual([false, false, false, false, true]);
      expect(read()).toEqual({});
      expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"))).toEqual({ machineID: "m" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("MOVE_CREDENTIALS_SCRIPT", () => {
  let home: string;
  let dir: string;
  const run = () => {
    try {
      execFileSync(process.execPath, ["-e", MOVE_CREDENTIALS_SCRIPT, dir, home], { stdio: "pipe" });
      return 0;
    } catch (e) {
      return (e as { status: number }).status;
    }
  };
  const good = JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: 1 } });
  const account = JSON.stringify({ oauthAccount: { emailAddress: "owner@example.com" } });

  beforeEach(() => {
    const base = mkdtempSync(join(tmpdir(), "clots-login-"));
    home = join(base, "home");
    dir = join(home, ".claude-login-abc");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
  });
  afterEach(() => rmSync(join(home, ".."), { recursive: true, force: true }));

  it("moves valid credentials over the live ones and merges the account, keeping the rest of .claude.json", () => {
    writeFileSync(join(dir, ".credentials.json"), good);
    writeFileSync(join(dir, ".claude.json"), account);
    writeFileSync(join(home, ".claude", ".credentials.json"), "old");
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ machineID: "m", oauthAccount: { emailAddress: "old@example.com" } }));
    expect(run()).toBe(0);
    expect(readFileSync(join(home, ".claude", ".credentials.json"), "utf8")).toBe(good);
    expect(existsSync(join(dir, ".credentials.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"))).toEqual({ machineID: "m", oauthAccount: { emailAddress: "owner@example.com" } });
    if (process.platform !== "win32") expect(statSync(join(home, ".claude", ".credentials.json")).mode & 0o777).toBe(0o600);
  });

  it("leaves the account alone when the credentials cannot be moved into place", () => {
    writeFileSync(join(dir, ".credentials.json"), good);
    writeFileSync(join(dir, ".claude.json"), account);
    // A folder with something in it cannot be renamed over.
    mkdirSync(join(home, ".claude", ".credentials.json", "x"), { recursive: true });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "old@example.com" } }));
    expect(run()).not.toBe(0);
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).oauthAccount.emailAddress).toBe("old@example.com");
  });

  it("keeps the old login and account when the new account cannot be written", () => {
    writeFileSync(join(dir, ".credentials.json"), good);
    writeFileSync(join(dir, ".claude.json"), account);
    writeFileSync(join(home, ".claude", ".credentials.json"), "old");
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "old@example.com" } }));
    // A folder where the new file is staged makes the write fail.
    mkdirSync(join(home, ".claude.json.tmp"));
    expect(run()).not.toBe(0);
    expect(readFileSync(join(home, ".claude", ".credentials.json"), "utf8")).toBe("old");
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).oauthAccount.emailAddress).toBe("old@example.com");
  });

  it("creates the home's .claude.json and .claude folder when they do not exist", () => {
    rmSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".credentials.json"), good);
    writeFileSync(join(dir, ".claude.json"), account);
    expect(run()).toBe(0);
    expect(existsSync(join(home, ".claude", ".credentials.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).oauthAccount.emailAddress).toBe("owner@example.com");
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["not JSON", "{oops"],
    ["no OAuth block", "{}"],
    ["no refresh token", JSON.stringify({ claudeAiOauth: { accessToken: "a" } })],
    ["empty access token", JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "r" } })],
  ])("refuses credentials that are %s and leaves the live login alone", (_name, content) => {
    if (content !== undefined) writeFileSync(join(dir, ".credentials.json"), content);
    writeFileSync(join(dir, ".claude.json"), account);
    writeFileSync(join(home, ".claude", ".credentials.json"), "old");
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "old@example.com" } }));
    expect(run()).toBe(3);
    expect(readFileSync(join(home, ".claude", ".credentials.json"), "utf8")).toBe("old");
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).oauthAccount.emailAddress).toBe("old@example.com");
  });

  it("leaves a .claude.json it cannot parse untouched, but still moves the credentials", () => {
    writeFileSync(join(dir, ".credentials.json"), good);
    writeFileSync(join(dir, ".claude.json"), account);
    writeFileSync(join(home, ".claude.json"), "{half");
    expect(run()).toBe(0);
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe("{half");
    expect(readFileSync(join(home, ".claude", ".credentials.json"), "utf8")).toBe(good);
  });
});

const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));

describe("the login home's scripts", () => {
  let base: string;
  let home: string;
  const creds = () => join(home, ".claude", ".credentials.json");
  const signIn = (refreshToken = "refresh-1") => {
    writeFileSync(creds(), JSON.stringify({ claudeAiOauth: { accessToken: "access-1", refreshToken, expiresAt: 5, refreshTokenExpiresAt: 9, scopes: ["user:inference", "user:profile"], subscriptionType: "max", somethingNew: "secret" } }));
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "owner@example.com" }, machineID: "m" }));
  };
  const node = (script: string, args: string[], input?: string) => execFileSync(process.execPath, ["-e", script, ...args], { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  const read = () => JSON.parse(node(READ_LOGIN_SCRIPT, [home]));

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "clots-login-"));
    home = join(base, "home");
    mkdirSync(join(home, ".claude"), { recursive: true });
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("hands out the access token and the account, never the refresh token or anything it does not know", () => {
    signIn();
    const out = node(READ_LOGIN_SCRIPT, [home]);
    expect(JSON.parse(out)).toEqual({ login: { credentials: { accessToken: "access-1", expiresAt: 5, scopes: ["user:inference", "user:profile"], subscriptionType: "max" }, account: { emailAddress: "owner@example.com" } } });
    expect(out).not.toContain("refresh-1");
    expect(out).not.toContain("secret");
  });

  it("reads nothing when nobody is signed in, and an expiry once marked", () => {
    expect(read()).toEqual({});
    signIn();
    writeFileSync(join(home, ".claude", ".clots-expired"), "");
    expect(read()).toEqual({ expired: true });
  });

  it("a sign-in clears the expiry mark", () => {
    writeFileSync(join(home, ".claude", ".clots-expired"), "");
    const dir = join(home, ".claude-login-abc");
    mkdirSync(dir);
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r" } }));
    node(MOVE_CREDENTIALS_SCRIPT, [dir, home]);
    expect(existsSync(join(home, ".claude", ".clots-expired"))).toBe(false);
  });

  it("writes a Clot's copy over any login it had, keeping what else its files hold", () => {
    writeFileSync(creds(), JSON.stringify({ claudeAiOauth: { accessToken: "own", refreshToken: "own-refresh" }, mcpOAuth: { x: 1 } }));
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { p: 1 } }));
    node(WRITE_COPY_SCRIPT, [home], JSON.stringify({ login: { credentials: { accessToken: "access-2", expiresAt: 7 }, account: { emailAddress: "owner@example.com" } } }));
    expect(json(creds())).toEqual({ claudeAiOauth: { accessToken: "access-2", expiresAt: 7 }, mcpOAuth: { x: 1 } });
    expect(json(join(home, ".claude.json"))).toEqual({ projects: { p: 1 }, oauthAccount: { emailAddress: "owner@example.com" } });
    if (process.platform !== "win32") expect(statSync(creds()).mode & 0o777).toBe(0o600);
  });

  it("takes the login out of a Clot, removing a credentials file left empty", () => {
    signIn();
    node(WRITE_COPY_SCRIPT, [home], JSON.stringify({ login: null }));
    expect(existsSync(creds())).toBe(false);
    node(WRITE_COPY_SCRIPT, [home], JSON.stringify({ login: null }));
    expect(existsSync(creds())).toBe(false);
  });

  /** A stand-in for `claude auth login`: it writes what a successful exchange would, or prints what a refusal would. */
  const cli = (body: string) => {
    const file = join(base, "cli.cjs");
    writeFileSync(file, `const fs = require("fs"), path = require("path"); const dir = process.env.CLAUDE_CONFIG_DIR;
if (process.argv.slice(2).join(" ") !== "auth login") process.exit(9);
fs.writeFileSync(path.join(__dirname, "seen.json"), JSON.stringify({ token: process.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN, scopes: process.env.CLAUDE_CODE_OAUTH_SCOPES }));
${body}`);
    return JSON.stringify([process.execPath, file]);
  };
  const exchanged = `fs.writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "access-2", refreshToken: "refresh-2" } }));`;
  const renew = (body: string) => node(RENEW_SCRIPT, [home, cli(body)]);

  it("renews with the refresh token and its scopes, and moves the new login into place", () => {
    signIn();
    expect(renew(exchanged)).toBe("renewed");
    expect(json(join(base, "seen.json"))).toEqual({ token: "refresh-1", scopes: "user:inference user:profile" });
    expect(json(creds()).claudeAiOauth).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
    expect(existsSync(join(home, ".claude-login-renew"))).toBe(false);
  });

  it("keeps what an exchange left, whatever the CLI exited with", () => {
    signIn();
    expect(renew(`${exchanged} process.exit(1);`)).toBe("renewed");
    expect(json(creds()).claudeAiOauth.refreshToken).toBe("refresh-2");
  });

  it.each([
    ["Couldn't log in: Request failed with status code 400", "rejected"],
    ["Couldn't log in: Request failed with status code 401", "rejected"],
    ["Couldn't log in: Request failed with status code 429", "failed"],
    ["Couldn't log in: getaddrinfo EAI_AGAIN platform.claude.com", "failed"],
  ])("reads %j as %s and leaves the login alone", (line, word) => {
    signIn();
    expect(renew(`console.error(${JSON.stringify(line)}); process.exit(1);`)).toBe(word);
    expect(json(creds()).claudeAiOauth.refreshToken).toBe("refresh-1");
    expect(existsSync(join(home, ".claude-login-renew"))).toBe(false);
  });

  it("applies a result that a stop left behind, without asking again", () => {
    signIn();
    const dir = join(home, ".claude-login-renew");
    mkdirSync(dir);
    writeFileSync(join(dir, "from"), createHash("sha256").update("refresh-1").digest("hex"));
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "access-2", refreshToken: "refresh-2" } }));
    expect(renew("process.exit(1);")).toBe("renewed");
    expect(existsSync(join(base, "seen.json"))).toBe(false);
    expect(json(creds()).claudeAiOauth.refreshToken).toBe("refresh-2");
  });

  it("never moves a left-behind result over a sign-in made since", () => {
    signIn("refresh-9");
    const dir = join(home, ".claude-login-renew");
    mkdirSync(dir);
    writeFileSync(join(dir, "from"), createHash("sha256").update("refresh-1").digest("hex"));
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "access-2", refreshToken: "refresh-2" } }));
    expect(renew("process.exit(1);")).toBe("failed");
    expect(json(creds()).claudeAiOauth.refreshToken).toBe("refresh-9");
  });
});
