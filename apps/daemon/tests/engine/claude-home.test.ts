import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LEFTOVER_SCRIPT, MOVE_CREDENTIALS_SCRIPT, moveAttemptCredentials, REMOVE_LOGIN_SCRIPT, removeAttemptFolder, TAKE_OUT_COPY_SCRIPT } from "../../src/engine/claude-home.js";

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
      const left = () => execFileSync(process.execPath, ["-e", LEFTOVER_SCRIPT, home], { stdio: "pipe" }).toString();
      expect(left()).toBe("left");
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
      expect(left()).toBe("clean");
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

describe("the login home's other scripts", () => {
  let base: string;
  let home: string;
  const creds = () => join(home, ".claude", ".credentials.json");
  const node = (script: string) => execFileSync(process.execPath, ["-e", script, home], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "clots-login-"));
    home = join(base, "home");
    mkdirSync(join(home, ".claude"), { recursive: true });
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("a sign-in clears the expiry mark", () => {
    writeFileSync(join(home, ".claude", ".clots-expired"), "");
    const dir = join(home, ".claude-login-abc");
    mkdirSync(dir);
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r" } }));
    execFileSync(process.execPath, ["-e", MOVE_CREDENTIALS_SCRIPT, dir, home], { stdio: "pipe" });
    expect(existsSync(join(home, ".claude", ".clots-expired"))).toBe(false);
  });

  it("tells a login or a sign-in's folder that is left, and prints no word of what they hold", () => {
    expect(node(LEFTOVER_SCRIPT)).toBe("clean");
    writeFileSync(creds(), "SECRET");
    expect(node(LEFTOVER_SCRIPT)).toBe("left");
    rmSync(creds());
    mkdirSync(join(home, ".claude-login-abc"));
    expect(node(LEFTOVER_SCRIPT)).toBe("left");
  });

  it("takes a Clot's copy out, keeping what else the credentials file holds", () => {
    writeFileSync(creds(), JSON.stringify({ claudeAiOauth: { accessToken: "access-1" }, mcpOAuth: { x: 1 } }));
    node(TAKE_OUT_COPY_SCRIPT);
    expect(json(creds())).toEqual({ mcpOAuth: { x: 1 } });
    expect(existsSync(`${creds()}.tmp`)).toBe(false);
    if (process.platform !== "win32") expect(statSync(creds()).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["left empty", JSON.stringify({ claudeAiOauth: { accessToken: "access-1" } })],
    ["not JSON", "{half"],
    ["not an object", "7"],
  ])("removes a credentials file that is %s, and does not mind when there is none", (_name, content) => {
    writeFileSync(creds(), content);
    node(TAKE_OUT_COPY_SCRIPT);
    expect(existsSync(creds())).toBe(false);
    node(TAKE_OUT_COPY_SCRIPT);
    expect(existsSync(creds())).toBe(false);
  });

  it("removes the folders sign-ins worked in, and no other", () => {
    for (const name of [".claude-login-renew", ".claude-login-abc123", ".claude-login-", "project"]) {
      mkdirSync(join(home, name));
      writeFileSync(join(home, name, ".credentials.json"), "x");
    }
    writeFileSync(join(home, ".claude", "settings.json"), "{}");
    node(TAKE_OUT_COPY_SCRIPT);
    expect([".claude-login-renew", ".claude-login-abc123", ".claude-login-", "project", ".claude/settings.json"].map((file) => existsSync(join(home, file)))).toEqual([false, false, true, true, true]);
  });

  it("removes a copy that was on its way in, whether or not the file is there", () => {
    writeFileSync(`${creds()}.tmp`, "access-1");
    node(TAKE_OUT_COPY_SCRIPT);
    expect(existsSync(`${creds()}.tmp`)).toBe(false);
  });

  it("succeeds in a home with no .claude folder", () => {
    rmSync(join(home, ".claude"), { recursive: true });
    expect(() => node(TAKE_OUT_COPY_SCRIPT)).not.toThrow();
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });
});
