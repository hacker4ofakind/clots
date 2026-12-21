import { labelOf } from "../clot-name.js";
import type { AskView } from "../asks.js";
import type { Store } from "../store.js";
import type { Coordinator } from "./journal.js";
import { parseIntent, type Intent, type SetupPlanner } from "./planner.js";
import { digest, keyOf, SHARED_LAYER, type Refusal } from "./resources.js";
import type { Proposal, ResourceKey, ScopePlan, Variant } from "./types.js";

/**
 * What differs for a proposal that is more than memory: it is prepared from an intent, made by the journal, and told to
 * the other Clots by the daemon. Its life (cards, choices, suppressions, history) is the one every proposal has.
 */

export interface SetupSupport {
  planner: SetupPlanner;
  coordinator: Coordinator;
  /** Whether the Clot's rules let it be told of everything a plan touches. */
  readable: (clot: string, plan: ScopePlan) => boolean;
  /** The revision a fault has now, which an observation of it is bound to. */
  faultRevision?: (clot: string, family: string, item: string) => string | undefined;
  /** What a piece of guidance says to the Clot now: undefined when it reads none by that id. */
  guidanceText: (clot: string, id: string) => string | undefined;
  /** Whether what a step needs from a connected service has been read yet. */
  ready?: (plan: ScopePlan) => boolean;
}

export interface SetupSubmission {
  topic: string;
  title: string;
  reason: string;
  evidence: string[];
  evidenceSummary: string;
  recommend: Proposal["recommended"];
  whyScope: string;
  intent: unknown;
}

/** What the whole change, both sides and what undoing it needs, may weigh: a full skill bundle, before and after, under either choice. */
export const MAX_PLAN_BYTES = 1_000_000;

/** Every string in a value, so that each is screened as itself. */
export function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const one of value) strings(one, out);
  else if (value !== null && typeof value === "object") for (const [key, one] of Object.entries(value)) (out.push(key), strings(one, out));
  return out;
}

/** What two proposals of the same change share: the keys each choice writes and what they would hold. */
export const signature = (plans: ScopePlan[], scope?: string): string => digest(plans.filter((p) => scope === undefined || p.scope === scope).map((p) => [p.scope, p.steps.map((s) => [keyOf(s.key), s.after.revision])]));

/** The keys a memory choice writes, so that it and a change across formats cannot both be at the same file. */
export function variantKeys(clot: string, v: Variant): ResourceKey[] {
  const key = (id: string, layer: string): ResourceKey => ({ family: "memory", authority: "memory", id, layer });
  return [key(v.file, v.kind === "global" ? SHARED_LAYER : clot), ...(v.moves ? [key(v.moves.file, clot)] : []), ...(v.restores ? [key(v.restores.file, clot)] : [])];
}

const FAMILY_WORD = { memory: "memory", guidance: "guidance", permission: "permission rule", skill: "skill", extension: "skill addition", subscription: "subscription" } as const;

/**
 * Plans an intent after its evidence: the owner's own messages, or for upkeep a fault the daemon itself found.
 * `observed` says whether an observation still holds.
 */
export async function planIntent(setup: SetupSupport, clot: string, raw: unknown): Promise<{ intent: Intent; plans: ScopePlan[]; action: "save" | "remove" } | Refusal> {
  const parsed = parseIntent(raw);
  if ("refused" in parsed) return parsed;
  const made = await setup.planner.plan(clot, parsed.intent);
  if ("refused" in made) return made;
  return { intent: parsed.intent, plans: made.plans, action: parsed.intent.op === "remove" ? "remove" : "save" };
}

const shown = (value: unknown): string => {
  if (typeof value === "string") return value;
  const files = (value as { files?: Record<string, string> } | null)?.files;
  if (files) return Object.entries(files).map(([file, text]) => `### ${file}\n${text}`).join("\n\n");
  const text = (value as { value?: { text?: string }; text?: string } | null)?.value?.text ?? (value as { text?: string } | null)?.text;
  return text ?? JSON.stringify(value, null, 2);
};

const nameOf = (s: ScopePlan["steps"][number]) => `${FAMILY_WORD[s.key.family]} \`${s.key.id.replace(/^[a-z]:/, "")}\``;

/**
 * A change stopped part of the way, with something it has yet to write changed meanwhile: what is left is shown against
 * what is there now. What was done stays in the plan, so that undoing takes back the whole.
 */
export async function rebase(setup: SetupSupport, plan: ScopePlan, done: (index: number) => boolean): Promise<ScopePlan> {
  const steps: ScopePlan["steps"] = [];
  const previews: ScopePlan["previews"] = [];
  const written = plan.steps.filter((s, i) => done(i) && s.after.presence === "present").map(nameOf);
  const lags: string[] = [];
  const lagging: string[] = [];
  for (const [i, step] of plan.steps.entries()) {
    if (done(i)) {
      steps.push(step);
      continue;
    }
    const now = await setup.coordinator.inspect(step.key);
    steps.push({ ...step, before: now });
    // Taken away, and no longer what was copied from it: what was written elsewhere lacks the difference.
    const behind = written.length > 0 && step.after.presence !== "present" && now.presence === "present" && (now.revision !== step.before.revision || (plan.lags?.includes(keyOf(step.key)) ?? false));
    if (behind) {
      lags.push(keyOf(step.key));
      lagging.push(nameOf(step));
    }
    previews.push({
      title: behind ? `Still to remove, with newer words that ${written.join(" and ")} does not have` : "Still to change, as it is now",
      where: step.key.id.replace(/^[a-z]:/, ""),
      ...(now.presence === "present" ? { before: shown(now.value) } : {}),
      ...(step.after.presence === "present" ? { after: shown(step.after.value) } : {}),
    });
  }
  const consequence =
    lags.length === 0
      ? "Part of this is done already. Finishing it changes what is shown below, as it stands now."
      : `Part of this is done already. The ${written.join(" and ")} was written before the ${lagging.join(" and ")} was edited, and does not have the newer words. Confirming removes the ${lagging.join(" and ")} and drops them.`;
  return { ...plan, steps, previews, reads: [], consequence, partial: true, ...(lags.length === 0 ? { lags: undefined } : { lags }) };
}

