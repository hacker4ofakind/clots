import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { stopContainer } from "../agent/container.js";
import { engineApi, engineHeaders } from "./api.js";
import { Bridge, PROBE_REFUSAL } from "./bridge.js";
import { CLAUDE_VERSIONS } from "./models.js";
import { helloSchema, type Hello, type ToolSpec } from "./protocol.js";

const run = promisify(execFile);

export interface Engine {
  url: string;
  password: string;
  startId: string;
}

export const ENGINE_IMAGE = "clots-engine:dev";
/** The measured peak and 30%: 1,027 MB with twelve of Claude's processes on long sessions. `scripts/preflight.mjs` asks for as much. */
export const ENGINE_MEMORY = "1340m";
/** The folder of no Clot in which the plugin is tried first. */
export const PROBE_FOLDER = "/engine/clots";
/** What the plugin must have replaced, or it would run in the engine. */
export const REPLACED_TOOLS = ["edit", "glob", "grep", "patch", "read", "shell", "skill", "write"];
/** What a session never has: tools that run code or reach other sessions past the daemon, and those the daemon has its own of. */
export const DENIED = ["execute", "question", "opencode_*", "automation_*"];

/**
 * Kills Claude's process of a session and waits, five seconds at most, until OpenCode has reaped it: a request sent before that is
 * handed to the dying one and fails with it. The brackets keep this shell's own line from matching.
 */
const END_CLAUDE = 'p=$(pgrep -f "[c]laude.*$1"); s=$?; [ $s = 1 ] && exit 0; [ $s = 0 ] || exit $s; kill -KILL $p 2>/dev/null; for i in $(seq 100); do l=; for one in $p; do [ -e /proc/$one ] && l=1; done; [ -z "$l" ] && exit 0; sleep 0.05; done; exit 1';
const PLUGIN = fileURLToPath(new URL("../../engine/plugin/", import.meta.url));

/** The plugin's version is what its files are: `versionOf` in engine/plugin/channel.js works it out the same way. */
export function pluginVersion(folder = PLUGIN): string {
  const hash = createHash("sha256");
  for (const name of readdirSync(folder).sort()) hash.update(`${name}\0`).update(readFileSync(path.join(folder, name))).update("\0");
  return hash.digest("hex").slice(0, 16);
}

/** OpenCode's own configuration, for every folder. Nothing in it comes from a person, a repository or a Clot: OpenCode expands `{env:}` and `{file:}` in it. */
export function engineConfig(providers?: Record<string, unknown>): Record<string, unknown> {
  return {
    update: "disable",
    share: "disabled",
    formatter: false,
    lsp: false,
    snapshots: false,
    automations: false,
    // By default OpenCode unloads a folder an hour after its last use, the plugin with it: the watch would take the engine for dead, and a
    // Clot's session would go on without the daemon's tools. Running engines hold a few folders for each Clot.
    experimental: { location_idle_timeout: false },
    // OpenCode's free models: they are not the person's plan, and their prompts are others' to read.
    policies: [{ action: "provider.use", resource: "opencode", effect: "deny" }],
    permissions: [{ action: "*", resource: "*", effect: "ask" }, ...DENIED.map((action) => ({ action, resource: "*", effect: "deny" }))],
    plugins: ["/opt/clots/plugin"],
    ...(providers ? { providers } : {}),
  };
}

export type EngineStateName = "starting" | "ready" | "restarting" | "failed";

export const ENGINE_CONTAINER = "clots-engine";

export interface EngineContainerOptions {
  /** Where the password and ID of the running engine are kept, for the next daemon to join it. */
  state: { get(): string | undefined; set(value: string): void };
  /** All of the engine's names start with it. */
  name?: string;
  image?: string;
  memory?: string;
  /**
   * What Claude's sessions need of the engine: the volume with the sign-in, and the token they run on while nobody is signed in there.
   * Undefined while none runs on it: the sign-in is then another's to use, and is not there. Read at each start.
   */
  claude?: () => { volume: string; token?: string } | undefined;
  /** Extra environment and provider settings, for tests. */
  env?: Record<string, string>;
  providers?: Record<string, unknown>;
  version?: string;
  log?: (line: string) => void;
  probeMs?: number;
  /** How long a started engine may take to answer, and a folder's plugin to load. */
  upMs?: number;
  /** Told of the engine's state as it changes. */
  onState?: (state: EngineStateName, reason?: string) => void;
}

