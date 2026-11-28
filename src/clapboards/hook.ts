import path from "node:path";
import { validSlug } from "./store.js";

export const CLAPBOARD_DIR = "/home/clot/clapboards";

/** The tools that write a file; a Clapboard saved with any of them is ingested. (NotebookEdit is a worker's: a main session's lock removes it.) */
export const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** The file path a write tool was given. */
export function writtenPath(toolName: string, input: unknown): string | undefined {
  if (!WRITE_TOOLS.has(toolName) || typeof input !== "object" || input === null) return undefined;
  const o = input as { file_path?: unknown; notebook_path?: unknown };
  const p = toolName === "NotebookEdit" ? o.notebook_path : o.file_path;
  return typeof p === "string" ? p : undefined;
}

/** `~/clapboards/x.clap` as an absolute path; anything else as it is. */
const expand = (p: string): string => (p.startsWith("~/") ? `/home/clot/${p.slice(2)}` : p);

/** The slug of `/home/clot/clapboards/<slug>.clap`, written plainly (no `..`, nothing normalised into place), or undefined. */
export function clapboardSlugOf(filePath: unknown): string | undefined {
  if (typeof filePath !== "string") return undefined;
  const p = expand(filePath);
  if (!p.startsWith("/") || p.split("/").includes("..") || path.posix.normalize(p) !== p) return undefined;
  const m = new RegExp(`^${CLAPBOARD_DIR}/([a-z0-9-]{1,48})\\.clap$`).exec(p);
  return m && validSlug(m[1]!) ? m[1] : undefined;
}

/** Whether a file is one a locked main session may write for a Clapboard: its `<slug>.clap`, or a picture in `assets/`. */
export function isClapboardFile(filePath: unknown): boolean {
  if (typeof filePath !== "string") return false;
  const p = expand(filePath);
  if (!p.startsWith("/") || p.split("/").includes("..") || path.posix.normalize(p) !== p) return false;
  return clapboardSlugOf(p) !== undefined || new RegExp(`^${CLAPBOARD_DIR}/assets/[A-Za-z0-9._-]{1,100}$`).test(p);
}

/** Where a picture of a Clapboard's `assets/` is, for an `Image src=assets/x.png`. */
export function assetPath(file: string): string | undefined {
  return /^[A-Za-z0-9._-]{1,100}$/.test(file) && file !== "." && file !== ".." ? `${CLAPBOARD_DIR}/assets/${file}` : undefined;
}
