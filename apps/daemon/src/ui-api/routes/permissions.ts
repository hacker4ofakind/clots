import { ruleKey, savePermissionsSchema, type PermissionEntry, type PermissionsView } from "@clots/ui-api-schemas";
import type { PermissionEdits } from "../../permissions/edits.js";
import type { PermissionRules } from "../../permissions/rules.js";
import { ApiResult, type UiApi } from "../server.js";

/** Settings, Permissions: the whole list read and saved. The user's own edit applies at once, whichever way it goes. */
export function registerPermissionRoutes(api: UiApi, d: { rules: PermissionRules; edits: PermissionEdits; clots: () => string[]; /** Which Clots were exempted from which shared rule. */ exclusions?: () => { rule: string; clot: string }[] }): void {
  /** A rule a hand-edited file lists twice in one scope is shown once, as the one in force (a deny), so that a save from the page is taken. */
  const listed = () => {
    const byRule = new Map<string, PermissionEntry>();
    for (const { parsed: _parsed, ...entry } of d.rules.all()) if (entry.action === "deny" || !byRule.has(ruleKey(entry))) byRule.set(ruleKey(entry), entry);
    return [...byRule.values()];
  };
  const view = (): PermissionsView => ({
    rules: listed(),
    skipped: d.rules.skipped(),
    clots: [...d.clots()],
    version: d.edits.version(),
    ...(d.exclusions ? { exclusions: d.exclusions() } : {}),
  });

  api.route("GET", "/permissions", view);

  api.route("PUT", "/permissions", async (req) => {
    const parsed = savePermissionsSchema.safeParse(req.body);
    // The reason the rule is refused, in the parser's words, not the usual "some of that is not valid".
    if (!parsed.success) return new ApiResult(400, { error: parsed.error.issues[0]?.message ?? "That is not a list of rules." });
    const done = await d.edits.setAll(parsed.data.rules, parsed.data.version);
    if (!done.ok) return new ApiResult(done.conflict ? 409 : 400, { error: done.error });
    return view();
  });
}
