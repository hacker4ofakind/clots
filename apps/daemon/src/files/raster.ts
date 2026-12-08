import { sniffRaster } from "../clapboards/img-proxy.js";

/** The most a picture named by an `Image` container path may be. */
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/**
 * The type of a picture the daemon will show inline, from its first bytes (a name or extension is never trusted): PNG, JPEG, WebP or
 * GIF. SVG, which can carry script, and everything else is undefined.
 */
export function sniffInlineImage(bytes: Buffer): string | undefined {
  const type = sniffRaster(bytes);
  return type !== undefined && INLINE_TYPES.has(type) ? type : undefined;
}