/** A fault stands in for the owner's words only for upkeep of what has it: never for a preference, a permission or a subscription. */
export function observationProblem(store: Store, setup: SetupSupport, clot: string, id: string, intent: unknown): string | undefined {
  const found = store.setup.observation(id);
  const parsed = parseIntent(intent);
  if (!found || found.clot !== clot || "refused" in parsed) return "that observation is not yours";
  const touched = parsed.intent.op === "save" ? parsed.intent.to : parsed.intent.from;
  const allowed = ["guidance", "skill", "extension"];
  if (parsed.intent.op === "move" || !allowed.includes(touched.family)) return "an observation supports only upkeep of guidance or skills: anything else needs the user's own words";
  if (touched.family !== found.family || touched.id !== found.item) return "that observation is about something else";
  return setup.faultRevision?.(clot, found.family, found.item) === found.revision ? undefined : "that observation is out of date; look again";
}

/** `withheld`: something in it looks like a secret now, so none of it is shown; it can still be declined. */
export function setupView(p: Proposal, heading: string, withheld = false): AskView {
  const offered = p.effect === "failed" && p.chosen ? p.plans.filter((x) => x.scope === p.chosen) : p.plans;
  const shown = offered.find((x) => x.scope === p.recommended) ?? offered[0]!;
  return {
    heading,
    shortHeading: heading,
    rows: [],
    ...(p.effect === "failed" ? { warning: `The last try failed: ${p.failure ?? "it could not be saved"}.` } : {}),
    proposal: {
      id: p.id,
      title: p.text.title,
      revision: p.revision,
      reason: p.text.reason,
      recommended: p.recommended,
      recommendedWhy: p.text.recommendedWhy,
      ...(offered.some((plan) => plan.partial) ? { partly: true } : {}),
      choices: offered.map((plan) => ({
        scope: plan.scope,
        label: plan.label ?? (plan.scope === "clot" ? "Only this Clot" : "All Clots"),
        consequence: plan.consequence,
        file: shown.previews[0]?.where ?? p.text.title,
        listed: p.text.title,
        body: "",
        changes: withheld ? [{ title: "Not shown: it holds what looks like a password, token or key now" }] : plan.previews,
        ...(plan.coverage === undefined ? {} : { coverage: plan.coverage }),
        ...(plan.activation === undefined ? {} : { activation: plan.activation }),
      })),
    },
  };
}

export function setupHeading(p: Proposal): string {
  if (p.reverses !== null) return `Undo “${p.text.title}”?`;
  return `${p.action === "remove" ? "Remove" : (p.intent as Intent | null)?.op === "move" ? "Move" : "Change"} “${p.text.title}”?`;
}

/**
 * What a Clot that reads a changed shared thing is told: what, why and where, and never the evidence. One note for each
 * thing changed, so that a later change of it takes the place of this one.
 */
export function peerNotes(p: Proposal, plan: ScopePlan, textOf: (id: string) => string | undefined): { target: string; text: string }[] {
  return plan.steps
    .filter((s) => s.key.layer === SHARED_LAYER)
    .map((s) => ({
      target: `setup:${p.id}:${keyOf(s.key)}`,
      text: `A shared part of your setup changed: “${p.text.title}” (${FAMILY_WORD[s.key.family]} \`${s.key.id.replace(/^[a-z]:/, "")}\`). The user approved it for every Clot.${reading([s], textOf)}`,
    }));
}

/**
 * What a session that is already running is told of guidance it was started with. It is told what its rules hold now, not
 * what the step wrote: taking a replacement or an exclusion away brings back what is under it.
 */
export function reading(steps: ScopePlan["steps"], textOf: (id: string) => string | undefined): string {
  const parts = steps.flatMap((s) => {
    // Said only of what was seen in the service's own listing: a note is sent when the daemon has checked, never before.
    if (s.key.family === "subscription" && s.key.id.startsWith("composio:")) return [s.after.presence === "present" ? "The service lists it now, enabled, as approved." : "The service no longer lists it."];
    if (s.key.family !== "guidance") return s.key.family === "skill" || s.key.family === "extension" ? [`Read it again with setup_inspect before relying on it.`] : [];
    const id = s.key.id.slice(2);
    const text = textOf(id);
    return [text === undefined ? `What your rules said there (${id}) no longer applies to you.` : `Your rules now read, in place of what you were told before:\n${text}`];
  });
  return parts.length === 0 ? "" : ` ${[...new Set(parts)].join("\n")}`;
}

export const where = (p: Proposal) => (p.chosen === "all" ? (p.plans.find((x) => x.scope === "all")?.label ? "for the shared account" : "for every Clot") : `for ${labelOf(p.clot)} only`);