/** Prints the email of the ChatGPT login. The login itself stays in the engine: it is read there, and nothing else of it is printed. */
const EMAIL_SCRIPT = `
const headers = { authorization: "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_PASSWORD).toString("base64") };
fetch("http://127.0.0.1:4096/api/credential", { headers }).then((r) => r.json()).then(({ data }) => {
  const login = data.find((one) => one.integrationID === "openai" && one.active && one.value.type === "oauth");
  const claims = JSON.parse(Buffer.from(login.value.access.split(".")[1], "base64url"));
  process.stdout.write(String((claims["https://api.openai.com/profile"] || {}).email || ""));
}).catch(() => process.exit(1));
`;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** Docker's own word that there is no such thing. Any other failure of its command says nothing of the container or the image. */
const isAbsent = (error: unknown): boolean => /no such (object|container|image)/i.test(String((error as { stderr?: unknown }).stderr ?? ""));
/** Why the engine cannot start, in words for a person, with what to do about it. The log has what was really said. */
export function plainReason(said: string): string {
  const image = "run `pnpm run image`";
  if (/^the image .* is missing/.test(said)) return said;
  if (said.startsWith("the plugin check failed: its version is")) return `its image belongs to another version of Clots: ${image}`;
  if (said.startsWith("the plugin check failed")) return `the part of it that checks every tool call is missing or broken: ${image}`;
  if (said === "the API does not answer") return `its container is running but does not answer. Its image may be the wrong one: ${image}`;
  if (said.includes("without the password")) return `it can be reached without its password. Its image may be the wrong one: ${image}`;
  if (said.startsWith("the container ended")) return said.includes("it ran out of memory") ? "it ran out of memory. Close other programs or give Docker more memory" : `its container stops right after it starts (${/exit code \d+/.exec(said)?.[0] ?? "its state could not be read"}). Its image may be broken: ${image}`;
  if (/^(Command failed: |spawn )docker/.test(said)) return "Docker refused a command or did not answer. Check that Docker is running";
  return said;
}
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Found {
  running: boolean;
  image: string;
  /** In bytes. */
  memory: number;
  /** The volume at /home/clot, "" for none. */
  home: string;
  port?: string;
}

const UNITS: Record<string, number> = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
/** Docker's way of writing a size ("930m"), in bytes. */
const bytesOf = (size: string): number => {
  const [, number, unit] = /^(\d+)([kmg]?)$/i.exec(size) ?? [];
  return Number(number) * UNITS[(unit ?? "").toLowerCase()]!;
};
/** A value for the shell that reads `run/env`. */
const quoted = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Starts, checks and restarts the engine's container, and owns the channel to it. A restart starts the same container again, with a new
 * password and ID; one with another image, memory limit or sign-in volume, or that cannot be joined when the daemon starts, is made anew. The volume with the
 * sign-in and the sessions stays in every case.
 */
export class EngineContainer {
  readonly bridge: Bridge;
  private name: string;
  private engine: Engine | undefined;
  private bootId: string | undefined;
  private starting: Promise<Engine> | undefined;
  private down: (() => void)[] = [];
  private up: ((engine: Engine) => void)[] = [];
  private watching: NodeJS.Timeout | undefined;
  private stopped = false;
  private wake: (() => void) | undefined;
  /** Folders whose plugin was checked since the engine started. */
  private folders = new Map<string, Promise<Hello>>();

  constructor(private o: EngineContainerOptions) {
    this.name = o.name ?? ENGINE_CONTAINER;
    this.bridge = new Bridge({
      connect: () => {
        const child = spawn("docker", ["exec", "-i", this.name, "node", "/opt/clots/bridge.mjs"], { stdio: ["pipe", "pipe", "ignore"] });
        child.on("error", () => child.stdout.destroy());
        return { input: child.stdin, output: child.stdout, close: () => void child.kill() };
      },
      log: (line) => this.log(line),
      retryMs: 500,
    });
  }

