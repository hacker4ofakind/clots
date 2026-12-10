import { normaliseRule, type PermissionEntry } from "@clots/ui-api-schemas";
import type { ConfigStore } from "../config-store.js";
import type { Store } from "../store.js";

export interface DefaultRule {
  /** Stable and never used again: which defaults an install has had is recorded by id. */
  id: string;
  rule: string;
  note: string;
}

const group = (note: string, rules: [string, string][]): DefaultRule[] => rules.map(([id, rule]) => ({ id, rule, note }));

/**
 * The ask rules an install starts with: ordinary, editable, shared. The `Bash` forms put wildcards inside the rule so that flags before
 * the subcommand do not slip past; they catch common routes, not every route. `clots.config.example.json` holds exactly these.
 */
export const DEFAULT_PERMISSIONS: DefaultRule[] = [
  ...group("Publishing a package", [
    ["npm-publish", "Bash(npm *publish*)"],
    ["npx-publish", "Bash(npx *publish*)"],
    ["pnpm-publish", "Bash(pnpm *publish*)"],
    ["yarn-publish", "Bash(yarn *publish*)"],
    ["bun-publish", "Bash(bun *publish*)"],
    ["bunx-publish", "Bash(bunx *publish*)"],
    ["deno-publish", "Bash(deno *publish*)"],
    ["cargo-publish", "Bash(cargo *publish*)"],
    ["cargo-yank", "Bash(cargo *yank*)"],
    ["twine-upload", "Bash(twine *upload*)"],
    ["uv-publish", "Bash(uv *publish*)"],
    ["poetry-publish", "Bash(poetry *publish*)"],
    ["hatch-publish", "Bash(hatch *publish*)"],
    ["flit-publish", "Bash(flit *publish*)"],
    ["gem-push", "Bash(gem *push*)"],
    ["mix-hex-publish", "Bash(mix hex.publish*)"],
    ["dotnet-nuget-push", "Bash(dotnet nuget push*)"],
    ["mvn-deploy", "Bash(mvn *deploy*)"],
    ["gradle-publish", "Bash(gradle* *publish*)"],
  ]),
  ...group("Releasing and project deploy scripts", [
    ["npm-release", "Bash(npm *release*)"],
    ["npx-release", "Bash(npx *release*)"],
    ["pnpm-release", "Bash(pnpm *release*)"],
    ["yarn-release", "Bash(yarn *release*)"],
    ["bun-release", "Bash(bun *release*)"],
    ["npm-deploy", "Bash(npm *deploy*)"],
    ["pnpm-deploy", "Bash(pnpm *deploy*)"],
    ["yarn-deploy", "Bash(yarn *deploy*)"],
    ["bun-deploy", "Bash(bun *deploy*)"],
    ["make-deploy", "Bash(make *deploy*)"],
    ["make-release", "Bash(make *release*)"],
    ["goreleaser", "Bash(goreleaser *)"],
    ["gh-release-create", "Bash(gh release create*)"],
  ]),
  ...group("Deploying to a host", [
    ["vercel-prod", "Bash(vercel *--prod*)"],
    ["vercel-promote", "Bash(vercel *promote*)"],
    ["netlify-deploy-prod", "Bash(netlify *deploy*--prod*)"],
    ["fly-deploy", "Bash(fly* *deploy*)"],
    ["wrangler-deploy", "Bash(wrangler *deploy*)"],
    ["wrangler-publish", "Bash(wrangler *publish*)"],
    ["firebase-deploy", "Bash(firebase *deploy*)"],
    ["railway-up", "Bash(railway *up*)"],
    ["gcloud-deploy", "Bash(gcloud *deploy*)"],
    ["aws-deploy", "Bash(aws *deploy*)"],
    ["az-deploy", "Bash(az *deploy*)"],
    ["sam-deploy", "Bash(sam *deploy*)"],
    ["cdk-deploy", "Bash(cdk *deploy*)"],
    ["serverless-deploy", "Bash(serverless *deploy*)"],
    ["sls-deploy", "Bash(sls *deploy*)"],
    ["deployctl-deploy", "Bash(deployctl *deploy*)"],
    ["supabase-deploy", "Bash(supabase *deploy*)"],
  ]),
  ...group("Changing infrastructure or a live database", [
    ["terraform-apply", "Bash(terraform *apply*)"],
    ["terraform-destroy", "Bash(terraform *destroy*)"],
    ["pulumi-up", "Bash(pulumi *up*)"],
    ["pulumi-destroy", "Bash(pulumi *destroy*)"],
    ["kubectl-apply", "Bash(kubectl *apply*)"],
    ["kubectl-delete", "Bash(kubectl *delete*)"],
    ["helm-install", "Bash(helm *install*)"],
    ["helm-upgrade", "Bash(helm *upgrade*)"],
    ["helm-uninstall", "Bash(helm *uninstall*)"],
    ["docker-push", "Bash(docker *push*)"],
    ["supabase-db-push", "Bash(supabase *db push*)"],
    ["prisma-migrate-deploy", "Bash(prisma *migrate deploy*)"],
  ]),
  ...group("Deleting files outside the worktree and /tmp", [["delete-outside", "Delete(**)"]]),
];

/** The state key under which the ids of the defaults an install has had, seeded or offered, are kept. */
export const DEFAULTS_STATE = "permissions:defaults";

export const defaultEntry = (d: DefaultRule): PermissionEntry => ({ rule: d.rule, action: "ask", note: d.note });

/**
 * Brings the configuration up to the defaults, at each start. A file with no `permissions` key gets them all. A default the file already
 * has is recorded as had. Any other one not recorded was added by a later release: it is offered to the user, once.
 */
export async function seedDefaults(d: {
  config: Pick<ConfigStore, "update">;
  store: Pick<Store, "getState" | "setState">;
  /** Puts new defaults to the user. False when they could not be asked: they are offered again at the next try. */
  offer(rules: DefaultRule[]): Promise<boolean>;
  log(text: string): void;
  defaults?: DefaultRule[];
}): Promise<void> {
  const defaults = d.defaults ?? DEFAULT_PERMISSIONS;
  const had = new Set(JSON.parse(d.store.getState(DEFAULTS_STATE) ?? "[]") as string[]);
  const record = (rules: DefaultRule[]) => {
    for (const rule of rules) had.add(rule.id);
    d.store.setState(DEFAULTS_STATE, JSON.stringify([...had]));
  };
  let present: DefaultRule[] = [];
  const done = await d.config.update((raw) => {
    if (raw.permissions === undefined) return { patch: { permissions: defaults.map(defaultEntry) } };
    const list = (Array.isArray(raw.permissions) ? raw.permissions : []) as { rule?: unknown; clot?: unknown }[];
    const shared = new Set(list.flatMap((e) => (typeof e?.rule === "string" && e.clot === undefined ? [normaliseRule(e.rule)] : [])));
    present = defaults.filter((x) => shared.has(x.rule));
    return { refuse: "nothing to write" };
  });
  if ("saved" in done) {
    if (!done.saved.ok) return d.log(`[permissions] the default rules could not be written: ${Object.values(done.saved.errors)[0]}`);
    record(defaults);
    return d.log("[permissions] wrote the default permission rules to clots.config.json");
  }
  record(present);
  const fresh = defaults.filter((x) => !had.has(x.id));
  if (fresh.length > 0 && (await d.offer(fresh))) record(fresh);
}
