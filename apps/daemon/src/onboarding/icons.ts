import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { icoToPng, looksLikeIco } from "./ico.js";

/** Stored icons are never larger than this on a side. */
const SIZE = 256;
const MAX_BYTES = 2 * 1024 * 1024;

export class IconError extends Error {}

export const UNREADABLE = "That file isn't an image Clots can use. Use an SVG, PNG, JPG, WebP or ICO.";

/** What an upload really is, from its first bytes (never from its name or the type the browser gave). */
export function sniff(data: Buffer): "png" | "jpeg" | "webp" | "svg" | "ico" | undefined {
  if (data.length > 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "jpeg";
  if (data.length > 12 && data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (looksLikeIco(data)) return "ico";
  // An SVG may start with a byte order mark, an XML declaration, comments and a doctype before its root element.
  const head = data.subarray(0, 2048).toString("utf8").replace(/^﻿/, "").trimStart().toLowerCase();
  if (head.startsWith("<svg") || ((head.startsWith("<?xml") || head.startsWith("<!--") || head.startsWith("<!doctype svg")) && /<svg[\s>]/.test(head))) return "svg";
  return undefined;
}

/**
 * An SVG made safe to draw: no scripts, no embedded pages, no event handlers, no style imports, and no reference to anything
 * outside the file (only `#id` links and small embedded PNG, JPEG or WebP pictures stay). An image is only ever stored as the
 * PNG drawn from it, so this is a second wall, not the first. Throws an IconError for markup that declares entities.
 */
export function sanitiseSvg(svg: string): string {
  if (/<!ENTITY/i.test(svg)) throw new IconError(UNREADABLE);
  return svg
    .replace(/<!DOCTYPE[^>]*>/gi, "")
    .replace(/<(script|foreignObject|iframe|object|embed|animate|set)\b[\s\S]*?(<\/\1\s*>|\/>)/gi, "")
    .replace(/<\/?(script|foreignObject|iframe|object|embed)\b[^>]*>/gi, "")
    .replace(/\s(?:on[a-z]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s((?:xlink:)?href)\s*=\s*("([^"]*)"|'([^']*)')/gi, (all, _name, _quoted, double: string | undefined, single: string | undefined) => {
      const value = (double ?? single ?? "").trim();
      return value.startsWith("#") || /^data:image\/(png|jpe?g|webp);base64,[a-z0-9+/=\s]+$/i.test(value) ? all : "";
    })
    .replace(/@import[^;]*;?/gi, "")
    .replace(/url\(\s*(?!['"]?#)[^)]*\)/gi, "none");
}

/**
 * The bytes inside a data URL, whichever way the browser wrote them: base64 (what a file read gives, SVG included) or percent
 * encoded text. Throws an IconError when it is not a data URL at all.
 */
export function bytesOfDataUrl(dataUrl: string): Buffer {
  const match = /^data:[^,]*?(;base64)?,([\s\S]*)$/i.exec(dataUrl);
  if (!match) throw new IconError(UNREADABLE);
  try {
    return match[1] ? Buffer.from(match[2]!, "base64") : Buffer.from(decodeURIComponent(match[2]!), "utf8");
  } catch {
    throw new IconError(UNREADABLE);
  }
}

type Pixels = { data: Buffer; width: number; height: number };

/**
 * The colours an image is made of: its opaque pixels grouped by colour (each channel in steps of 32), keeping the groups
 * with at least 3% of them. A two-colour image has two.
 */
export function colourClusters(pixels: Pixels): { r: number; g: number; b: number }[] {
  const groups = new Map<number, { n: number; r: number; g: number; b: number }>();
  let opaque = 0;
  for (let i = 0; i < pixels.data.length; i += 4) {
    if (pixels.data[i + 3]! < 128) continue;
    opaque += 1;
    const [r, g, b] = [pixels.data[i]!, pixels.data[i + 1]!, pixels.data[i + 2]!];
    const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
    const group = groups.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    group.n += 1;
    group.r += r;
    group.g += g;
    group.b += b;
    groups.set(key, group);
  }
  return [...groups.values()].filter((g) => g.n >= opaque * 0.03).map((g) => ({ r: Math.round(g.r / g.n), g: Math.round(g.g / g.n), b: Math.round(g.b / g.n) }));
}

/** The swapped variant: two colours are swapped for each other; anything else is inverted. */
export function swappedVariant(pixels: Pixels): Buffer {
  const clusters = colourClusters(pixels);
  const out = Buffer.from(pixels.data);
  const distance = (c: { r: number; g: number; b: number }, i: number) => (c.r - out[i]!) ** 2 + (c.g - out[i + 1]!) ** 2 + (c.b - out[i + 2]!) ** 2;
  for (let i = 0; i < out.length; i += 4) {
    if (out[i + 3]! === 0) continue;
    if (clusters.length === 2) {
      const [a, b] = clusters as [(typeof clusters)[0], (typeof clusters)[0]];
      const to = distance(a, i) <= distance(b, i) ? b : a;
      out[i] = to.r;
      out[i + 1] = to.g;
      out[i + 2] = to.b;
    } else {
      out[i] = 255 - out[i]!;
      out[i + 1] = 255 - out[i + 1]!;
      out[i + 2] = 255 - out[i + 2]!;
    }
  }
  return out;
}

export type Theme = "light" | "dark";

/** How bright the rail is in each theme (relative luminance, 0 to 1): the colours of `--background` and `--card` in the web app. */
const SURFACE: Record<Theme, number> = { light: 0.95, dark: 0.012 };

const luminance = (r: number, g: number, b: number): number => {
  const of = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * of(r) + 0.7152 * of(g) + 0.0722 * of(b);
};

/** The share of an image's opaque pixels that stand out from a theme's surface. */
export function visibleShare(pixels: Pixels, theme: Theme): number {
  let opaque = 0;
  let seen = 0;
  for (let i = 0; i < pixels.data.length; i += 4) {
    if (pixels.data[i + 3]! < 128) continue;
    opaque += 1;
    const [a, b] = [luminance(pixels.data[i]!, pixels.data[i + 1]!, pixels.data[i + 2]!), SURFACE[theme]];
    if ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 2) seen += 1;
  }
  return opaque === 0 ? 1 : seen / opaque;
}

/** Whether an icon is shown swapped in a theme: most of it would not be seen there as it is, and its colours can be swapped without looking wrong (two of them, or greys). */
export function swapsIn(pixels: Pixels, theme: Theme): boolean {
  const share = visibleShare(pixels, theme);
  if (share >= 0.5) return false;
  const clusters = colourClusters(pixels);
  const grey = clusters.every(({ r, g, b }) => Math.max(r, g, b) - Math.min(r, g, b) < 40);
  return (clusters.length === 2 || grey) && visibleShare({ ...pixels, data: swappedVariant(pixels) }, theme) > share;
}

export interface ProcessedIcon {
  normal: Buffer;
  swapped: Buffer;
}

/** Checks an upload and makes the stored icon and its swapped variant, as PNGs. An SVG is drawn to pixels first, so no markup is ever stored or served. */
export async function processIcon(data: Buffer): Promise<ProcessedIcon> {
  if (data.length > MAX_BYTES) throw new IconError("That image is too large. An icon can be up to 2 MB.");
  const kind = sniff(data);
  if (kind === undefined) throw new IconError(UNREADABLE);
  try {
    let source: Buffer = data;
    let density = 72;
    if (kind === "ico") source = await icoToPng(data);
    if (kind === "svg") {
      // Drawn big enough to stay sharp when it is scaled to the icon size, whatever size the file says it is.
      source = Buffer.from(sanitiseSvg(data.toString("utf8").replace(/^﻿/, "")), "utf8");
      const meta = await sharp(source, { density: 72, limitInputPixels: false }).metadata();
      density = Math.min(2400, Math.max(1, Math.round((72 * 512) / Math.max(meta.width ?? 1, meta.height ?? 1, 1))));
    }
    const image = sharp(source, { density, limitInputPixels: 40_000_000 }).rotate().resize(SIZE, SIZE, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).ensureAlpha();
    const { data: raw, info } = await image.raw().toBuffer({ resolveWithObject: true });
    const pixels = { data: raw, width: info.width, height: info.height };
    const toPng = (buf: Buffer) => sharp(buf, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer();
    return { normal: await toPng(raw), swapped: await toPng(swappedVariant(pixels)) };
  } catch (error) {
    if (error instanceof IconError) throw error;
    throw new IconError(UNREADABLE);
  }
}

/** Where uploaded icons are kept. */
export class IconStore {
  /** Which theme shows which icon swapped, once looked at: a stored icon never changes. */
  private swaps = new Map<string, boolean>();

  constructor(private dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }
  async add(data: Buffer): Promise<string> {
    const icon = await processIcon(data);
    const id = randomBytes(8).toString("hex");
    fs.writeFileSync(path.join(this.dir, `${id}.png`), icon.normal);
    fs.writeFileSync(path.join(this.dir, `${id}.active.png`), icon.swapped);
    return id;
  }
  /** An icon as a theme shows it. */
  async read(id: string, theme: Theme): Promise<Buffer | undefined> {
    if (!/^[a-f0-9]{16}$/.test(id)) return undefined;
    const file = path.join(this.dir, `${id}.png`);
    const swapped = path.join(this.dir, `${id}.active.png`);
    if (!fs.existsSync(file)) return undefined;
    const normal = fs.readFileSync(file);
    const key = `${id} ${theme}`;
    if (!this.swaps.has(key)) {
      const { data, info } = await sharp(normal).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      this.swaps.set(key, swapsIn({ data, width: info.width, height: info.height }, theme));
    }
    return this.swaps.get(key) && fs.existsSync(swapped) ? fs.readFileSync(swapped) : normal;
  }
}