  get current(): Engine | undefined {
    return this.engine;
  }

  /** Whose ChatGPT login the engine holds; undefined when that cannot be told. */
  async chatGptEmail(): Promise<string | undefined> {
    const { stdout } = await run("docker", ["exec", this.name, "sh", "-c", 'set -a; . /engine/run/env; exec node -e "$1"', "sh", EMAIL_SCRIPT], { timeout: 20_000 });
    const email = stdout.trim();
    return /^[^\s@]+@[^\s@]+$/.test(email) ? email : undefined;
  }

  onDown(cb: () => void): void {
    this.down.push(cb);
  }

  onUp(cb: (engine: Engine) => void): void {
    this.up.push(cb);
  }

  /** Resolves once the engine is up and its plugin has refused the test call; tries for as long as it takes. */
  start(): Promise<Engine> {
    // One that is still being checked is not up yet.
    if (this.engine && !this.starting) return Promise.resolve(this.engine);
    this.stopped = false;
    this.bridge.reopen();
    return (this.starting ??= this.keepTrying(true));
  }

  /** Ends the watch and the channel. The engine goes on, for the next daemon to join. */
  detach(): void {
    this.stopped = true;
    clearTimeout(this.watching);
    this.wake?.();
    this.bridge.close();
    this.engine = undefined;
    this.starting = undefined;
  }

  /** Ends the engine. What was known of it is forgotten, as after an outage: it may be made anew before it runs again. */
  async stop(): Promise<void> {
    const ran = this.engine !== undefined;
    const starting = this.starting;
    this.detach();
    // A start that is under way ends first: it would go on beside the next one, and could start the container after it was stopped here.
    await starting?.catch(() => undefined);
    this.folders.clear();
    if (ran) for (const cb of this.down) cb();
    // One that may still run holds the sign-in, so whoever hands that over has to hear of it.
    await stopContainer(this.name, 5);
  }

  /** Checks a folder's plugin, once for each start of the engine, and gives it the daemon's tools. No session is prompted in a folder before. */
  ready(folder: string, specs: ToolSpec[] = []): Promise<Hello> {
    const known = this.folders.get(folder);
    if (known) return known;
    const checking = this.check(folder, specs);
    this.folders.set(folder, checking);
    checking.catch(() => this.folders.get(folder) === checking && this.folders.delete(folder));
    return checking;
  }

  /** A folder whose files were written anew: its plugin is checked again. */
  forget(folder: string): void {
    this.folders.delete(folder);
  }

  /** Ends the Claude process that serves a session, found by the ID on its command line. Throws when it may still be there. */
  async killClaude(id: string): Promise<void> {
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return;
    await run("docker", ["exec", this.name, "sh", "-c", END_CLAUDE, "sh", id]);
  }

  /** Starts the engine again on purpose. Its turns are ended and taken up again, as after any outage. */
  restart(why: string): void {
    this.wentDown(why);
  }

  /** Whether what is there is as it would be made now. */
  async asWanted(): Promise<boolean> {
    const found = await this.inspect();
    return found !== undefined && (await this.fits(found));
  }

  /** The event stream broke: look now instead of at the next probe. */
  suspect(): void {
    const engine = this.engine;
    if (!engine || this.stopped) return;
    void this.inspect().then(
      (found) => {
        if (this.engine === engine && found?.running !== true) this.wentDown("its container ended");
      },
      () => undefined,
    );
  }

  private log(line: string): void {
    (this.o.log ?? ((text) => console.log(`[engine] ${text}`)))(line);
  }

