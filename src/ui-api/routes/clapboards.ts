import { putClapboardStateSchema, type ClapboardState, type ClapboardSummary, type ClapboardView } from "@clots/ui-api-schemas";
import { ImageRefused, ImgProxy, sniffRaster, MAX_IMAGE_BYTES } from "../../clapboards/img-proxy.js";
import { assetPath } from "../../clapboards/hook.js";
import { validSlug } from "../../clapboards/store.js";
import type { ContainerFs } from "../../files/snapshot.js";
import type { Store } from "../../store.js";
import { ApiError, parseBody, RawResult, type UiApi } from "../server.js";

export interface ClapboardRouteDeps {
  store: Store;
  /** The Clots' names, which are the only ones a Clapboard or a file is served for. */
  names: () => string[];
  img: ImgProxy;
  fs: ContainerFs;
}

/** The routes behind the web app's Clapboard pane and page, the image proxy, and a Clapboard's pictures. */
export function registerClapboardRoutes(api: UiApi, d: ClapboardRouteDeps): void {
  const { store } = d;
  const known = (name: string): void => {
    if (!d.names().includes(name)) throw new ApiError(404, "That Clot could not be found.");
  };
  const found = (clot: string, slug: string) => {
    known(clot);
    const row = validSlug(slug) ? store.clapboards.get(clot, slug) : undefined;
    if (!row) throw new ApiError(404, "That Clapboard could not be found.");
    return row;
  };

  api.route("GET", "/img", async (req) => {
    const url = req.query.get("url") ?? "";
    try {
      const { type, body } = await d.img.get(url);
      return new RawResult(type, body, 200, { "cache-control": "private, max-age=86400" });
    } catch (error) {
      if (error instanceof ImageRefused) throw new ApiError(400, error.message);
      throw error;
    }
  });

  // Before the `:slug` routes: a picture of a Clapboard, from `~/clapboards/assets/` in the Clot's container.
  api.route("GET", "/clapboards/:clot/assets/:file", async (req) => {
    known(req.params.clot!);
    const file = assetPath(req.params.file!);
    if (!file) throw new ApiError(404, "That picture could not be found.");
    const real = await d.fs.realpath(req.params.clot!, file);
    const info = real === file ? await d.fs.stat(req.params.clot!, file) : undefined;
    if (info?.type !== "file" || info.size > MAX_IMAGE_BYTES) throw new ApiError(404, "That picture could not be found.");
    const bytes = await d.fs.read(req.params.clot!, file, MAX_IMAGE_BYTES).catch(() => undefined);
    const type = bytes && sniffRaster(bytes);
    if (!bytes || !type) throw new ApiError(404, "That picture could not be found.");
    return new RawResult(type, bytes, 200, { "cache-control": "private, max-age=60" });
  });

  api.route("GET", "/clapboards/:clot", (req): ClapboardSummary[] => {
    known(req.params.clot!);
    return store.clapboards.list(req.params.clot!).map(({ slug, title, version, updatedAt }) => ({ slug, title, version, updatedAt }));
  });

  api.route("GET", "/clapboards/:clot/:slug", (req): ClapboardView => {
    const row = found(req.params.clot!, req.params.slug!);
    const source = store.clapboards.source(row.clot, row.slug);
    if (source === undefined) throw new ApiError(404, "That Clapboard could not be found.");
    return { slug: row.slug, title: row.title, version: row.version, updatedAt: row.updatedAt, source, files: store.clapboards.files(row.clot, row.slug) };
  });

  api.route("GET", "/clapboards/:clot/:slug/state", (req): ClapboardState => {
    const row = found(req.params.clot!, req.params.slug!);
    return { values: Object.fromEntries(Object.entries(store.clapboards.state(row.clot, row.slug)).map(([name, v]) => [name, v.value])) };
  });

  api.route("PUT", "/clapboards/:clot/:slug/state", (req) => {
    const row = found(req.params.clot!, req.params.slug!);
    const { changes } = parseBody(putClapboardStateSchema, req.body);
    // A later write by another device wins over an earlier one, variable by variable; a value too big or one variable too many is refused.
    const results = changes.map((c) => store.clapboards.setState(row.clot, row.slug, c.name, c.value, c.at));
    return { ok: true, applied: results.filter(Boolean).length };
  }, { maxBytes: 256 * 1024 });
}
