import { execFile, execFileSync, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { slugOf } from "../clot-name.js";
import type { LoginProcess } from "./claude-login.js";

const run = promisify(execFile);

export function containerName(clot: string): string {
  return `clot-${slugOf(clot)}`;
}

/** The address GitHub attributes to an account whatever its email privacy settings. */
export function noreplyEmail(id: number, login: string): string {
  return `${id}+${login}@users.noreply.github.com`;
}

/**
 * Commits carry the address of the account that owns the Clot's token: hosts
 * such as Vercel refuse to build a commit whose email matches no GitHub
 * account. Without it the address is on a reserved domain that matches nobody.
 */
export function gitIdentity(clot: string, email?: string): { name: string; email: string } {
  return { name: `${slugOf(clot)}-clot`, email: email ?? `${slugOf(clot)}-clot@clots.invalid` };
}

/** The SDK hands us a host command line. Inside the container the binary is always `claude`. */
export function toContainerCommand(command: string, args: string[]): string[] {
  const base = command.split(/[\\/]/).pop() ?? "";
  const isRuntime = /^(node|bun|deno)(\.exe)?$/.test(base);
  const rest = isRuntime && /\.(c|m)?js$/.test(args[0] ?? "") ? args.slice(1) : args;
  return ["claude", ...rest];
}

export function pickSdkEnv(env: Record<string, string | undefined>): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    // The daemon's own token is in its environment too; a session's credentials come only from sessionEnv.
    if (key === "CLAUDE_CODE_OAUTH_TOKEN") continue;
    if (value !== undefined && /^(CLAUDE_CODE_|CLAUDE_AGENT_)/.test(key)) picked[key] = value;
  }
  return picked;
}

/**
 * The secrets a session in the container receives. A container that has been
 * logged in with `claude /login` uses that login, which also brings the
 * account's connectors (such as Claude Docs); the token from `claude
 * setup-token` carries none, and would override the login if passed.
 */
export function sessionEnv(o: { claudeToken: string; githubToken: string; ownLogin: boolean }): Record<string, string> {
  return { ...(o.ownLogin ? {} : { CLAUDE_CODE_OAUTH_TOKEN: o.claudeToken }), GH_TOKEN: o.githubToken };
}

