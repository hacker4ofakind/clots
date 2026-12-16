import { spawn } from "node:child_process";
import { memoryFolderName } from "@clots/ui-api-schemas";
import { containerName, MEMORY_ROOT } from "./container.js";

/**
 * A Clot's memory folder. It is a volume of its own, owned by root, so the Clot's sessions (which run as `clot`) read it
 * and cannot change it: not the files, not the folder, and no folder above it. Only the daemon writes it, as root.
 */
export { MEMORY_ROOT };

/** Where Claude Code is told to keep a session's auto memory: one folder for a Clot, whatever directory a turn starts in. */
export const memoryDir = (): string => MEMORY_ROOT;

/** Where memory was before the daemon owned it: in the home volume, under the directory a session started in. */
export function legacyMemoryDir(cwd: string): string {
  return `/home/clot/.claude/projects/${memoryFolderName(cwd)}/memory`;
}

/** A memory's file name: a plain markdown file directly in the folder. */
const MEMORY_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}\.md$/;

export function isMemoryName(name: string): boolean {
  return MEMORY_NAME.test(name) && name.toLowerCase() !== "memory.md";
}

/** A Clot's memory folder: every memory file and the index. */
export interface FolderState {
  /** File name to text, for every memory in the folder. `MEMORY.md` is the index, not one of them. */
  files: Map<string, string>;
  /** `MEMORY.md`, or null when there is none. */
  index: string | null;
}

/** Files to write and remove in one Clot's memory folder, and its new index when that changes. */
export interface FolderChange {
  put: Record<string, string>;
  remove: string[];
  index?: string;
}

export interface MemoryFolders {
  /** Reads a Clot's memories and index. Undefined when the folder does not exist; throws when it cannot be read. */
  read(clot: string): Promise<FolderState | undefined>;
  /** Writes, removes and re-indexes in one step. Throws when it fails; a write given up on never lands after a later one. */
  write(clot: string, change: FolderChange): Promise<void>;
}

/**
 * Runs as root in the container, under `flock` on the folder, with its request on stdin. It touches nothing unless the folder
 * and everything above it is a real folder of root's that no one else can write, and no file in it is a link.
 */
export const FOLDER_SCRIPT = `const fs = require("node:fs");
const path = require("node:path");
const dir = process.argv[1];
const request = JSON.parse(fs.readFileSync(0, "utf8"));
const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}\\.md$/;
const fail = (why) => { process.stderr.write(why); process.exit(3); };
for (let p = dir; ; p = path.dirname(p)) {
  const s = fs.lstatSync(p);
  if (!s.isDirectory() || s.uid !== 0 || (s.mode & 0o022) !== 0) fail("unsafe folder " + p);
  if (p === "/") break;
}
const at = (name) => { if (!NAME.test(name)) fail("not a memory name " + name); return path.join(dir, name); };
const plain = (file) => {
  let s;
  try { s = fs.lstatSync(file); } catch (e) { if (e.code === "ENOENT") return false; throw e; }
  if (!s.isFile() || s.nlink !== 1) fail("linked entry " + file);
  return true;
};
const marker = path.join(dir, ".epoch");
const stored = plain(marker) ? Number(fs.readFileSync(marker, "utf8")) : 0;
if (request.op === "read") {
  const files = {};
  let index = null;
  for (const name of fs.readdirSync(dir)) {
    if (!NAME.test(name)) continue;
    const file = path.join(dir, name);
    plain(file);
    const data = fs.readFileSync(file).toString("base64");
    if (name === "MEMORY.md") index = data; else files[name] = data;
  }
  process.stdout.write(JSON.stringify({ files, index, epoch: stored }));
} else {
  if (!(request.epoch > stored)) fail("fenced: a later write has happened");
  // Every name and every file it would touch is looked at before anything is changed.
  for (const name of [...Object.keys(request.put), ...request.remove, ...(request.index === null ? [] : ["MEMORY.md"])]) plain(at(name));
  const put = (name, text) => {
    const file = at(name);
    plain(file);
    const tmp = path.join(dir, "." + name + ".tmp");
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, Buffer.from(text, "base64"), { flag: "wx", mode: 0o644 });
    fs.chmodSync(tmp, 0o644);
    fs.renameSync(tmp, file);
  };
  fs.writeFileSync(marker, String(request.epoch));
  for (const [name, text] of Object.entries(request.put)) put(name, text);
  for (const name of request.remove) { const file = at(name); if (plain(file)) fs.rmSync(file); }
  if (request.index !== null) put("MEMORY.md", request.index);
}`;

/**
 * Runs as root once, to bring a Clot's memory from where it was in its home volume into its folder. Each folder on the way is
 * opened in the one before it and never through a link, so nothing a session planted can lead the read elsewhere; a linked
 * or odd entry is left behind and named. What the new folder already holds stays. Prints what was left behind.
 */
