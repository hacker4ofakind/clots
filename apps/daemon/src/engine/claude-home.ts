import { execFile, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import type { LoginProcess } from "../agent/claude-login.js";

/**
 * The steps of the Claude sign-in, in the container that holds it (the engine's). It is Claude Code's own login: nothing here hands a
 * token out. Tokens travel over stdin and stdout, never on a command line or into a log.
 */

const run = promisify(execFile);

/** Keeps the login. Mounted by the engine's container and by no other. */
export const LOGIN_VOLUME = "clots-claude-home";
/** Had the login before the engine did. It would renew it beside the engine, and only one place may. */
const OLD_LOGIN_CONTAINER = "clots-claude";
const HOME = "/home/clot";

/** Every `docker exec` here gives up after this long. */
const EXEC_TIMEOUT_MS = 20_000;

/** Removes the container that had the login before the engine did; the volume stays. Throws when it may still run. */
export async function removeOldLoginContainer(): Promise<void> {
  await run("docker", ["rm", "-f", OLD_LOGIN_CONTAINER]).catch((error) => {
    if (!/no such container/i.test(`${(error as { stderr?: string }).stderr ?? ""} ${(error as Error).message}`)) throw error;
  });
}

/** Runs a node script as the container's user, with `input` on its stdin, and returns what it printed. */
function node(container: string, script: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("docker", ["exec", "-i", "-u", "clot", "-e", `HOME=${HOME}`, container, "node", "-e", script, ...args], { timeout: EXEC_TIMEOUT_MS }, (error, stdout) => (error ? reject(new Error(`docker exec failed (${error.code ?? error.signal})`)) : resolve(stdout)));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end();
  });
}

/**
 * `claude auth login --claudeai` for one attempt, signing in to the attempt's own config folder (which moves
 * both the credentials file and the account file there). The CLI needs no tty: it prints the sign-in URL, reads
 * the code as a line from stdin and does not echo it. Its stdout and stderr come out as one stream, and `onExit`
 * fires once that stream has ended. Nothing secret is on the command line.
 */