/** Whether the container holds a login made with `claude /login`. */
export function hasOwnLogin(container: string): boolean {
  try {
    execFileSync("docker", ["exec", container, "test", "-s", "/home/clot/.claude/.credentials.json"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Every `docker exec` that signs a Clot in or reads its login state gives up after this long. */
const LOGIN_EXEC_TIMEOUT_MS = 20_000;

/** What `claude auth status --json` says, reduced to what Clots show. Only `loggedIn: true` counts as signed in. */
export function parseAuthStatus(stdout: string): { loggedIn: boolean; email?: string } {
  const j = JSON.parse(stdout) as { loggedIn?: unknown; email?: unknown };
  return { loggedIn: j.loggedIn === true, ...(typeof j.email === "string" && j.email !== "" ? { email: j.email } : {}) };
}

/** The container's own login state, read from the CLI (it exits 1 when signed out, with the JSON on stdout all the same). */
export async function authStatus(container: string): Promise<{ loggedIn: boolean; email?: string }> {
  try {
    const { stdout } = await run("docker", ["exec", "-u", "clot", container, "claude", "auth", "status", "--json"], { timeout: LOGIN_EXEC_TIMEOUT_MS });
    return parseAuthStatus(stdout);
  } catch (error) {
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === "string" && stdout.trim().startsWith("{")) return parseAuthStatus(stdout);
    throw error;
  }
}

/**
 * `claude auth login --claudeai` for one attempt, signing in to the attempt's own config folder (which moves
 * both the credentials file and the account file there). The CLI needs no tty: it prints the sign-in URL, reads
 * the code as a line from stdin and does not echo it. Its stdout and stderr come out as one stream, and `onExit`
 * fires once that stream has ended. Nothing secret is on the command line.
 */
export function spawnLogin(container: string, attemptDir: string): LoginProcess {
  const child = spawn("docker", ["exec", "-i", "-u", "clot", "-e", "HOME=/home/clot", "-e", `CLAUDE_CONFIG_DIR=${attemptDir}`, container, "claude", "auth", "login", "--claudeai"], {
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

/** Stops any `claude auth login` in the container: killing the `docker exec` client leaves the process inside running. pkill exits 1 when there is none. */
export async function killLoginProcesses(container: string): Promise<void> {
  await run("docker", ["exec", container, "pkill", "-f", "claude auth login"], { timeout: LOGIN_EXEC_TIMEOUT_MS }).catch(() => undefined);
}

const ATTEMPT_DIR = /^\/home\/clot\/\.claude-login-[a-z0-9]+$/;

/**
 * Runs in the container with the attempt's folder and the home folder as arguments. Credentials count only if
 * they parse and hold both OAuth tokens (exit 3 otherwise). The account (`oauthAccount`, where the email is) is
 * merged into a copy of the home's own `.claude.json`, which keeps the rest of that file; then the credentials file
 * and that copy are renamed over the live ones, so a reader never sees half a file. A copy that cannot be written
 * fails the move before anything changes. Both folders are on the home volume.
 */
export const MOVE_CREDENTIALS_SCRIPT = `
const fs = require("fs"), path = require("path");
const dir = process.argv[1], home = process.argv[2];
const credFile = path.join(dir, ".credentials.json");
let cred;
try { cred = JSON.parse(fs.readFileSync(credFile, "utf8")); } catch { process.exit(3); }
const o = cred && cred.claudeAiOauth;
if (!o || typeof o.accessToken !== "string" || o.accessToken === "" || typeof o.refreshToken !== "string" || o.refreshToken === "") process.exit(3);
const file = path.join(home, ".claude.json");
let account, current = {}, readable = true;
try { account = JSON.parse(fs.readFileSync(path.join(dir, ".claude.json"), "utf8")).oauthAccount; } catch {}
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
if (merge) try { fs.renameSync(file + ".tmp", file); } catch {}
`;

/** Moves a finished attempt's login into place. False when the attempt left no valid credentials (or the move failed). */
export async function moveAttemptCredentials(container: string, attemptDir: string): Promise<boolean> {
  if (!ATTEMPT_DIR.test(attemptDir)) throw new Error("not a login attempt folder");
  try {
    await run("docker", ["exec", "-u", "clot", container, "node", "-e", MOVE_CREDENTIALS_SCRIPT, attemptDir, "/home/clot"], { timeout: LOGIN_EXEC_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

export async function removeAttemptFolder(container: string, attemptDir: string): Promise<void> {
  if (!ATTEMPT_DIR.test(attemptDir)) throw new Error("not a login attempt folder");
  await run("docker", ["exec", container, "rm", "-rf", attemptDir], { timeout: LOGIN_EXEC_TIMEOUT_MS });
}

/** `-e NAME` without a value makes docker read it from its own environment, keeping secrets off the command line. */
export function dockerExecArgs(o: { container: string; cwd: string; envKeys: string[]; command: string[] }): string[] {
  return ["exec", "-i", "-w", o.cwd, ...o.envKeys.flatMap((k) => ["-e", k]), o.container, ...o.command];
}

export function makeSpawn(o: { container: string; cwd: string; env: Record<string, string> }): (s: SpawnOptions) => SpawnedProcess {
  return (s) => {
    const env = { ...pickSdkEnv(s.env), ...o.env };
    const args = dockerExecArgs({
      container: o.container,
      cwd: o.cwd,
      envKeys: Object.keys(env),
      command: toContainerCommand(s.command, s.args),
    });
    return spawn("docker", args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"], signal: s.signal });
  };
}

/** Whether Claude Code already holds a transcript for this session in the container. */
export function sessionExists(container: string, sessionId: string): boolean {
  try {
    execFileSync("docker", ["exec", container, "sh", "-c", 'ls /home/clot/.claude/projects/*/"$1".jsonl', "sh", sessionId], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * What the container needs at startup. `info` is `docker inspect`'s "<running> <image id>", or
 * undefined when there is no container. A container made from an older build of the image is
 * recreated: the image carries Claude Code, and the home and workspace volumes keep the rest.
 */
export function containerStep(info: string | undefined, currentImage: string | undefined): "create" | "recreate" | "start" | "none" {
  if (info === undefined) return "create";
  const [running, image] = info.split(" ");
  if (currentImage !== undefined && image !== currentImage) return "recreate";
  return running === "true" ? "none" : "start";
}

/** The names a Clot's workspace volume can have: `<container>-work`, and `<container>-work-<stamp>` for each repository change since. */
const isWorkspace = (container: string, volume: string): boolean => volume === `${container}-work` || new RegExp(`^${container}-work-[0-9a-z]+$`).test(volume);

/** The workspace volume a Clot uses now: the newest of its volumes (a repository change makes a newer one and keeps the old). Container names are letters, digits and hyphens. */
export function newestWorkspace(container: string, volumes: string[]): string {
  const mine = volumes.filter((v) => isWorkspace(container, v));
  const stamp = (v: string) => v.slice(`${container}-work`.length + 1);
  return mine.sort((a, b) => stamp(a).length - stamp(b).length || stamp(a).localeCompare(stamp(b))).at(-1) ?? `${container}-work`;
}

/** Chromium's sandbox needs user namespaces, which Docker's default seccomp profile blocks: this profile is the default plus those calls. */
export const SECCOMP_PROFILE = fileURLToPath(new URL("../../docker/browser/chrome-seccomp.json", import.meta.url));

/** Each Clot has a Docker network of its own: the browser's debugging port has no login, so no Clot may reach another's. */
export const networkName = (container: string): string => `${container}-net`;

/**
 * The `docker run -d` arguments for a Clot's container, from the one place both creation paths use. The
 * browser's two ports are published on the host's loopback only; Docker picks the host ports (see `browserPorts`). `--init` reaps the
 * browser processes a restart leaves behind (the container's own first process does not).
 */
export function runArgs(o: { name: string; image: string; workspace: string; seccompProfile?: string }): string[] {
  return [
    "run", "-d", "--init", "--name", o.name, "--restart", "unless-stopped",
    "--network", networkName(o.name),
    "--security-opt", `seccomp=${o.seccompProfile ?? SECCOMP_PROFILE}`,
    "-p", `127.0.0.1::${CDP_PORT}`, "-p", `127.0.0.1::${VNC_PORT}`,
    "-v", `${o.name}-home:/home/clot`, "-v", `${o.workspace}:/workspace`, o.image,
  ];
}

/** The container's side of the two published browser ports. */
export const CDP_PORT = 9223;
export const VNC_PORT = 5901;

async function ensureNetwork(container: string): Promise<void> {
  // "already exists" is the usual answer, and fine.
  await run("docker", ["network", "create", networkName(container)]).catch(() => undefined);
}

/** The host ports Docker chose for a container's CDP and VNC ports, from `docker port` output. Only the IPv4 line counts. */
export function parseBrowserPorts(output: string): { cdp: number; vnc: number } {
  const found: Record<string, number> = {};
  for (const line of output.split(/\r?\n/)) {
    const m = /^(\d+)\/tcp -> 127\.0\.0\.1:(\d+)$/.exec(line.trim());
    if (m) found[m[1]!] = Number(m[2]);
  }
  const cdp = found[String(CDP_PORT)];
  const vnc = found[String(VNC_PORT)];
  if (cdp === undefined || vnc === undefined) throw new Error(`the container has no published browser ports: it was made by an older image and needs to be recreated`);
  return { cdp, vnc };
}

/** The host ports of a running container's browser. They change when the container is recreated, so they are read at each browser start. */
export async function browserPorts(container: string): Promise<{ cdp: number; vnc: number }> {
  return parseBrowserPorts((await run("docker", ["port", container])).stdout);
}

async function currentWorkspace(container: string): Promise<string> {
  const listed = await run("docker", ["volume", "ls", "-q", "--filter", `name=${container}-work`]).then((r) => r.stdout.split(/\s+/).filter(Boolean), () => []);
  return newestWorkspace(container, listed);
}

/**
 * Starts the Clot's container if needed, sets up git in it and clones the repository, when the
 * Clot has one: a Clot with none does not. Returns the login of the account that owns the token,
 * when it can be read.
 */
export async function ensureContainer(o: { clot: string; image: string; repoUrl?: string; githubToken: string }): Promise<string | undefined> {
  const name = containerName(o.clot);
  const [info, currentImage] = await Promise.all([
    run("docker", ["inspect", "-f", "{{.State.Running}} {{.Image}}", name]).then((r) => r.stdout.trim(), () => undefined),
    run("docker", ["image", "inspect", "-f", "{{.Id}}", o.image]).then((r) => r.stdout.trim(), () => undefined),
  ]);
  const step = containerStep(info, currentImage);
  if (step === "recreate") {
    console.log(`[${o.clot}] the image was rebuilt; recreating the container, keeping its volumes`);
    await run("docker", ["rm", "-f", name]);
  }
  if (step === "create" || step === "recreate") {
    await ensureNetwork(name);
    await run("docker", runArgs({ name, image: o.image, workspace: await currentWorkspace(name) }));
  } else if (step === "start") {
    await run("docker", ["start", name]);
  }

  const script = [
    `git config --global credential.helper '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'`,
    `git config --global user.name "$CLOT_GIT_NAME"`,
    `git config --global user.email "$CLOT_GIT_EMAIL"`,
    ...(o.repoUrl === undefined ? [] : [`[ -d /workspace/repo/.git ] || git clone "$REPO_URL" /workspace/repo`]),
  ].join(" && ");
  const account = await run("docker", ["exec", "-e", "GH_TOKEN", name, "gh", "api", "user"], { env: { ...process.env, GH_TOKEN: o.githubToken } }).then(
    (r) => JSON.parse(r.stdout) as { id?: unknown; login?: unknown },
    () => undefined,
  );
  const email = typeof account?.id === "number" && typeof account.login === "string" ? noreplyEmail(account.id, account.login) : undefined;
  if (!email) console.warn(`[${o.clot}] could not read the token's GitHub account; commits will use an unmatched address`);
  const identity = gitIdentity(o.clot, email);
  await run("docker", ["exec", "-e", "GH_TOKEN", "-e", "REPO_URL", "-e", "CLOT_GIT_NAME", "-e", "CLOT_GIT_EMAIL", name, "sh", "-c", script], {
    env: { ...process.env, GH_TOKEN: o.githubToken, REPO_URL: o.repoUrl ?? "", CLOT_GIT_NAME: identity.name, CLOT_GIT_EMAIL: identity.email },
  });
  return typeof account?.login === "string" ? account.login : undefined;
}

/** What a repository change needs from Docker: the new volume's name for a Clot, from a time stamp. */
export const newWorkspaceName = (clot: string, at: number): string => `${containerName(clot)}-work-${at.toString(36)}`;

/** What a Clot with no repository carries onto its first one (see `recloneWorkspace`): where its own memory folder was and where it goes. */
export interface AdoptCarry {
  memoryFrom: string;
  memoryTo: string;
}

/**
 * Run in a throwaway container with the old workspace at /from (read-only), the new one at /workspace and the home volume at /home/clot.
 * Everything in the old workspace but its `workers` and `repo` folders goes beside the clone, then the Clot's own memory folder is copied to
 * the one its turns will use in the clone (a copy that replaces what a failed earlier try left). The home volume is the container's own and
 * the same under both, so nothing else there needs to move. The two memory paths are arguments, never part of the script.
 */
export const ADOPT_SCRIPT = `set -e
find /from -mindepth 1 -maxdepth 1 ! -name workers ! -name repo -exec cp -a {} /workspace/ \\;
if [ -d "$1" ]; then rm -rf "$2"; mkdir -p "$(dirname "$2")"; cp -a "$1" "$2"; fi`;

/** The `docker run` arguments that copy a no-repository Clot's files onto its new workspace volume. */
export function adoptCopyArgs(o: { container: string; image: string; from: string; to: string; carry: AdoptCarry }): string[] {
  return ["run", "--rm", "-v", `${o.from}:/from:ro`, "-v", `${o.to}:/workspace`, "-v", `${o.container}-home:/home/clot`, o.image, "sh", "-c", ADOPT_SCRIPT, "sh", o.carry.memoryFrom, o.carry.memoryTo];
}

/** The `docker run` arguments that remove the memory folder a move copied, when the move did not happen. */
export function adoptCleanupArgs(o: { container: string; image: string; carry: AdoptCarry }): string[] {
  return ["run", "--rm", "-v", `${o.container}-home:/home/clot`, o.image, "rm", "-rf", o.carry.memoryTo];
}

/**
 * Moves a Clot to another repository: the new one is cloned into a fresh workspace volume by a throwaway container, so the running
 * Clot is not touched until the clone has worked; then its container is replaced by one on the new volume, with the same home volume.
 * The old workspace volume stays (the user may want something out of it); the old container is removed. A clone that fails leaves the
 * Clot exactly as it was, and so does a container that will not start, or an `after` step (the Clot started on the new workspace, its
 * entry saved) that throws: the old one is put back.
 * A Clot that had no repository (`adopt`) also takes what it had with it: its old workspace's files and its memory folder are copied by
 * the same kind of throwaway container, after the clone has worked and before anything else changes. `beforeSwap` then runs while the Clot
 * is still on its old workspace (its session is rolled over there); a throw from it ends the move as a failed clone does.
 * Everything goes to docker as an argument list; the token travels as an environment variable, never in an argument.
 */
export async function recloneWorkspace(o: {
  clot: string;
  image: string;
  repoUrl: string;
  githubToken: string;
  at?: number;
  adopt?: AdoptCarry;
  beforeSwap?: () => Promise<void>;
  after?: () => Promise<void>;
}): Promise<{ volume: string }> {
  const name = containerName(o.clot);
  const volume = newWorkspaceName(o.clot, o.at ?? Date.now());
  const env = { ...process.env, GH_TOKEN: o.githubToken, REPO_URL: o.repoUrl };
  const oldVolume = o.adopt === undefined ? undefined : await currentWorkspace(name);
  const dropCopies = async () => {
    if (o.adopt !== undefined) await run("docker", adoptCleanupArgs({ container: name, image: o.image, carry: o.adopt })).catch(() => undefined);
  };
  await run("docker", ["volume", "create", volume]);
  try {
    const script = [`git config --global credential.helper '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'`, `git clone "$REPO_URL" /workspace/repo`].join(" && ");
    await run("docker", ["run", "--rm", "-e", "GH_TOKEN", "-e", "REPO_URL", "-v", `${volume}:/workspace`, o.image, "sh", "-c", script], { env });
  } catch (error) {
    await run("docker", ["volume", "rm", volume]).catch(() => undefined);
    throw new Error(`the repository could not be cloned: ${(error as { stderr?: string }).stderr || (error as Error).message}`);
  }
  if (o.adopt !== undefined && oldVolume !== undefined) {
    try {
      await run("docker", adoptCopyArgs({ container: name, image: o.image, from: oldVolume, to: volume, carry: o.adopt }));
    } catch (error) {
      await dropCopies();
      await run("docker", ["volume", "rm", volume]).catch(() => undefined);
      throw new Error(`its files could not be copied to the new workspace: ${(error as { stderr?: string }).stderr || (error as Error).message}`);
    }
  }
  try {
    await o.beforeSwap?.();
  } catch (error) {
    await dropCopies();
    await run("docker", ["volume", "rm", volume]).catch(() => undefined);
    throw error;
  }
  const old = `${name}-before-${volume.slice(-8)}`;
  await run("docker", ["stop", name]).catch(() => undefined);
  await run("docker", ["rename", name, old]);
  // The old container is put back, and the new volume goes, when what follows the swap fails.
  const putBack = async () => {
    await run("docker", ["rm", "-f", name]).catch(() => undefined);
    await run("docker", ["rename", old, name]).catch(() => undefined);
    await run("docker", ["start", name]).catch(() => undefined);
    await run("docker", ["volume", "rm", volume]).catch(() => undefined);
    await dropCopies();
  };
  try {
    await ensureNetwork(name);
    await run("docker", runArgs({ name, image: o.image, workspace: volume }));
  } catch (error) {
    await putBack();
    throw new Error(`the new container could not start: ${(error as { stderr?: string }).stderr || (error as Error).message}`);
  }
  // The old container stays until the caller has started the Clot on the new one and saved its new repository: a failure in either puts it back.
  try {
    await o.after?.();
  } catch (error) {
    await putBack();
    throw error;
  }
  await run("docker", ["rm", "-f", old]).catch(() => undefined);
  return { volume };
}

/** Where the daemon's plugin is in every container: outside the home volume, and the root user's. */
export const PLUGIN_DIR = "/opt/clots/plugin";

/**
 * The docker arguments that put a plugin folder into a container, in order: remove what is there, copy the
 * folder in (from the folder itself, so no host path reaches docker's `container:path` syntax), then make
 * it root's and read-only to the Clot. A Clot steered by outsider text cannot rewrite its own skill.
 */
export function pluginInstallSteps(container: string): { args: string[]; inSource: boolean }[] {
  return [
    { args: ["exec", "-u", "root", container, "sh", "-c", `rm -rf ${PLUGIN_DIR} && mkdir -p ${PLUGIN_DIR}`], inSource: false },
    { args: ["cp", "./.", `${container}:${PLUGIN_DIR}`], inSource: true },
    { args: ["exec", "-u", "root", container, "sh", "-c", `chown -R root:root ${PLUGIN_DIR} && chmod -R a+rX,go-w ${PLUGIN_DIR}`], inSource: false },
  ];
}

/** Copies the plugin folder into the container, replacing what is there. Throws on a failed step: the caller logs it and the Clot starts without the skill. */
export async function installPlugin(container: string, source: string): Promise<void> {
  for (const step of pluginInstallSteps(container)) {
    await run("docker", step.args, { timeout: EXEC_TIMEOUT_MS, ...(step.inSource ? { cwd: source } : {}) });
  }
}

/** Where the imported plugins are in every container: outside the home volume, and the root user's. */
export const PLUGINS_DIR = "/opt/clots/plugins";

/** Only hooks from managed settings run (none is set), and no inline `!` command in a skill or command runs, so neither gets around the lock. */
export const MANAGED_SETTINGS = JSON.stringify({ allowManagedHooksOnly: true, disableSkillShellExecution: true });

/**
 * Run as `node -e <script> <file> <settings>`: puts the settings into the managed settings file, keeping whatever else an
 * image's own file holds. A file that cannot be read as an object fails, so no imported plugin is loaded beside it.
 */
export const WRITE_MANAGED_SCRIPT = `
const fs = require("fs"), path = require("path");
const [file, settings] = process.argv.slice(1);
let kept = {};
try { kept = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
if (kept === null || typeof kept !== "object" || Array.isArray(kept)) throw new Error(file + " is not an object");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file + ".tmp", JSON.stringify({ ...kept, ...JSON.parse(settings) }));
fs.chmodSync(file + ".tmp", 0o644);
fs.renameSync(file + ".tmp", file);
`;

/** Puts the staged folder ($2) where the plugin is ($1). `mv new x` onto an existing folder would nest it, so the old one goes aside ($3) first. */
export const SWAP_PLUGIN_SCRIPT = `set -e
rm -rf "$3"
if [ -e "$1" ]; then mv "$1" "$3"; fi
mv "$2" "$1"
rm -rf "$3"`;

/** Root's and read-only to the Clot; a script is made executable, since a copy from a Windows host carries no modes. */
const OWN_PLUGIN_SCRIPT = `set -e
chown -R root:root "$1"
chmod -R a+rX,go-w "$1"
find "$1" -type f -exec sh -c 'for f; do [ "$(head -c 2 "$f")" = "#!" ] && chmod a+x "$f"; done; true' sh {} +`;

/** Each plugin folder with the hash in it. */
const PLUGIN_HASHES_SCRIPT = `d="${PLUGINS_DIR}"
[ -d "$d" ] || exit 0
for p in "$d"/*; do
  [ -d "$p" ] || continue
  printf '%s %s\\n' "\${p##*/}" "$(cat "$p/.clots-hash" 2>/dev/null)"
done
exit 0`;

/** The staging and set-aside names start with a dot, which no plugin name does. */
const stagingDir = (name: string) => `${PLUGINS_DIR}/.new-${name}`;
const asideDir = (name: string) => `${PLUGINS_DIR}/.old-${name}`;

const PLUGIN_FOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

function checkPluginFolder(name: string): void {
  if (!PLUGIN_FOLDER.test(name)) throw new Error(`not a plugin name: ${name}`);
}

/** The docker arguments that copy one imported plugin into a container, in order, as `pluginInstallSteps` copies the daemon's own. */
export function importedPluginSteps(container: string, name: string): { args: string[]; inSource: boolean }[] {
  checkPluginFolder(name);
  const staged = stagingDir(name);
  return [
    { args: ["exec", "-u", "root", container, "sh", "-c", 'rm -rf "$1" && mkdir -p "$1"', "sh", staged], inSource: false },
    { args: ["cp", "./.", `${container}:${staged}`], inSource: true },
    { args: ["exec", "-u", "root", container, "sh", "-c", OWN_PLUGIN_SCRIPT, "sh", staged], inSource: false },
    { args: ["exec", "-u", "root", container, "sh", "-c", SWAP_PLUGIN_SCRIPT, "sh", `${PLUGINS_DIR}/${name}`, staged, asideDir(name)], inSource: false },
  ];
}

export async function writeManagedSettings(container: string): Promise<void> {
  await docker(["exec", "-u", "root", container, "node", "-e", WRITE_MANAGED_SCRIPT, "/etc/claude-code/managed-settings.json", MANAGED_SETTINGS]);
}

export async function importedPluginHashes(container: string): Promise<Map<string, string>> {
  const out = await docker(["exec", container, "sh", "-c", PLUGIN_HASHES_SCRIPT]);
  const found = new Map<string, string>();
  for (const line of out.split("\n")) {
    const [name, hash = ""] = line.split(" ");
    if (name && PLUGIN_FOLDER.test(name)) found.set(name, hash);
  }
  return found;
}

/** Copies a host folder in as an imported plugin. `bytes` is its size: a large plugin gets longer. */
export async function installImportedPlugin(container: string, name: string, source: string, bytes: number): Promise<void> {
  const timeout = EXEC_TIMEOUT_MS + Math.ceil(bytes / 100);
  for (const step of importedPluginSteps(container, name)) {
    await run("docker", step.args, { timeout, ...(step.inSource ? { cwd: source } : {}) });
  }
}

export async function removeImportedPlugin(container: string, name: string): Promise<void> {
  checkPluginFolder(name);
  await docker(["exec", "-u", "root", container, "rm", "-rf", `${PLUGINS_DIR}/${name}`, stagingDir(name), asideDir(name)]);
}

// Workers. Every git command the daemon runs in a container goes through that container's own
// chain, one at a time: git commands in one shared .git collide on its lock files.

const REPO = "/workspace/repo";
const EXEC_TIMEOUT_MS = 120_000;
const chains = new Map<string, Promise<unknown>>();

/** Where a worker works: a worktree of the clone, or a plain directory for a Clot with no repository. */
export function worktreePath(workerId: string, noRepo: boolean): string {
  return noRepo ? `/workspace/workers/${workerId}` : `/workspace/worktrees/${workerId}`;
}

/**
 * The docker arguments for each worker step. The branch and the path come from titles the model
 * wrote, so they are passed as the script's positional arguments, never put into its text. A step
 * that fetches passes GH_TOKEN: git's credential helper in the container reads it from there.
 */
export const workerExec = {
  defaultBranch: (container: string) => ["exec", container, "git", "-C", REPO, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
  addWorktree: (container: string, path: string, branch: string, base: string) => [
    "exec", "-e", "GH_TOKEN", container, "sh", "-c",
    `git -C ${REPO} fetch origin && git -C ${REPO} worktree add --no-track -b "$1" "$2" "origin/$3"`,
    "sh", branch, path, base,
  ],
  addDirectory: (container: string, path: string) => ["exec", container, "mkdir", "-p", path],
  removeWorktree: (container: string, path: string) => [
    "exec", container, "sh", "-c",
    `if [ -e "$1" ]; then git -C ${REPO} worktree remove --force "$1"; fi && git -C ${REPO} worktree prune`,
    "sh", path,
  ],
  removeDirectory: (container: string, path: string) => ["exec", container, "rm", "-rf", path],
  exists: (container: string, path: string) => ["exec", container, "test", "-d", path],
  // A clone an earlier version edited in place may hold unfinished work: it is stashed, not thrown
  // away, before the checkout. A local branch it was on keeps its commits.
  refreshMain: (container: string, base: string) => [
    "exec", "-e", "GH_TOKEN", container, "sh", "-c",
    `git -C ${REPO} fetch origin && { [ -z "$(git -C ${REPO} status --porcelain)" ] || git -C ${REPO} stash push --include-untracked -m "clots: kept before refreshing the main checkout"; } && git -C ${REPO} checkout --detach --force "origin/$1"`,
    "sh", base,
  ],
  killStray: (container: string) => ["exec", container, "pkill", "-x", "claude"],
  // The session ID is on the claude process's command line (--session-id or --resume), which is how a stray one is found.
  killSession: (container: string, sessionId: string) => ["exec", container, "pkill", "-f", sessionId],
  deleteSession: (container: string, sessionId: string) => ["exec", container, "sh", "-c", 'rm -f /home/clot/.claude/projects/*/"$1".jsonl', "sh", sessionId],
  sessionExists: (container: string, sessionId: string) => ["exec", container, "sh", "-c", 'ls /home/clot/.claude/projects/*/"$1".jsonl', "sh", sessionId],
  readSession: (container: string, sessionId: string) => ["exec", container, "sh", "-c", 'd=/home/clot/.claude/projects; [ -d "$d" ] || { echo no-projects-dir >&2; exit 45; }; n=0; for g in "$d"/*/"$1".jsonl; do if [ -e "$g" ]; then f="$g"; n=$((n+1)); fi; done; [ "$n" -le 1 ] || { echo ambiguous-transcript >&2; exit 46; }; [ "$n" -eq 1 ] || { echo no-such-transcript >&2; exit 44; }; cat "$f"', "sh", sessionId],
  // The part cut away is kept beside the transcript (one backup, overwritten by the next cut) as evidence. With 0 lines to keep the transcript goes: the session begins again.
  truncateSession: (container: string, sessionId: string, keepLines: number) => [
    "exec", container, "sh", "-c",
    'd=/home/clot/.claude/projects; [ -d "$d" ] || { echo no-projects-dir >&2; exit 45; }; n=0; for g in "$d"/*/"$1".jsonl; do if [ -e "$g" ]; then f="$g"; n=$((n+1)); fi; done; [ "$n" -le 1 ] || { echo ambiguous-transcript >&2; exit 46; }; [ "$n" -eq 1 ] || { echo no-such-transcript >&2; exit 44; }; cp "$f" "$f.rewind-backup" && if [ "$2" -gt 0 ]; then head -n "$2" "$f.rewind-backup" > "$f.rewind-tmp" && mv "$f.rewind-tmp" "$f"; else rm -f "$f"; fi',
    "sh", sessionId, String(keepLines),
  ],
  prsForBranch: (container: string, branch: string, repo: string) => ["exec", "-e", "GH_TOKEN", container, "gh", "pr", "list", "-R", repo, "--head", branch, "--state", "all", "--json", "number,url,state,isCrossRepository"],
};

async function docker(args: string[], env?: Record<string, string>, maxBuffer?: number): Promise<string> {
  try {
    const { stdout } = await run("docker", args, { timeout: EXEC_TIMEOUT_MS, ...(maxBuffer ? { maxBuffer } : {}), ...(env ? { env: { ...process.env, ...env } } : {}) });
    return stdout;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(stderr || (error instanceof Error ? error.message : String(error)));
  }
}

/** Runs a git step in the container's chain. One that hits another git's lock is tried once more, two seconds later. */
function gitStep(container: string, args: string[], env?: Record<string, string>): Promise<string> {
  const attempt = () =>
    docker(args, env).catch(async (error: Error) => {
      if (!/index\.lock|cannot lock ref/.test(error.message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return docker(args, env);
    });
  const next = (chains.get(container) ?? Promise.resolve()).then(attempt, attempt);
  chains.set(container, next.catch(() => undefined));
  return next;
}

/** The repository's default branch, as the clone knows it; main when it cannot be read. */
export async function defaultBranch(container: string): Promise<string> {
  const ref = await gitStep(container, workerExec.defaultBranch(container)).catch(() => "");
  return ref.trim().replace(/^origin\//, "") || "main";
}

/** Makes a worker's place and returns its path. With a base, a worktree on a new branch from it; without, an empty directory. */
export async function addWorktree(container: string, o: { workerId: string; branch: string | null; base: string | null; githubToken: string }): Promise<string> {
  const path = worktreePath(o.workerId, o.base === null);
  if (o.base === null || o.branch === null) await docker(workerExec.addDirectory(container, path));
  else await gitStep(container, workerExec.addWorktree(container, path, o.branch, o.base), { GH_TOKEN: o.githubToken });
  return path;
}

/** Removes a worker's place. The branch is kept. Succeeds when it is already gone. */
export async function removeWorktree(container: string, path: string): Promise<void> {
  if (path.startsWith("/workspace/workers/")) await docker(workerExec.removeDirectory(container, path));
  else await gitStep(container, workerExec.removeWorktree(container, path));
}

export async function worktreeExists(container: string, path: string): Promise<boolean> {
  return docker(workerExec.exists(container, path)).then(
    () => true,
    () => false,
  );
}

/** Brings the main session's clone to the default branch's latest commit. It is never a worker's branch, so detaching it is safe. */
export async function refreshMainCheckout(container: string, githubToken: string): Promise<void> {
  const base = await defaultBranch(container);
  await gitStep(container, workerExec.refreshMain(container, base), { GH_TOKEN: githubToken });
}

/** Stops every Claude Code process left in the container: a `docker exec` can outlive the daemon that started it. */
/** Stops a Clot's container. Its volumes stay, so a Clot of the same name later finds them again. */
export async function stopContainer(container: string): Promise<void> {
  await run("docker", ["stop", container]).catch(() => undefined);
}

export async function killStrayClaude(container: string): Promise<void> {
  // pkill exits 1 when there was nothing to stop.
  await docker(workerExec.killStray(container)).catch(() => undefined);
}

/** Stops the Claude Code process of one session, when a `docker exec` was cut off but its process went on. */
export async function killSession(container: string, sessionId: string): Promise<void> {
  // pkill exits 1 when there was nothing to stop.
  await docker(workerExec.killSession(container, sessionId)).catch(() => undefined);
}

/** Deletes a finished session's transcript: a one-off session leaves nothing behind. */
export async function deleteSession(container: string, sessionId: string): Promise<void> {
  await docker(workerExec.deleteSession(container, sessionId)).catch(() => undefined);
}

/** Whether Claude Code already holds a transcript for this session, without blocking the daemon. */
export async function sessionExistsAsync(container: string, sessionId: string): Promise<boolean> {
  return docker(workerExec.sessionExists(container, sessionId)).then(
    () => true,
    () => false,
  );
}

/** A session's transcript as Claude Code wrote it (one JSON entry per line), or undefined when the container holds none. */
export async function readSession(container: string, sessionId: string): Promise<string | undefined> {
  return docker(workerExec.readSession(container, sessionId), undefined, 256 * 1024 * 1024).then(
    (text) => text,
    (error: Error) => {
      // Only a transcript that is not there is "none": a timeout or a full buffer must not look like it.
      if (error.message.includes("no-such-transcript")) return undefined;
      throw error;
    },
  );
}

/** Keeps the first `keepLines` lines of a session's transcript; with 0 the transcript is removed. The cut-off part is kept as `<id>.jsonl.rewind-backup`. */
export async function truncateSession(container: string, sessionId: string, keepLines: number): Promise<void> {
  await docker(workerExec.truncateSession(container, sessionId, keepLines));
}

/** The pull requests GitHub has for a branch name, open or not. A fork's branch can share the name: isCrossRepository says so. */
export async function prsForBranch(container: string, o: { branch: string; repo: string; githubToken: string }): Promise<{ number: number; url: string; state: string; isCrossRepository: boolean }[]> {
  return JSON.parse(await docker(workerExec.prsForBranch(container, o.branch, o.repo), { GH_TOKEN: o.githubToken }));
}
