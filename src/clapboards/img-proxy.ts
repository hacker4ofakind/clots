import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BlockedError, safeFetch, type SafeFetchOptions, type SafeResponse } from "../net/safe-fetch.js";

/** The most a proxied image may be. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** How long a fetched image is served from the cache. */
export const CACHE_MS = 24 * 3600 * 1000;
/** The cache's size: past this, the least recently used go. */
export const CACHE_LIMIT_BYTES = 200 * 1024 * 1024;

/** The raster type a file's first bytes say it is, or undefined. SVG is never one: it can carry script. */
export function sniffRaster(b: Buffer): string | undefined {
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 6 && ["GIF87a", "GIF89a"].includes(b.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (b.length > 12 && b.subarray(4, 8).toString("latin1") === "ftyp" && ["avif", "avis"].includes(b.subarray(8, 12).toString("latin1"))) return "image/avif";
  return undefined;
}

/** Why an image could not be given; the message is safe to show the user. */
export class ImageRefused extends Error {}

export interface ImgProxyDeps {
  dir: string;
  now?: () => number;
  /** Replaces the network, for tests. */
  fetch?: (url: string, o: SafeFetchOptions) => Promise<SafeResponse>;
  lookup?: SafeFetchOptions["lookup"];
  /** Where a fetch that failed for a reason other than a refusal is written (the user only sees "could not be loaded"). */
  log?: (text: string) => void;
}

/**
 * The only way a widget's `Image` reaches the network (spec 7): the daemon fetches it, so the browser never calls out. https only,
 * answers that are `image/*` and really a PNG, JPEG, GIF, WebP or AVIF, at most 10 MB, private, loopback and link-local addresses
 * refused (after DNS, connecting to the address that was checked), redirects checked again. Results are cached by URL for a day, and
 * the cache keeps to 200 MB by dropping what was used least recently.
 */
export class ImgProxy {
  constructor(private d: ImgProxyDeps) {}

  private get now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private key(url: string): string {
    return createHash("sha256").update(url).digest("hex");
  }

  async get(url: string): Promise<{ type: string; body: Buffer }> {
    if (url.length > 2000 || !/^https:\/\//i.test(url)) throw new ImageRefused("Only https images can be shown.");
    const key = this.key(url);
    const file = path.join(this.d.dir, key);
    try {
      const meta = JSON.parse(fs.readFileSync(`${file}.json`, "utf8")) as { type: string; at: number };
      if (this.now - meta.at < CACHE_MS) {
        const body = fs.readFileSync(file);
        // Used just now, so it is the last to go.
        const t = new Date();
        fs.utimesSync(file, t, t);
        return { type: meta.type, body };
      }
    } catch {
      // Not cached, or not readable: fetch it.
    }
    let res: SafeResponse;
    try {
      res = await (this.d.fetch ?? safeFetch)(url, { httpsOnly: true, maxBytes: MAX_IMAGE_BYTES + 1, timeoutMs: 10_000, maxRedirects: 3, lookup: this.d.lookup, headers: { accept: "image/png,image/jpeg,image/gif,image/webp,image/avif" } });
    } catch (error) {
      if (error instanceof BlockedError) throw new ImageRefused("That address cannot be used for an image.");
      this.d.log?.(`[img] ${new URL(url).host} could not be fetched: ${error instanceof Error ? error.message : String(error)}`);
      throw new ImageRefused("That image could not be loaded.");
    }
    if (res.status !== 200) this.d.log?.(`[img] ${new URL(url).host} answered ${res.status}`);
    if (res.status !== 200) throw new ImageRefused("That image could not be loaded.");
    if (res.truncated || res.body.length > MAX_IMAGE_BYTES) throw new ImageRefused("That image is larger than 10 MB.");
    if (!/^image\//i.test(res.headers["content-type"] ?? "")) throw new ImageRefused("That address is not an image.");
    const type = sniffRaster(res.body);
    if (!type) throw new ImageRefused("Only PNG, JPEG, GIF, WebP and AVIF images can be shown.");
    fs.mkdirSync(this.d.dir, { recursive: true });
    fs.writeFileSync(file, res.body);
    fs.writeFileSync(`${file}.json`, JSON.stringify({ type, at: this.now }));
    this.evict();
    return { type, body: res.body };
  }

  /** Drops the least recently used images until the cache fits. */
  private evict(): void {
    let entries: { file: string; size: number; used: number }[];
    try {
      entries = fs
        .readdirSync(this.d.dir)
        .filter((f) => !f.endsWith(".json"))
        .map((f) => {
          const s = fs.statSync(path.join(this.d.dir, f));
          return { file: f, size: s.size, used: s.mtimeMs };
        });
    } catch {
      return;
    }
    let total = entries.reduce((n, e) => n + e.size, 0);
    for (const e of entries.sort((a, b) => a.used - b.used)) {
      if (total <= CACHE_LIMIT_BYTES) break;
      fs.rmSync(path.join(this.d.dir, e.file), { force: true });
      fs.rmSync(path.join(this.d.dir, `${e.file}.json`), { force: true });
      total -= e.size;
    }
  }
}