export function spawnLogin(container: string, attemptDir: string): LoginProcess {
  const child = spawn("docker", ["exec", "-i", "-u", "clot", "-e", `HOME=${HOME}`, "-e", `CLAUDE_CONFIG_DIR=${attemptDir}`, container, "claude", "auth", "login", "--claudeai"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out = new PassThrough();
  let open = 2;
  const closeOne = () => {
    if (--open === 0) out.end();
  };
  child.stdout.on("data", (d) => out.write(d)).on("end", closeOne);
  child.stderr.on("data", (d) => out.write(d)).on("end", closeOne);
  child.stdin.on("error", () => undefined);
  return {
    stdout: out,
    stdin: child.stdin,
    kill: () => void child.kill(),
    onExit: (cb) => {
      let code: number | null = null;
      let closed = false;
      let ended = false;
      let reported = false;
      const report = () => {
        if (closed && ended && !reported) {
          reported = true;
          cb(code);
        }
      };
      child.on("error", () => {
        closed = true;
        out.end();
        report();
      });
      child.on("close", (c) => {
        code = c;
        closed = true;
        report();
      });
      out.once("end", () => {
        ended = true;
        report();
      });
    },
  };
}

/**
 * Stops any sign-in in the container: killing the `docker exec` client leaves the process inside running. pkill exits 1 when there is none.
 */
export async function killLoginProcesses(container: string): Promise<void> {
  await run("docker", ["exec", container, "pkill", "-f", "claude auth login --claudeai"], { timeout: EXEC_TIMEOUT_MS }).catch(() => undefined);
}

const ATTEMPT_DIR = /^\/home\/clot\/\.claude-login-[a-z0-9]+$/;

/**
 * `moveLogin(dir, home)`, Credentials count only if they parse and hold both OAuth tokens (false
 * otherwise). The account (`oauthAccount`, where the email is) is merged into a copy of the home's own `.claude.json`, which keeps the rest
 * of that file; then the credentials file and that copy are renamed over the live ones, so a reader never sees half a file. A copy that
 * cannot be written fails the move before anything changes. Both folders are on one volume.
 */
const MOVE_LOGIN = `
const fs = require("fs"), path = require("path");
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return undefined; } };
// Folders a sign-in worked in: each may hold a whole login.
const workFolders = (home) => { try { return fs.readdirSync(home).filter((name) => /^\\.claude-login-[a-z0-9]+$/.test(name)).map((name) => path.join(home, name)); } catch (e) { return e.code === "ENOENT" ? [] : [home]; } };
const oauthOf = (dir) => {
  const o = (readJson(path.join(dir, ".credentials.json")) || {}).claudeAiOauth;
  return o && typeof o.accessToken === "string" && o.accessToken !== "" && typeof o.refreshToken === "string" && o.refreshToken !== "" ? o : undefined;
};
function moveLogin(dir, home) {
  if (!oauthOf(dir)) return false;
  const credFile = path.join(dir, ".credentials.json");
  const file = path.join(home, ".claude.json");
  let current = {}, readable = true;
  const account = (readJson(path.join(dir, ".claude.json")) || {}).oauthAccount;
  try { current = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code !== "ENOENT") readable = false; }
  const merge = readable && !!account && typeof account === "object";
  if (merge) {
    current.oauthAccount = account;
    fs.writeFileSync(file + ".tmp", JSON.stringify(current, null, 2), { mode: 0o600 });
  }
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.chmodSync(credFile, 0o600);
  fs.renameSync(credFile, path.join(home, ".claude", ".credentials.json"));
  // The login is in place from here: nothing after it may fail the move.
  try { fs.rmSync(path.join(home, ".claude", ".clots-expired"), { force: true }); } catch {}
  if (merge) try { fs.renameSync(file + ".tmp", file); } catch {}
  return true;
}
`;

/** Arguments: the attempt's folder and the home folder. Exit 3: the attempt left no valid credentials. */
export const MOVE_CREDENTIALS_SCRIPT = `${MOVE_LOGIN}
if (!moveLogin(process.argv[1], process.argv[2])) process.exit(3);
`;

/**
 * Argument: the home folder. Removes the login, what sign-ins left and whose it was; the rest of the CLI's own file stays. Each step is
 * tried whatever became of the one before. Prints "clean" only when no token is left.
 */
export const REMOVE_LOGIN_SCRIPT = `${MOVE_LOGIN}
const home = process.argv[1];
const attempt = (step) => { try { step(); } catch {} };
const credentials = path.join(home, ".claude", ".credentials.json");
attempt(() => fs.rmSync(credentials, { force: true }));
for (const folder of workFolders(home)) if (folder !== home) attempt(() => fs.rmSync(folder, { recursive: true, force: true }));
attempt(() => fs.rmSync(path.join(home, ".claude", ".clots-expired"), { force: true }));
attempt(() => {
  const file = path.join(home, ".claude.json");
  const current = readJson(file);
  if (!current || !current.oauthAccount) return;
  delete current.oauthAccount;
  fs.writeFileSync(file + ".tmp", JSON.stringify(current, null, 2), { mode: 0o600 });
  fs.renameSync(file + ".tmp", file);
});
process.stdout.write(fs.existsSync(credentials) || workFolders(home).length > 0 ? "left" : "clean");
`;

/** Argument: the home folder. Prints "left" when files that may hold a login are there. It reads none of them. */
export const LEFTOVER_SCRIPT = `${MOVE_LOGIN}
const home = process.argv[1];
process.stdout.write(fs.existsSync(path.join(home, ".claude", ".credentials.json")) || workFolders(home).length > 0 ? "left" : "clean");
`;

/**
 * Argument: the home folder. Runs in a Clot's container, which had a copy of the login before the engine did. Only the Claude login in the
 * credentials file goes, and a file left with nothing in it is removed.
 */
export const TAKE_OUT_COPY_SCRIPT = `
const fs = require("fs"), path = require("path");
const home = process.argv[1];
for (const name of fs.readdirSync(home)) if (/^\\.claude-login-[a-z0-9]+$/.test(name)) fs.rmSync(path.join(home, name), { recursive: true, force: true });
const file = path.join(home, ".claude", ".credentials.json");
// A copy on its way in, left by a stop.
fs.rmSync(file + ".tmp", { force: true });
if (!fs.existsSync(file)) process.exit(0);
let current;
try { current = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
if (current && typeof current === "object") delete current.claudeAiOauth;
if (!current || typeof current !== "object" || Object.keys(current).length === 0) fs.rmSync(file, { force: true });
else {
  fs.writeFileSync(file + ".tmp", JSON.stringify(current), { mode: 0o600 });
  fs.renameSync(file + ".tmp", file);
}
`;

/**
 * Takes what a Clot's container may still hold of the login out of it, and first ends a session that Claude Code still runs there: one can
 * outlive the daemon that started it. Throws when that could not be done.
 */
export async function takeOutCopy(container: string): Promise<void> {
  // pkill exits 1 when there was nothing to stop.
  await run("docker", ["exec", "-u", "root", container, "pkill", "-KILL", "-x", "claude"], { timeout: EXEC_TIMEOUT_MS }).catch((error: { code?: unknown }) => (error.code === 1 ? undefined : Promise.reject(error)));
  await node(container, TAKE_OUT_COPY_SCRIPT, [HOME]);
}

/** Moves a finished attempt's login into place. False when the attempt left no valid credentials (or the move failed). */
export async function moveAttemptCredentials(container: string, attemptDir: string): Promise<boolean> {
  if (!ATTEMPT_DIR.test(attemptDir)) throw new Error("not a login attempt folder");
  try {
    await node(container, MOVE_CREDENTIALS_SCRIPT, [attemptDir, HOME]);
    return true;
  } catch {
    return false;
  }
}

export async function removeAttemptFolder(container: string, attemptDir: string): Promise<void> {
  if (!ATTEMPT_DIR.test(attemptDir)) throw new Error("not a login attempt folder");
  await run("docker", ["exec", container, "rm", "-rf", attemptDir], { timeout: EXEC_TIMEOUT_MS });
}

/** Records that the login in a container's home does not work any more, for a restart to know. A new sign-in takes the mark away. */
export async function markExpired(container: string): Promise<void> {
  await run("docker", ["exec", "-u", "clot", container, "touch", `${HOME}/.claude/.clots-expired`], { timeout: EXEC_TIMEOUT_MS });
}

/** Takes that mark away: the login that is there now is another. */
export async function unmarkExpired(container: string): Promise<void> {
  await run("docker", ["exec", "-u", "clot", container, "rm", "-f", `${HOME}/.claude/.clots-expired`], { timeout: EXEC_TIMEOUT_MS });
}

/** Ends the login in a container's home with Anthropic and removes it there. */
export async function removeLogin(container: string): Promise<{ ended: boolean; clean: boolean }> {
  // The CLI ends the login with Anthropic. Without a network it cannot, and the login is removed here all the same.
  const ended = await run("docker", ["exec", "-u", "clot", "-e", `HOME=${HOME}`, container, "claude", "auth", "logout"], { timeout: EXEC_TIMEOUT_MS }).then(() => true, () => false);
  const said = await node(container, REMOVE_LOGIN_SCRIPT, [HOME]).catch(() => "unknown");
  return { ended, clean: said === "clean" };
}

/**
 * Whose login a container's home holds, in the CLI's own words: no token is read for it. `expired`: it was found dead. `leftover`:
 * nobody is signed in, but files that may hold a token are there.
 */
export async function loginStatus(container: string): Promise<{ state: "signed-in" | "signed-out" | "expired"; email?: string; leftover?: boolean }> {
  const marked = await run("docker", ["exec", "-u", "clot", container, "sh", "-c", 'if [ -e "$1/.claude/.clots-expired" ]; then echo expired; fi', "sh", HOME], { timeout: EXEC_TIMEOUT_MS });
  if (marked.stdout.trim() === "expired") return { state: "expired" };
  // It exits with 1 when nobody is signed in, and says so all the same.
  const { stdout } = await run("docker", ["exec", "-u", "clot", "-e", `HOME=${HOME}`, container, "claude", "auth", "status", "--json"], { timeout: EXEC_TIMEOUT_MS }).catch((error) => (typeof error?.stdout === "string" && error.stdout.includes("loggedIn") ? (error as { stdout: string }) : Promise.reject(error)));
  const said = JSON.parse(stdout) as { loggedIn?: boolean; email?: string | null };
  if (said.loggedIn) return { state: "signed-in", ...(said.email ? { email: said.email } : {}) };
  return { state: "signed-out", leftover: (await node(container, LEFTOVER_SCRIPT, [HOME])) === "left" };
}
