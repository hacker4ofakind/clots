import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { containerName } from "../agent/container.js";
import { FileStore, MAX_FILE_BYTES, type FileRow } from "./store.js";

const run = promisify(execFile);

const HOME = "/home/clot";

/** The longest a copy out of the container may take. */
const READ_TIMEOUT_MS = 120_000;

/** Where a Clot's logins and credentials live: never handed over. */
const REFUSED_PREFIXES = [`${HOME}/.claude`, `${HOME}/.config/gh`, `${HOME}/.ssh`, `${HOME}/.gnupg`, `${HOME}/.aws`, `${HOME}/.netrc`, `${HOME}/.git-credentials`, `${HOME}/.npmrc`, "/proc", "/sys", "/dev", "/run/secrets", "/etc/shadow"];

/** What the daemon asks of a Clot's container: three small reads, behind an interface so tests need no Docker. */
export interface ContainerFs {
  /** The path with symlinks resolved; undefined when nothing is there (with `missingOk`, a path that does not exist yet resolves as far as it does). */
  realpath(clot: string, p: string, missingOk?: boolean): Promise<string | undefined>;
  stat(clot: string, p: string): Promise<{ type: "file" | "directory" | "other"; size: number } | undefined>;
  /** The file's bytes. Throws when it is longer than `max`. */
  read(clot: string, p: string, max: number): Promise<Buffer>;
}

export const dockerFs: ContainerFs = {
  async realpath(clot, p, missingOk = false) {
    try {
      const { stdout } = await run("docker", ["exec", containerName(clot), "realpath", missingOk ? "-m" : "-e", "--", p], { timeout: 10_000 });
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  },
  async stat(clot, p) {
    try {
      const { stdout } = await run("docker", ["exec", containerName(clot), "stat", "-c", "%F|%s", "--", p], { timeout: 10_000 });
      const [kind, size] = stdout.trim().split("|");
      return { type: kind === "regular file" || kind === "regular empty file" ? "file" : kind === "directory" ? "directory" : "other", size: Number(size) };
    } catch {
      return undefined;
    }
  },
  read(clot, p, max) {
    return new Promise((resolve, reject) => {
      const child = spawn("docker", ["exec", containerName(clot), "cat", "--", p], { stdio: ["ignore", "pipe", "ignore"] });
      // A file replaced by a pipe that never ends must not hold the publish for ever.
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("timed out"));
      }, READ_TIMEOUT_MS);
      const chunks: Buffer[] = [];
      let total = 0;
      child.stdout.on("data", (c: Buffer) => {
        total += c.length;
        if (total > max) {
          child.kill();
          reject(new Error("too large"));
        } else chunks.push(c);
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => (clearTimeout(timer), code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`cat exited ${code}`))));
    });
  },
};

/** `~/x` as the container sees it; anything not absolute after that is refused. */
export function expandHome(p: string): string {
  return p === "~" ? HOME : p.startsWith("~/") ? `${HOME}/${p.slice(2)}` : p;
}

export type Snapshot = { ok: true; row: FileRow } | { ok: false; reason: string };

/** The path as a Clot would name it, in a message to it. */
const shown = (p: string) => (p.startsWith(`${HOME}/`) ? `~/${p.slice(HOME.length + 1)}` : p);

/**
 * Copies one file a widget names out of the container into the store (spec 5.1): a regular file of at most 100 MB, not under a
 * login or credentials folder. The path is resolved inside the container first, so a symlink out of an allowed place is seen for what
 * it points at. A refusal is a sentence the Clot is sent, like a lint error.
 */
export async function snapshotFile(o: { clot: string; path: string; fs: ContainerFs; store: FileStore; label?: string }): Promise<Snapshot> {
  const asked = expandHome(o.path);
  if (!asked.startsWith("/") || asked.split("/").includes("..")) return { ok: false, reason: `\`${o.path}\` is not a path in your container: write it as \`~/…\` or an absolute path, with no \`..\`.` };
  const real = await o.fs.realpath(o.clot, asked);
  if (real === undefined) return { ok: false, reason: `There is no file at \`${o.path}\`. Check the path (and that the file is written) before naming it.` };
  const normal = path.posix.normalize(real);
  if (REFUSED_PREFIXES.some((prefix) => normal === prefix || normal.startsWith(`${prefix}/`))) return { ok: false, reason: `\`${o.path}\` is where your login and credentials are kept; it cannot be handed over.` };
  const info = await o.fs.stat(o.clot, normal);
  if (info === undefined) return { ok: false, reason: `There is no file at \`${o.path}\`.` };
  if (info.type === "directory") return { ok: false, reason: `\`${o.path}\` is a folder, not a file. Zip it or name a file inside it.` };
  if (info.type !== "file") return { ok: false, reason: `\`${o.path}\` is not a regular file.` };
  if (info.size > MAX_FILE_BYTES) return { ok: false, reason: `\`${shown(normal)}\` is ${Math.ceil(info.size / 1024 / 1024)} MB; at most 100 MB can be handed over.` };
  let bytes: Buffer;
  try {
    bytes = await o.fs.read(o.clot, normal, MAX_FILE_BYTES);
  } catch {
    return { ok: false, reason: `\`${o.path}\` could not be read (it may have changed or grown past 100 MB).` };
  }
  // The file was checked by its path and read by it again: if the path now leads somewhere else, or the bytes are not what was checked, it changed in between.
  const after = await o.fs.realpath(o.clot, asked);
  if (after !== real || bytes.length !== info.size) return { ok: false, reason: `\`${o.path}\` changed while it was being copied. Wait until it is finished, then try again.` };
  return { ok: true, row: o.store.put(o.clot, path.posix.basename(normal), bytes) };
}
