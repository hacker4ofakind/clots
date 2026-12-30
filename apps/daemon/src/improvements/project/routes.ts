import type { PublicationPolicy } from "../../config.js";
import type { WorkerRow } from "../../store.js";
import { digest } from "../resources.js";
import type { ProjectRemote, Pull } from "./github.js";
import { patchBytes } from "./resources.js";
import type { ProjectContext, ProjectPatch, RouteKind, RouteOffer } from "./types.js";

/** Which way a change may go out, from the owner's policy and what else is going on, and what the card says of it. */

/** How long approved changes wait for other work before they go out on their own. */
export const DEFER_MS = 12 * 60 * 60_000;

export interface Activity {
  /** "unknown": not all of it could be read. Never taken for clear. */
  state: "clear" | "busy" | "unknown";
  what: string[];
}

type Worker = Pick<WorkerRow, "clot" | "title" | "status" | "base" | "branch" | "asked" | "prNumber" | "interrupted">;

/** Whether a worker is still at work, or waits in the middle of it. One that only idles is done, or shows as its pull request. */
const working = (w: Worker) => w.status === "queued" || w.status === "running" || (w.status === "idle" && (w.asked !== null || w.interrupted));

/** Other work on the same branch: every open pull request into it, and every worker of any Clot of the repository. */
export async function activityOf(o: { remote: Pick<ProjectRemote, "openPulls">; slug: string; target: string; defaultBranch: string; workers: Worker[]; /** The daemon's own, proven ones. */ own: number[] }): Promise<Activity & { pulls: Pull[] }> {
  const workers = o.workers.filter((w) => working(w) && (w.base ?? o.defaultBranch) === o.target);
  const what = workers.map((w) => `the worker “${w.title}”`);
  let pulls: Pull[];
  try {
    pulls = await o.remote.openPulls(o.slug, o.target);
  } catch {
    return { state: what.length > 0 ? "busy" : "unknown", what, pulls: [] };
  }
  const others = pulls.filter((p) => !o.own.includes(p.number));
  what.unshift(...others.map((p) => `pull request #${p.number}`));
  return { state: what.length > 0 ? "busy" : "clear", what, pulls };
}

const under = (path: string, prefix: string) => path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);

/** Why a change, or a whole batch, is not one the owner lets go to the branch directly. Undefined when it is. */
export function policyProblem(policy: PublicationPolicy | undefined, files: ProjectPatch["files"]): string | undefined {
  if (policy === undefined) return "no setting allows it";
  if (files.length > policy.maxFiles) return `it changes more than ${policy.maxFiles} files`;
  if (patchBytes(files) > policy.maxChangedBytes) return `it changes more than ${policy.maxChangedBytes} bytes`;
  return files.every((f) => policy.paths.some((prefix) => under(f.path, prefix))) ? undefined : "a file is outside the folders the setting names";
}

/** The part of an offer that a yes is bound to. What is open now, and the branch's tip, are not: the card says both cases. */
export const routeFingerprint = (ctx: Pick<ProjectContext, "binding" | "audience" | "pull">, allowed: RouteKind[], policy: PublicationPolicy | undefined): string =>
  digest([ctx.binding, ctx.audience, allowed, allowed.includes("direct") ? policy : null, ctx.pull && { number: ctx.pull.number, branch: ctx.pull.branch, base: ctx.pull.base }]);

const and = (parts: string[]) => (parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);

/** How much of the other work a card names; it says how much more there is. */
const NAMED = 10;

/** What the card offers for a patch: one route, what it falls back to, and what happens in each case. */
export function quote(ctx: ProjectContext, patch: ProjectPatch, activity: Activity, o: { policy?: PublicationPolicy; direct: "allowed" | "blocked" | "unknown"; group?: { dueAt: number } }): RouteOffer {
  const { target } = ctx.binding;
  const busy = { state: activity.state, what: activity.what.length > NAMED ? [...activity.what.slice(0, NAMED), `${activity.what.length - NAMED} more`] : activity.what };
  if (ctx.pull) {
    const allowed: RouteKind[] = ["related"];
    return {
      primary: "related",
      allowed,
      conditions: [
        `Adds one commit of its own to pull request #${ctx.pull.number}, on \`${ctx.pull.branch}\`. It reaches \`${ctx.pull.base}\` when you merge that pull request.`,
        "If that pull request closes first, or moves to another branch, nothing is published and you are asked again.",
      ],
      timing: "As soon as the worker on that branch is between turns.",
      busy,
      pull: ctx.pull,
      fingerprint: routeFingerprint(ctx, allowed, undefined),
    };
  }
  const direct = policyProblem(o.policy, patch.files) === undefined && o.direct === "allowed";
  const allowed: RouteKind[] = direct ? ["direct", "housekeeping"] : ["housekeeping"];
  const own = `a separate housekeeping pull request into \`${target}\`, together with other approved changes that fit`;
  return {
    primary: direct ? "direct" : "housekeeping",
    allowed,
    conditions: [
      direct ? `While no other work is open: one commit directly on \`${target}\`, as your setting for small changes allows. Together with others it may be too much for that, and then goes into ${own}.` : `While no other work is open: ${own}.`,
      `While other work into \`${target}\` is open${busy.state === "busy" ? ` (now: ${and(busy.what)})` : ""}: it waits for that to finish, at most 12 hours from the first change that had to wait. Then it goes into ${own}, from the latest \`${target}\`.`,
      "GitHub cannot tie a new pull request to an exact commit, so someone else who can push could change its branch just before it opens. Clots checks the branch right after and at every later look. If it holds anything else, Clots stops, leaves it as it is and shows you a new card.",
    ],
    timing: activity.state === "busy" ? `Waits for ${and(busy.what)}, at most until ${o.group ? `${new Date(o.group.dueAt).toISOString().slice(0, 16).replace("T", " ")} UTC` : "12 hours after you confirm"}.` : activity.state === "unknown" ? "Waits until GitHub says what else is open." : "Right after you confirm.",
    busy,
    fingerprint: routeFingerprint(ctx, allowed, o.policy),
  };
}