  private async keepTrying(first: boolean): Promise<Engine> {
    for (let failures = 0; ; ) {
      if (this.stopped) throw new Error("the engine was stopped");
      try {
        const engine = (first && failures === 0 ? await this.join() : undefined) ?? (await this.launch(first && failures === 0));
        if (this.stopped) continue;
        this.starting = undefined;
        this.o.onState?.("ready");
        this.watch(engine);
        for (const cb of this.up) cb(engine);
        return engine;
      } catch (error) {
        this.engine = undefined;
        if (this.stopped) continue;
        failures += 1;
        this.log(`it did not start: ${message(error)}`);
        if (failures >= 3) this.o.onState?.("failed", plainReason(message(error)));
        await Promise.race([wait(Math.min(60, 2 ** (failures - 1)) * 1000), new Promise<void>((resolve) => (this.wake = resolve))]);
      }
    }
  }

  private async inspect(): Promise<Found | undefined> {
    const { stdout } = await run("docker", ["inspect", "-f", '{{.State.Running}} {{.Image}} {{.HostConfig.Memory}} {{range .Mounts}}{{if eq .Destination "/home/clot"}}{{.Name}}{{end}}{{end}}| {{with index .NetworkSettings.Ports "4096/tcp"}}{{(index . 0).HostPort}}{{end}}', this.name]).catch((error) => (isAbsent(error) ? { stdout: "" } : Promise.reject(error)));
    const [running, image, memory, home, port] = stdout.trim().split(" ");
    return image === undefined ? undefined : { running: running === "true", image, memory: Number(memory), home: (home ?? "").replace("|", ""), ...(port ? { port } : {}) };
  }

  /** Whether a container is the one that would be made now: one with another image, limit or sign-in volume is not. */
  private async fits(found: Found): Promise<boolean> {
    return found.image === (await this.imageId()) && found.memory === bytesOf(this.o.memory ?? ENGINE_MEMORY) && found.home === (this.o.claude?.()?.volume ?? "");
  }

  private async imageId(): Promise<string> {
    const image = this.o.image ?? ENGINE_IMAGE;
    const { stdout } = await run("docker", ["image", "inspect", "-f", "{{.Id}}", image]).catch((error) => {
      throw isAbsent(error) ? new Error(`the image ${image} is missing: run \`pnpm run image\``) : error;
    });
    return stdout.trim();
  }

  /** Joins the engine the last daemon left running, when it is as it would be made now and passes the check. */
  private async join(): Promise<Engine | undefined> {
    const saved = this.saved();
    const found = await this.inspect();
    if (!saved || !found?.running || found.port === undefined || !(await this.fits(found))) return undefined;
    const engine = { url: `http://127.0.0.1:${found.port}`, ...saved };
    try {
      await this.verify(engine);
      return engine;
    } catch (error) {
      this.log(`the running engine was not joined: ${message(error)}`);
      return undefined;
    }
  }

  private saved(): { password: string; startId: string } | undefined {
    try {
      const { password, startId } = JSON.parse(this.o.state.get() ?? "") as Record<string, unknown>;
      return typeof password === "string" && typeof startId === "string" ? { password, startId } : undefined;
    } catch {
      return undefined;
    }
  }

  private async launch(anew: boolean): Promise<Engine> {
    // Before anything is removed: an image that is missing cannot be replaced.
    await this.imageId();
    const found = await this.inspect();
    const make = !found || anew || !(await this.fits(found));
    if (found) await run("docker", make ? ["rm", "-f", this.name] : ["stop", "-t", "5", this.name]);
    if (make) await this.create();
    const secret = { password: randomBytes(24).toString("base64url"), startId: randomUUID() };
    const token = this.o.claude?.()?.token;
    // start.sh leaves the token out where the sign-in works, which it would otherwise stand in for.
    await this.put({ "run/env": `OPENCODE_PASSWORD=${secret.password}\nCLOTS_START_ID=${secret.startId}\n${token ? `CLAUDE_CODE_OAUTH_TOKEN=${quoted(token)}\n` : ""}`, "config/opencode.json": JSON.stringify(engineConfig(this.o.providers), null, 2) });
    this.o.state.set(JSON.stringify(secret));
    await run("docker", ["start", this.name]);
    const port = (await this.inspect())?.port;
    if (port === undefined) throw new Error(`the container ended at once: ${await this.lastWords()}`);
    const engine = { url: `http://127.0.0.1:${port}`, ...secret };
    await this.verify(engine);
    return engine;
  }

