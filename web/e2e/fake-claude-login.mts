/**
 * The Claude sign-in for the end-to-end tests: the real ClaudeLogin, ClaudeAccounts and routes, with a fake process in place of the
 * container's `claude auth login` that replays the captured CLI output (tests/fixtures/claude-login). A code that starts with `good`
 * signs the Clot in as owner@example.com (after a moment, so the "Checking the code…" state can be seen), and one that starts with
 * `good-slow` then takes a while to move into place, when the attempt can no longer be cancelled; any other code gets the
 * CLI's rejection. Each attempt prints its own URL, so a test can tell a restart from the same attempt.
 */
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { ClaudeAccounts } from "../../src/agent/claude-account.js";
import { ClaudeLogin, type LoginProcess } from "../../src/agent/claude-login.js";
import { registerClaudeLoginRoutes } from "../../src/ui-api/routes/claude-login.js";
import type { UiApi } from "../../src/ui-api/server.js";

const fixture = (name: string) => readFileSync(new URL(`../../tests/fixtures/claude-login/${name}`, import.meta.url), "utf8");
const URL_PROMPT = fixture("url-prompt.txt");
const SUCCESS = fixture("success.txt");
const REJECTED = fixture("code-rejected.txt");

/** How long a good code takes to be checked, and a wrong one. */
const GOOD_MS = 1200;
const BAD_MS = 400;
const SLOW_MOVE_MS = 3000;
/** The attempts whose credentials are slow to move. */
const slowMoves = new Set<string>();

function fakeSpawn(_container: string, dir: string): LoginProcess {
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

export function registerFakeClaudeLogin(api: UiApi, d: { names: () => string[]; ready: (clot: string) => boolean }) {
  const ownLogins = new Set<string>();
  const make = () => {
    const accounts = new ClaudeAccounts({
      ownLogins,
      runnerOf: () => undefined,
      envFor: () => ({}),
      authStatus: async (clot) => ({ loggedIn: ownLogins.has(clot), email: "owner@example.com" }),
      post: () => undefined,
    });
    const login = new ClaudeLogin({
      spawn: fakeSpawn,
      exec: { killLoginProcesses: async () => undefined, moveAttemptCredentials: async (_c, dir) => {
        if (slowMoves.has(dir)) await new Promise((resolve) => setTimeout(resolve, SLOW_MOVE_MS));
        return true;
      }, removeAttemptFolder: async () => undefined },
      onSignedIn: (clot) => accounts.onSignedIn(clot),
    });
    return { accounts, login };
  };
  let current = make();
  registerClaudeLoginRoutes(api, {
    names: d.names,
    ready: d.ready,
    containerOf: (clot) => `clot-${clot.toLowerCase()}`,
    login: {
      attempt: (c) => current.login.attempt(c),
      start: (c, container) => current.login.start(c, container),
      submitCode: (c, id, code) => current.login.submitCode(c, id, code),
      cancel: (c, id) => current.login.cancel(c, id),
    },
    accounts: { account: (c) => current.accounts.account(c) },
  });
  return {
    ownLogins,
    cachedEmail: (clot: string) => current.accounts.cachedEmail(clot),
    /** The account as the setup chat asks for it, from whichever fake is current. */
    account: (clot: string) => current.accounts.account(clot),
    /** Signs a Clot in without the card, as if it had been done earlier. */
    signedIn: (clot: string) => current.accounts.onSignedIn(clot),
    /** Everyone signed out and no attempt under way. */
    reset: () => {
      for (const clot of d.names()) {
        const a = current.login.attempt(clot);
        if (a) current.login.cancel(clot, a.id);
      }
      ownLogins.clear();
      current = make();
    },
  };
}