export const MIGRATE_SCRIPT = `const fs = require("node:fs");
const path = require("node:path");
const [dir, from] = process.argv.slice(1);
const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants;
const marker = path.join(dir, ".migrated");
const skipped = [];
const done = () => { fs.writeFileSync(marker, ""); process.stdout.write(JSON.stringify(skipped)); process.exit(0); };
if (fs.existsSync(marker)) { process.stdout.write("[]"); process.exit(0); }
let at = fs.openSync("/", O_RDONLY | O_DIRECTORY);
for (const part of from.split("/").filter(Boolean)) {
  try {
    at = fs.openSync("/proc/self/fd/" + at + "/" + part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (error) {
    if (error.code === "ENOENT") done();
    skipped.push(part + " (not a real folder)");
    done();
  }
}
const here = "/proc/self/fd/" + at;
for (const name of fs.readdirSync(here)) {
  if (!name.endsWith(".md")) continue;
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}\\.md$/.test(name)) { skipped.push(name); continue; }
  let file;
  try {
    file = fs.openSync(here + "/" + name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    skipped.push(name);
    continue;
  }
  const s = fs.fstatSync(file);
  if (!s.isFile() || s.nlink !== 1) { skipped.push(name); fs.closeSync(file); continue; }
  const target = path.join(dir, name);
  if (!fs.existsSync(target)) {
    fs.writeFileSync(target, fs.readFileSync(file), { flag: "wx", mode: 0o644 });
    fs.chmodSync(target, 0o644);
  }
  fs.closeSync(file);
}
done();`;

const encode = (text: string) => Buffer.from(text, "utf8").toString("base64");
const decode = (data: string) => Buffer.from(data, "base64").toString("utf8");

/** What FOLDER_SCRIPT reads on stdin for a write. Refuses a name that is not a memory's. */
export function writeRequest(change: FolderChange, epoch: number): string {
  for (const name of [...Object.keys(change.put), ...change.remove]) if (!isMemoryName(name)) throw new Error(`not a memory name: ${name}`);
  return JSON.stringify({ op: "write", epoch, put: Object.fromEntries(Object.entries(change.put).map(([name, text]) => [name, encode(text)])), remove: change.remove, index: change.index === undefined ? null : encode(change.index) });
}

/** Reads what FOLDER_SCRIPT printed for a read. */
export function parseRead(out: string): FolderState {
  const data = JSON.parse(out) as { files: Record<string, string>; index: string | null };
  return { files: new Map(Object.entries(data.files).filter(([name]) => isMemoryName(name)).map(([name, text]) => [name, decode(text)])), index: data.index === null ? null : decode(data.index) };
}

/** How long a `docker exec` on a memory folder gets: an unavailable container fails instead of holding what waits on it. */
const DOCKER_TIMEOUT_MS = 30_000;
/** How long the script waits for the folder's lock, less than the above. */
const LOCK_WAIT_SECONDS = 20;

/** Runs a docker command with text on its stdin and gives back its output. Rejects when it exits with anything but 0, or takes too long. */
export function dockerWithInput(args: string[], input: string, timeoutMs = DOCKER_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"], timeout: timeoutMs });
    const stdout: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    // Docker exiting while the input is still being written breaks the pipe: the write fails, the daemon carries on.
    child.stdin.on("error", reject);
    child.on("close", (code, signal) => (code === 0 ? resolve(Buffer.concat(stdout).toString("utf8")) : reject(new Error(signal ? `docker did not answer within ${timeoutMs / 1000} s` : `docker exited with ${code}: ${stderr.trim().slice(0, 500)}`))));
    child.stdin.end(input);
  });
}

/** Each Clot's memory folder, in its container, through `docker exec` as root. */
export class DockerMemoryFolders implements MemoryFolders {
  private epoch = 0;

  /** nameOf gives a Clot's container. */
  constructor(private nameOf: (clot: string) => string = containerName) {}

  /** A number above every earlier one, across restarts too, by which a late write is refused. */
  private nextEpoch(): number {
    this.epoch = Math.max(this.epoch + 1, Date.now());
    return this.epoch;
  }

  private run(clot: string, input: string): Promise<string> {
    return dockerWithInput(["exec", "-i", "-u", "root", "-w", "/", this.nameOf(clot), "flock", "-w", String(LOCK_WAIT_SECONDS), MEMORY_ROOT, "node", "-e", FOLDER_SCRIPT, MEMORY_ROOT], input);
  }

  async read(clot: string): Promise<FolderState> {
    const out = await this.run(clot, JSON.stringify({ op: "read" }));
    // The next write is numbered above the last one the folder took, whatever this daemon's clock says.
    this.epoch = Math.max(this.epoch, (JSON.parse(out) as { epoch: number }).epoch);
    return parseRead(out);
  }

  async write(clot: string, change: FolderChange): Promise<void> {
    await this.run(clot, writeRequest(change, this.nextEpoch()));
  }

  /** Brings the memory from the home volume into the folder, once. Gives the names left behind as unsafe. */
  async migrate(clot: string, cwd: string): Promise<string[]> {
    const out = await dockerWithInput(["exec", "-u", "root", "-w", "/", this.nameOf(clot), "node", "-e", MIGRATE_SCRIPT, MEMORY_ROOT, legacyMemoryDir(cwd)], "", 120_000);
    return JSON.parse(out || "[]") as string[];
  }
}

/** One lock for each Clot's folder, held from reading it to recording what was done with it. Never taken while already held. */
export class FolderLocks {
  private chains = new Map<string, Promise<unknown>>();

  run<T>(clot: string, fn: () => Promise<T>): Promise<T> {
    const result = (this.chains.get(clot) ?? Promise.resolve()).then(fn);
    this.chains.set(clot, result.catch(() => undefined));
    return result;
  }
}
