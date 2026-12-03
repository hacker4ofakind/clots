import type { SkillView } from "@clots/ui-api-schemas";
import { isSafeRelativePath } from "@clots/ui-api-schemas";
import { slugOf } from "../../clot-name.js";
import { ALL, type SkillStore } from "../../browser/teach/skills.js";
import type { ImportStore } from "../../import/store.js";
import { ApiError, type UiApi } from "../server.js";

export interface SkillRouteDeps {
  skills: SkillStore;
  imports: Pick<ImportStore, "listLoose" | "removeLoose">;
  names: () => string[];
}

const MISSING = "That skill could not be found.";

/** The skills in settings: the taught ones and the skills, agents and commands imported from the user's Claude Code setup. */
export function registerSkillRoutes(api: UiApi, d: SkillRouteDeps): void {
  const clotOf = (param: string): string => {
    const name = d.names().find((n) => n === param || slugOf(n) === param);
    if (!name) throw new ApiError(404, "That Clot could not be found.");
    return name;
  };

  /** Every skill, agent and command: each Clot's own (named by the Clot) and every Clot's. A deleted Clot's imported ones stay listed. */
  api.route("GET", "/skills", (): { skills: SkillView[] } => {
    const skills: SkillView[] = d.skills.list(ALL).map((s) => ({ scope: "all", source: "taught", type: "skill", ...s }));
    for (const clot of d.names()) for (const s of d.skills.list(d.skills.scopeOfClot(clot))) skills.push({ scope: "clot", clot, source: "taught", type: "skill", ...s });
    for (const item of d.imports.listLoose()) {
      skills.push({ ...(item.clot === null ? { scope: "all" as const } : { scope: "clot" as const, clot: item.clot }), source: "imported", type: item.type, name: item.name, description: item.description });
    }
    return { skills };
  });

  // Delete takes the skill out of the store; the copy in each container goes at that Clot's next turn.
  const removeTaught = (scope: () => string, name: string) => {
    let removed = false;
    try {
      removed = d.skills.remove(scope(), name);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(404, MISSING);
    }
    if (!removed) throw new ApiError(404, MISSING);
    return { ok: true };
  };
  api.route("DELETE", "/skills/all/:name", (req) => removeTaught(() => ALL, req.params.name!));
  api.route("DELETE", "/clots/:clot/skills/:name", (req) => {
    const clot = clotOf(req.params.clot!);
    return removeTaught(() => d.skills.scopeOfClot(clot), req.params.name!);
  });

  api.route("DELETE", "/skills/imported/:type", (req) => {
    const type = req.params.type;
    const name = req.query.get("name") ?? "";
    if ((type !== "skill" && type !== "agent" && type !== "command") || !isSafeRelativePath(name)) throw new ApiError(404, MISSING);
    if (!d.imports.removeLoose(req.query.get("clot"), type, name)) throw new ApiError(404, MISSING);
    return { ok: true };
  });
}
