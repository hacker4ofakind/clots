import { teachStartSchema } from "@clots/ui-api-schemas";
import { z } from "zod";
import { slugOf } from "../../clot-name.js";
import type { Teach } from "../../browser/teach/service.js";
import { ApiError, parseBody, type UiApi } from "../server.js";

const empty = z.object({});

export interface TeachRouteDeps {
  teach: Pick<Teach, "start" | "stop" | "save" | "redo" | "discard">;
  names: () => string[];
}

/**
 * Teach: start and stop a recording, and the card's Save, Redo and Discard. Bodies are JSON (`{}` when
 * empty, as the web app sends them). A refusal is a 409 with the reason the card shows.
 */
export function registerTeachRoutes(api: UiApi, d: TeachRouteDeps): void {
  const clotOf = (param: string): string => {
    const name = d.names().find((n) => n === param || slugOf(n) === param);
    if (!name) throw new ApiError(404, "That Clot could not be found.");
    return name;
  };
  const refused = (r: { ok: boolean; reason?: string }): void => {
    if (!r.ok) throw new ApiError(409, r.reason ?? "That could not be done.");
  };

  api.route("POST", "/clots/:clot/browser/teach/start", async (req) => {
    const clot = clotOf(req.params.clot!);
    const { scope } = parseBody(teachStartSchema, req.body);
    const r = await d.teach.start(clot, scope);
    refused(r);
    return { id: (r as { id: string }).id };
  });

  api.route("POST", "/clots/:clot/browser/teach/stop", async (req) => {
    const clot = clotOf(req.params.clot!);
    parseBody(empty, req.body);
    refused(await d.teach.stop(clot));
    return { ok: true };
  });

  api.route("POST", "/teach/:id/save", async (req) => {
    parseBody(empty, req.body);
    const r = await d.teach.save(req.params.id!);
    refused(r);
    return { ok: true, name: (r as { name: string }).name };
  });

  api.route("POST", "/teach/:id/redo", async (req) => {
    parseBody(empty, req.body);
    const r = await d.teach.redo(req.params.id!);
    refused(r);
    return { id: (r as { id: string }).id };
  });

  api.route("POST", "/teach/:id/discard", async (req) => {
    parseBody(empty, req.body);
    refused(await d.teach.discard(req.params.id!));
    return { ok: true };
  });
}
