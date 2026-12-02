import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MOVE_CREDENTIALS_SCRIPT, moveAttemptCredentials, parseAuthStatus, removeAttemptFolder } from "../src/agent/container.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/claude-login/${name}`, import.meta.url), "utf8");

describe("parseAuthStatus", () => {
  it("reads a signed-in status with its email", () => {
    expect(parseAuthStatus(fixture("auth-status-signed-in.json"))).toEqual({ loggedIn: true, email: "owner@example.com" });
  });
  it("reads a signed-out status", () => {
    expect(parseAuthStatus(fixture("auth-status-signed-out.json"))).toEqual({ loggedIn: false });
  });
  it("treats a null email as none, and anything but true as signed out", () => {
    expect(parseAuthStatus('{"loggedIn":true,"email":null}')).toEqual({ loggedIn: true });
    expect(parseAuthStatus('{"loggedIn":"yes"}')).toEqual({ loggedIn: false });
  });
});

describe("attempt folder arguments", () => {
  it("refuses a path that is not a login attempt folder", async () => {
    await expect(removeAttemptFolder("clot-x", "/home/clot/.claude")).rejects.toThrow();
    await expect(removeAttemptFolder("clot-x", "/home/clot/.claude-login-a/../../..")).rejects.toThrow();
    await expect(moveAttemptCredentials("clot-x", "/etc")).rejects.toThrow();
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
