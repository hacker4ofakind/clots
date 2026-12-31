/**
 * The Claude sign-in for the end-to-end tests: the real ClaudeLogin, ClaudeAccount and routes, with a fake process in place of the
 * login container's `claude auth login` that replays the captured CLI output (tests/fixtures/claude-login). A code that starts with `good`
 * signs in as owner@example.com (after a moment, so the "Checking the code…" state can be seen), and one that starts with
 * `good-slow` then takes a while to move into place, when the attempt can no longer be cancelled; any other code gets the
 * CLI's rejection. Each attempt prints its own URL, so a test can tell a restart from the same attempt.
 */
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { ClaudeAccount, type LoginCopy } from "@clots/daemon/agent/claude-account.js";
import { ClaudeLogin, type LoginProcess } from "@clots/daemon/agent/claude-login.js";
import { registerClaudeLoginRoutes } from "@clots/daemon/ui-api/routes/claude-login.js";
import type { UiApi } from "@clots/daemon/ui-api/server.js";

const fixture = (name: string) => readFileSync(new URL(`../../daemon/tests/fixtures/claude-login/${name}`, import.meta.url), "utf8");
const URL_PROMPT = fixture("url-prompt.txt");
const SUCCESS = fixture("success.txt");
const REJECTED = fixture("code-rejected.txt");

/** How long a good code takes to be checked, and a wrong one. */
const GOOD_MS = 1200;
const BAD_MS = 400;
const SLOW_MOVE_MS = 3000;
/** The attempts whose credentials are slow to move. */
const slowMoves = new Set<string>();

function fakeSpawn(dir: string): LoginProcess {
  const out = new PassThrough();
  const stdin = new PassThrough();
  const events = new EventEmitter();
  let ended = false;
  const end = (code: number | null) => {
    if (ended) return;
    ended = true;
    out.once("end", () => events.emit("exit", code));
    out.end();
  };
  const id = dir.split("claude-login-")[1] ?? "x";
  setTimeout(() => !ended && out.write(URL_PROMPT.replace(/\?z-[\w-]+/, `?z-${id}`)), 150);
  let line = "";
  stdin.on("data", (chunk: Buffer) => {
    line += chunk.toString();
    if (!line.includes("\n")) return;
    const code = line.trim();
    line = "";
    if (code.startsWith("good")) {
      if (code.startsWith("good-slow")) slowMoves.add(dir);
      setTimeout(() => {
        out.write(SUCCESS);
        end(0);
      }, GOOD_MS);
    } else {
      setTimeout(() => {
        out.write(REJECTED);
        end(1);
      }, BAD_MS);
    }
  });
  return { stdout: out, stdin, kill: () => end(null), onExit: (cb) => void events.on("exit", cb) };
}

export function registerFakeClaudeLogin(api: UiApi) {
  const make = () => {
    let held: LoginCopy | undefined;
    const signIn = () => void (held = { credentials: { accessToken: "fake", expiresAt: Date.now() + 8 * 60 * 60_000 }, account: { emailAddress: "owner@example.com" } });
    const account = new ClaudeAccount({
      ownLogins: new Set<string>(),
      home: { ensure: async () => undefined, read: async () => (held ? { login: held } : {}), renew: async () => "failed", markExpired: async () => undefined, remove: async () => {
        held = undefined;
        return { ended: true, clean: true };
      } },
      writeCopy: async () => undefined,
      runnerOf: () => undefined,
      envFor: () => ({}),
      post: () => undefined,
    });
    const login = new ClaudeLogin({
      spawn: fakeSpawn,
      exec: { killLoginProcesses: async () => undefined, moveAttemptCredentials: async (dir) => {
        if (slowMoves.has(dir)) await new Promise((resolve) => setTimeout(resolve, SLOW_MOVE_MS));
        signIn();
        return true;
      }, removeAttemptFolder: async () => undefined },
      onSignedIn: () => account.onSignedIn(),
    });
    // Read at once, so the first page asks a sign-in that is known to be signed out.
    void account.prepare();
    return { account, login, signIn };
  };
  let current = make();
  registerClaudeLoginRoutes(api, {
    login: {
      attempt: () => current.login.attempt(),
      start: () => current.login.start(),
      submitCode: (id, code) => current.login.submitCode(id, code),
      cancel: (id) => current.login.cancel(id),
      whileClosed: (job) => current.login.whileClosed(job),
    },
    account: { state: () => current.account.state(), prepare: () => current.account.prepare(), signOut: () => current.account.signOut() },
  });
  return {
    /** The account as the setup chat and the checklist ask for it, from whichever fake is current. */
    state: () => current.account.state(),
    /** Signs in without the card, as if it had been done earlier. */
    signedIn: async () => {
      current.signIn();
      await current.account.onSignedIn();
    },
    /** Signed out and no attempt under way. */
    reset: () => {
      const a = current.login.attempt();
      if (a) current.login.cancel(a.id);
      current = make();
    },
  };
}
