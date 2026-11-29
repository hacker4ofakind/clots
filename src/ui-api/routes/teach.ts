import { type SkillView, teachStartSchema } from "@clots/ui-api-schemas";
import { z } from "zod";
import { slugOf } from "../../clot-name.js";
import type { SkillStore } from "../../browser/teach/skills.js";
import { ALL } from "../../browser/teach/skills.js";
import type { Teach } from "../../browser/teach/service.js";
import { ApiError, parseBody, type UiApi } from "../server.js";

const empty = z.object({});

export interface TeachRouteDeps {
  teach: Pick<Teach, "start" | "stop" | "save" | "redo" | "discard">;
  skills: SkillStore;
  names: () => string[];
}

/**
 * Teach: start and stop a recording, the card's Save, Redo and Discard, and the taught skills in settings. Bodies are JSON (`{}` when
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

  /** Every taught skill: each Clot's own (named by the Clot) and every Clot's. */
  api.route("GET", "/skills", (): { skills: SkillView[] } => {
    const skills: SkillView[] = d.skills.list(ALL).map((s) => ({ scope: "all", ...s }));
    for (const clot of d.names()) for (const s of d.skills.list(d.skills.scopeOfClot(clot))) skills.push({ scope: "clot", clot, ...s });
    return { skills };
  });

  // Delete takes the skill out of the store; the copy in each container goes at that Clot's next turn.
  api.route("DELETE", "/skills/all/:name", (req) => {
    let removed = false;
    try {
      removed = d.skills.remove(ALL, req.params.name!);
    } catch {
      throw new ApiError(404, "That skill could not be found.");
    }
    if (!removed) throw new ApiError(404, "That skill could not be found.");
    return { ok: true };
  });
  api.route("DELETE", "/clots/:clot/skills/:name", (req) => {
    const clot = clotOf(req.params.clot!);
    let removed = false;
    try {
      removed = d.skills.remove(d.skills.scopeOfClot(clot), req.params.name!);
    } catch {
      throw new ApiError(404, "That skill could not be found.");
    }
    if (!removed) throw new ApiError(404, "That skill could not be found.");
    return { ok: true };
  });
}
