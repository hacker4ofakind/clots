import { sniffInlineImage } from "../../files/raster.js";
import type { FileStore } from "../../files/store.js";
import { ApiError, RawResult, type UiApi } from "../server.js";

export interface FileRouteDeps {
  files: FileStore;
  /** The Clots' names: a file of any other Clot is not served. */
  names: () => string[];
}

/** A file name as a `Content-Disposition` filename: no quotes, slashes or control characters, and the UTF-8 form for the rest. */
export function dispositionOf(name: string): string {
  const plain = name.replace(/[\u0000-\u001f\u007f"\/;]/g, "_");
  const ascii = plain.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(plain)}`;
}

/**
 * The download of a file a Clot handed over: always an attachment, so it is never run or shown as a page. The one exception is
 * `?inline=1`, for a picture an `Image` names: it is served inline only when its own bytes say PNG, JPEG, WebP or GIF (the type is the
 * one the daemon sniffed, never the name's), and with `nosniff`; anything else is not found there.
 */
export function registerFileRoutes(api: UiApi, d: FileRouteDeps): void {
  api.route("GET", "/files/:id", (req) => {
    const row = d.files.get(req.params.id!);
    if (!row || !d.names().includes(row.clot)) throw new ApiError(404, "That file could not be found.");
    const bytes = d.files.read(row);
    if (!bytes) throw new ApiError(404, "That file could not be found.");
    if (req.query.get("inline") === "1") {
      const type = sniffInlineImage(bytes);
      if (!type) throw new ApiError(404, "That picture could not be found.");
      return new RawResult(type, bytes, 200, { "content-disposition": "inline", "cache-control": "private, max-age=31536000, immutable" });
    }
    return new RawResult(row.mime, bytes, 200, { "content-disposition": dispositionOf(row.name), "cache-control": "private, max-age=31536000, immutable" });
  });
}