  /** How the container ended, and what it said since its start. */
  private async lastWords(): Promise<string> {
    const state = await run("docker", ["inspect", "-f", "{{.State.ExitCode}} {{.State.OOMKilled}} {{.State.StartedAt}}", this.name]).then((r) => r.stdout.trim().split(" "), () => []);
    const [code, starved, since] = state;
    const how = starved === "true" ? "it ran out of memory" : code === undefined ? "its state could not be read" : `exit code ${code}`;
    const { stdout, stderr } = await run("docker", ["logs", ...(since ? ["--since", since] : []), "--tail", "5", this.name]).catch(() => ({ stdout: "", stderr: "" }));
    // What it says of every start is no cause.
    const said = `${stdout}${stderr}`.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("server listening on")).join(" ").trim();
    return said === "" ? how : `${how}: ${said.slice(-300)}`;
  }

  private async create(): Promise<void> {
    await run("docker", ["network", "create", `${this.name}-net`]).catch(() => undefined);
    // A session has the title it was made with: Claude Code would ask Haiku for one of its own.
    const claude = this.o.claude?.();
    const env = { OPENCODE_CONFIG_DIR: "/engine/config", OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1", ...CLAUDE_VERSIONS, ...this.o.env };
    await run("docker", [
      "create", "--name", this.name, "--init", "--restart", "no", "--network", `${this.name}-net`,
      "-p", "127.0.0.1::4096", "-v", `${this.name}-data:/engine/data`, ...(claude ? ["-v", `${claude.volume}:/home/clot`] : []), "--memory", this.o.memory ?? ENGINE_MEMORY,
      // A scripted model of the tests is on the host; the engine itself has no use for it.
      ...(this.o.providers ? ["--add-host", "host.docker.internal:host-gateway"] : []),
      ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      this.o.image ?? ENGINE_IMAGE,
    ]);
  }

  /** Writes files under /engine of the container. */
  async put(files: Record<string, string>): Promise<void> {
    const at = mkdtempSync(path.join(tmpdir(), "clots-engine-"));
    try {
      for (const [name, content] of Object.entries(files)) {
        const target = path.resolve(at, name);
        if (!target.startsWith(at + path.sep)) throw new Error("a file name leads out of the engine's folder");
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content);
      }
      await run("docker", ["cp", `${at}/.`, `${this.name}:/engine/`]);
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  }

  /** Puts a session folder in place whole, in the stead of the one before, and has OpenCode load it anew. No turn runs in it meanwhile. */
  async writeFolder(folder: string, files: Record<string, string>): Promise<void> {
    if (!/^\/engine\/(clots\/[a-z0-9-]+\/(main|workers)|reviews)$/.test(folder)) throw new Error(`not a session folder: ${folder}`);
    if (Object.keys(files).some((name) => name.startsWith("/") || name.split(/[\\/]/).some((part) => part === "" || part === "." || part === ".."))) throw new Error("a file name leads out of the session folder");
    const made = `${folder}.new`;
    const inside = (script: string) => run("docker", ["exec", "-u", "0", this.name, "sh", "-ec", script, "sh", folder]);
    await inside('rm -rf "$1.new" "$1.old"; mkdir -p "$1.new"');
    await this.put(Object.fromEntries(Object.entries(files).map(([name, text]) => [`${made.slice("/engine/".length)}/${name}`, text])));
    // Root's: the engine's own user reads it and nothing writes it.
    await inside('chown -R 0:0 "$1.new"; chmod -R a+rX,go-w "$1.new"; if [ -e "$1" ]; then mv "$1" "$1.old"; fi; mv "$1.new" "$1"; rm -rf "$1.old"');
    this.forget(folder);
    if (this.engine) await engineApi(this.engine, "DELETE", "/api/debug/location", { folder }).catch(() => undefined);
  }

  /** The API answers, only with the password, and the plugin is there and refuses. */
  private async verify(engine: Engine): Promise<void> {
    const end = Date.now() + (this.o.upMs ?? 60_000);
    while (!(await engineApi(engine, "GET", "/api/info", { ms: 5_000 }).then(() => true, () => false))) {
      if (this.stopped) throw new Error("the engine was stopped");
      if (!(await this.inspect())?.running) throw new Error(`the container ended: ${await this.lastWords()}`);
      if (Date.now() > end) throw new Error("the API does not answer");
      await wait(250);
    }
    for (const at of ["/api/session", "/api/event"]) {
      for (const headers of [{}, engineHeaders("wrong")] as Record<string, string>[]) {
        const response = await fetch(new URL(at, engine.url), { headers, signal: AbortSignal.timeout(5_000) });
        void response.body?.cancel();
        if (response.status !== 401) throw new Error(`${at} answered ${response.status} without the password`);
      }
    }
    this.folders.clear();
    this.engine = engine;
    this.bridge.open();
    try {
      this.bootId = (await this.ready(PROBE_FOLDER)).bootId;
    } catch (error) {
      this.engine = undefined;
      throw error;
    }
  }

  private async check(folder: string, specs: ToolSpec[]): Promise<Hello> {
    const engine = this.engine;
    if (!engine) throw new Error("the engine is not running");
    const version = this.o.version ?? pluginVersion();
    const end = Date.now() + (this.o.upMs ?? 60_000);
    // A folder's plugin loads when the folder is first used.
    const load = engineApi(engine, "GET", "/api/agent", { folder }).catch(() => undefined);
    const ask = async () => helloSchema.parse(await this.bridge.ask(folder, "hello", { startId: engine.startId }, 5_000));
    let hello: Hello;
    for (;;) {
      if (this.engine !== engine || this.stopped) throw new Error("the engine went down");
      try {
        hello = await ask();
        // The folder is still putting its tools together.
        if (hello.replaced.length > 0 || Date.now() > end) break;
        await wait(200);
      } catch (error) {
        if (Date.now() > end) throw new Error(`the plugin check failed: ${message(error)}`);
        await wait(200);
      }
    }
    await load;
    const wrong =
      hello.version !== version
        ? `its version is ${hello.version}, not ${version}: run \`pnpm run image\``
        : hello.startId !== engine.startId
          ? "it is of another start"
          : hello.probe !== PROBE_REFUSAL
            ? `a test call was answered "${hello.probe.slice(0, 200)}"`
            : hello.replaced.join() !== REPLACED_TOOLS.join()
              ? `it replaced ${hello.replaced.join(", ") || "nothing"}`
              : undefined;
    if (wrong) throw new Error(`the plugin check failed: ${wrong}`);
    if (specs.length === 0) return hello;
    await this.bridge.ask(folder, "tools", { specs });
    return ask();
  }

  private watch(engine: Engine): void {
    let failed = 0;
    const every = this.o.probeMs ?? 10_000;
    const probe = async () => {
      const mine = () => this.engine === engine && !this.stopped;
      if (!mine()) return;
      // Docker may fail to answer while the engine does.
      const alive = await this.inspect().then((found) => found?.running === true, () => true);
      const hello = alive ? await this.bridge.ask(PROBE_FOLDER, "hello", { startId: engine.startId }, every).then((value) => helloSchema.parse(value)).catch(() => undefined) : undefined;
      if (!mine()) return;
      failed = hello ? 0 : failed + 1;
      // Another process in the same container: somebody restarted it, and every turn in it is gone.
      const other = hello !== undefined && hello.bootId !== this.bootId;
      if (!alive || other || failed >= 3) return this.wentDown(!alive ? "its container ended" : other ? "it was restarted" : "it stopped answering");
      this.watching = setTimeout(() => void probe(), failed > 0 ? 1_000 : every);
    };
    this.watching = setTimeout(() => void probe(), every);
  }

  private wentDown(reason: string): void {
    if (this.engine === undefined || this.stopped) return;
    this.log(`down: ${reason}`);
    clearTimeout(this.watching);
    this.engine = undefined;
    this.folders.clear();
    this.o.onState?.("restarting", reason);
    this.starting = this.keepTrying(false);
    this.starting.catch(() => undefined);
    for (const cb of this.down) cb();
  }
}
