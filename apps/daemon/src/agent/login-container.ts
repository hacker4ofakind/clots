import { execFile, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import type { LoginCopy, LoginHome } from "./claude-account.js";
import type { LoginProcess } from "./claude-login.js";
import { containerStep, ensureNetwork, networkName } from "./container.js";

/**
 * The Claude login's own container and the scripts that run in it and in the Clots'. The container is no Clot's (Clot containers are
 * `clot-…`), runs nothing but what the daemon execs, and keeps the whole login on a volume of its own. A Clot's container only ever gets
 * the copy `WRITE_COPY_SCRIPT` writes. Tokens travel over stdin and stdout, never on a command line or into a log.
 */

const run = promisify(execFile);

export const LOGIN_CONTAINER = "clots-claude";
/** Keeps the login. Mounted by this container, or by the engine's while that serves: never by both at work. */
export const LOGIN_VOLUME = `${LOGIN_CONTAINER}-home`;
const HOME = "/home/clot";

/** Every `docker exec` here gives up after this long, but a renewal, which waits on the network. */
const EXEC_TIMEOUT_MS = 20_000;
const RENEW_TIMEOUT_MS = 90_000;

export async function ensureLoginContainer(image: string): Promise<void> {
  const [info, currentImage] = await Promise.all([
    run("docker", ["inspect", "-f", "{{.State.Running}} {{.Image}}", LOGIN_CONTAINER]).then((r) => r.stdout.trim(), () => undefined),
    run("docker", ["image", "inspect", "-f", "{{.Id}}", image]).then((r) => r.stdout.trim(), () => undefined),
  ]);
  const step = containerStep(info, currentImage);
  // The volume keeps the login across a rebuilt image.
  if (step === "recreate") await run("docker", ["rm", "-f", LOGIN_CONTAINER]);
  if (step === "create" || step === "recreate") {
    await ensureNetwork(LOGIN_CONTAINER);
    await run("docker", ["run", "-d", "--init", "--name", LOGIN_CONTAINER, "--restart", "unless-stopped", "--network", networkName(LOGIN_CONTAINER), "-v", `${LOGIN_VOLUME}:${HOME}`, image]);
  } else if (step === "start") await run("docker", ["start", LOGIN_CONTAINER]);
}

/** Runs a node script as the container's user, with `input` on its stdin, and returns what it printed. */
function node(container: string, script: string, args: string[], input = "", timeout = EXEC_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("docker", ["exec", "-i", "-u", "clot", "-e", `HOME=${HOME}`, container, "node", "-e", script, ...args], { timeout }, (error, stdout) => (error ? reject(new Error(`docker exec failed (${error.code ?? error.signal})`)) : resolve(stdout)));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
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
 * The flag keeps it off a renewal, which runs `claude auth login` without it.
 */
export async function killLoginProcesses(container: string): Promise<void> {
  await run("docker", ["exec", container, "pkill", "-f", "claude auth login --claudeai"], { timeout: EXEC_TIMEOUT_MS }).catch(() => undefined);
}

const ATTEMPT_DIR = /^\/home\/clot\/\.claude-login-[a-z0-9]+$/;

/**
 * `moveLogin(dir, home)`, shared by the sign-in and the renewal. Credentials count only if they parse and hold both OAuth tokens (false
 * otherwise). The account (`oauthAccount`, where the email is) is merged into a copy of the home's own `.claude.json`, which keeps the rest
 * of that file; then the credentials file and that copy are renamed over the live ones, so a reader never sees half a file. A copy that
 * cannot be written fails the move before anything changes. Both folders are on one volume.
 */
const MOVE_LOGIN = `
const fs = require("fs"), path = require("path");
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return undefined; } };
// Folders a sign-in or a renewal worked in: each may hold a whole login.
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

/** Argument: the home folder. Prints what the login home holds, the refresh token left out. */
export const READ_LOGIN_SCRIPT = `${MOVE_LOGIN}
const home = process.argv[1];
const dir = path.join(home, ".claude");
const o = oauthOf(dir);
let out = {};
if (fs.existsSync(path.join(dir, ".clots-expired"))) out = { expired: true };
else if (o) {
  // Only these leave this container: anything else the CLI adds may be as long-lived as the refresh token.
  const credentials = {};
  for (const key of ["accessToken", "expiresAt", "scopes", "subscriptionType", "rateLimitTier"]) if (o[key] !== undefined) credentials[key] = o[key];
  const account = (readJson(path.join(home, ".claude.json")) || {}).oauthAccount;
  out = { login: account ? { credentials, account } : { credentials } };
} else if (fs.existsSync(path.join(dir, ".credentials.json")) || workFolders(home).length > 0) out = { leftover: true };
process.stdout.write(JSON.stringify(out));
`;

/**
 * Argument: the home folder. Removes the login, what sign-ins and renewals left and whose it was; the rest of the CLI's own file stays. Each step is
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
 * Arguments: the home folder and the CLI as a JSON array. Exchanges the refresh token (`claude auth login` takes it from the environment)
 * into a folder of its own and moves the result into place, printing "renewed", "rejected" or "failed". The exchange replaces the token,
 * so a result a stop left behind is moved on the next run rather than asked for again. It is moved only while the live token is still the
 * one it came from, so it never undoes a sign-in made meanwhile. Nothing the CLI prints goes further.
 */
export const RENEW_SCRIPT = `${MOVE_LOGIN}
const { createHash } = require("crypto");
const home = process.argv[1], cli = JSON.parse(process.argv[2]);
const live = path.join(home, ".claude");
const dir = path.join(home, ".claude-login-renew");
const hashOf = (token) => createHash("sha256").update(token).digest("hex");
const done = (word) => { process.stdout.write(word); process.exit(0); };
const apply = () => {
  const now = oauthOf(live);
  let from = "";
  try { from = fs.readFileSync(path.join(dir, "from"), "utf8"); } catch {}
  if (!now || from !== hashOf(now.refreshToken) || !moveLogin(dir, home)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
};
if (apply()) done("renewed");
const o = oauthOf(live);
if (!o) done("failed");
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "from"), hashOf(o.refreshToken));
const ran = require("child_process").spawnSync(cli[0], [...cli.slice(1), "auth", "login"], {
  env: { ...process.env, CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_REFRESH_TOKEN: o.refreshToken, CLAUDE_CODE_OAUTH_SCOPES: (o.scopes || []).join(" ") },
  stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 60000,
});
// What it left counts whatever it exited with: the old token is spent once the exchange has worked.
if (apply()) done("renewed");
// Nothing here is worth keeping now.
fs.rmSync(dir, { recursive: true, force: true });
// The token was replaced while this ran: a sign-in, which stands.
const after = oauthOf(live);
if (after && after.refreshToken !== o.refreshToken) done("renewed");
done(/status code 40[01]\\b|invalid_grant/.test(String(ran.stdout) + String(ran.stderr)) ? "rejected" : "failed");
`;

/**
 * Argument: the home folder; stdin: \`{ login }\`, null to take the login out. Runs in a Clot's container. Only the Claude login in the
 * credentials file is replaced, and a file left with nothing in it is removed. A running session reads the new file by itself.
 */
export const WRITE_COPY_SCRIPT = `
const fs = require("fs"), path = require("path");
const home = process.argv[1];
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const { login } = JSON.parse(input);
  const dir = path.join(home, ".claude"), file = path.join(dir, ".credentials.json");
  const replace = (target, value) => {
    fs.rmSync(target + ".tmp", { force: true });
    fs.writeFileSync(target + ".tmp", JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(target + ".tmp", target);
  };
  let current = {};
  try { current = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch {}
  if (login) current.claudeAiOauth = login.credentials;
  else delete current.claudeAiOauth;
  if (Object.keys(current).length === 0) fs.rmSync(file, { force: true });
  else {
    fs.mkdirSync(dir, { recursive: true });
    replace(file, current);
  }
  if (!login || !login.account) return;
  const accountFile = path.join(home, ".claude.json");
  let state = {};
  try { state = JSON.parse(fs.readFileSync(accountFile, "utf8")); } catch (e) { if (e.code !== "ENOENT") return; }
  // Sessions write this file too: it is left alone unless the account changed.
  if (JSON.stringify(state.oauthAccount) === JSON.stringify(login.account)) return;
  state.oauthAccount = login.account;
  replace(accountFile, state);
});
`;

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

export async function writeLoginCopy(container: string, login: LoginCopy | null): Promise<void> {
  await node(container, WRITE_COPY_SCRIPT, [HOME], JSON.stringify({ login }));
}

/** Records that the login in a container's home does not work any more, for a restart to know. A new sign-in takes the mark away. */
export async function markExpired(container: string): Promise<void> {
  await run("docker", ["exec", "-u", "clot", container, "touch", `${HOME}/.claude/.clots-expired`], { timeout: EXEC_TIMEOUT_MS });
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

export function loginHome(image: () => string): LoginHome {
  return {
    ensure: () => ensureLoginContainer(image()),
    read: async () => JSON.parse(await node(LOGIN_CONTAINER, READ_LOGIN_SCRIPT, [HOME])) as Awaited<ReturnType<LoginHome["read"]>>,
    renew: async () => {
      const word = await node(LOGIN_CONTAINER, RENEW_SCRIPT, [HOME, JSON.stringify(["claude"])], "", RENEW_TIMEOUT_MS);
      return word === "renewed" || word === "rejected" ? word : "failed";
    },
    markExpired: () => markExpired(LOGIN_CONTAINER),
    remove: () => removeLogin(LOGIN_CONTAINER),
  };
}
