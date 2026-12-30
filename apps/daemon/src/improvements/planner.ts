import { z } from "zod";
import type { Coordinator } from "./journal.js";
import { keyOf, ordered, SHARED_LAYER, type Destination, type Part, type Refusal } from "./resources.js";
import { MAX_SECTIONS } from "./skills.js";
import type { Family, Preview, Scope, ScopePlan, Step } from "./types.js";

/**
 * From what a Clot asks for, the exact steps each choice would take. The ask is one bounded envelope, the same for every
 * format and for proposing and revising; what goes in it for each format is checked here and described on demand.
 */

export const FAMILIES = ["memory", "guidance", "permission", "skill", "extension", "subscription"] as const;

const files = z.record(z.string().min(1).max(120), z.string().max(100_000).nullable());

/** What `content` holds for each format. */
export const CONTENT = {
  memory: z.strictObject({ title: z.string().max(80).optional(), description: z.string().max(200).optional(), text: z.string().min(1).max(4000), type: z.string().max(20).optional() }),
  guidance: z.strictObject({ title: z.string().max(80).optional(), text: z.string().min(1).max(8000), paths: z.array(z.string().max(200)).max(20).optional() }),
  permission: z.strictObject({ rule: z.string().max(400).optional(), action: z.enum(["ask", "deny"]), note: z.string().max(200).optional() }),
  skill: z.strictObject({ files }),
  extension: z.strictObject({ sections: z.array(z.strictObject({ heading: z.string().min(1).max(80), mode: z.enum(["add", "replace"]), text: z.string().min(1).max(8000) })).max(MAX_SECTIONS).optional(), files: files.optional() }),
  subscription: z.strictObject({ settings: z.record(z.string().max(80), z.unknown()).optional(), pollMinutes: z.number().int().min(1).max(1440).optional() }),
} satisfies Record<Family, z.ZodType>;

/** What an id names for each format, for the description a Clot reads. */
export const IDS: Record<Family, string> = {
  memory: "a memory file's name, or a new topic",
  guidance: "imported:<path> or g:<slug> from setup_inspect, or a new slug",
  permission: "the rule, such as Bash(npm publish:*)",
  skill: "shared:<name> or own:<name> from setup_inspect, or a new name",
  extension: "the shipped skill's name, such as browser",
  subscription: "a capability id from setup_inspect",
};

const target = z.strictObject({ family: z.enum(FAMILIES), id: z.string().min(1).max(300) });

const envelope = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("save"), to: target, content: z.unknown() }),
  z.strictObject({ op: z.literal("remove"), from: target }),
  z.strictObject({ op: z.literal("move"), from: target, to: target, content: z.unknown() }),
]);
export type Intent = z.infer<typeof envelope>;

export function parseIntent(raw: unknown): { intent: Intent } | Refusal {
  const parsed = envelope.safeParse(raw);
  if (!parsed.success) return { refused: `\`intent\` is {op: save|remove|move, to?, from?, content?}: ${z.prettifyError(parsed.error).slice(0, 300)}` };
  const intent = parsed.data;
  if (intent.op === "remove") return { intent };
  const content = CONTENT[intent.to.family].safeParse(intent.content);
  if (!content.success) return { refused: `\`content\` for ${intent.to.family}: ${z.prettifyError(content.error).slice(0, 300)}` };
  if (intent.op === "move" && intent.from.family === "subscription") return { refused: "a subscription cannot be moved" };
  return { intent: { ...intent, content: content.data } };
}

const words = (list: string[]) => list.join("; ");

export class SetupPlanner {
  private destinations: Map<Family, Destination>;

  constructor(
    destinations: Destination[],
    private coordinator: Coordinator,
  ) {
    this.destinations = new Map(destinations.map((d) => [d.family, d]));
    for (const d of destinations) coordinator.register(d.adapter);
  }

  destination(family: Family): Destination {
    return this.destinations.get(family)!;
  }

  /** The choices an intent can offer the Clot's owner, each with its exact steps. */
  async plan(clot: string, intent: Intent): Promise<{ plans: ScopePlan[] } | Refusal> {
    const plans: ScopePlan[] = [];
    let why: string | undefined;
    for (const scope of ["clot", "all"] as const) {
      const made = await this.choice(clot, scope, intent);
      if (made === undefined) continue;
      if ("refused" in made) why ??= made.refused;
      else plans.push(made);
    }
    return plans.length > 0 ? { plans } : { refused: why ?? "it is already like that, or there is nothing here you could change" };
  }

  private async choice(clot: string, scope: Scope, intent: Intent): Promise<ScopePlan | Refusal | undefined> {
    let save: Part | undefined;
    let remove: Part | undefined;
    if (intent.op !== "remove") {
      const made = await this.destination(intent.to.family).save(clot, scope, intent.to.id, intent.content);
      if (made === undefined || "refused" in made) return made;
      save = made;
    }
    if (intent.op !== "save") {
      const from = this.destination(intent.from.family);
      let made = await from.remove(clot, scope, intent.from.id);
      // A move to every Clot takes a private source with it: it has no shared copy to remove.
      if (intent.op === "move" && scope === "all" && (made === undefined || "refused" in made)) {
        const own = await from.remove(clot, "clot", intent.from.id);
        if (own && !("refused" in own) && own.steps.every((s) => s.key.layer !== SHARED_LAYER && s.after.presence === "absent")) made = own;
      }
      if (made === undefined || "refused" in made) return made;
      remove = made;
    }
    // A rule that does not cover every way of doing something does not stand in for the words that asked for it.
    if (intent.op === "move" && intent.to.family === "permission" && save!.coverage && save!.coverage.uncovered.length > 0) {
      remove = { steps: [], previews: [], notes: [`The guidance stays, since the rule does not cover ${words(save!.coverage.uncovered)}.`] };
    }
    const steps = ordered([...(save?.steps ?? []), ...(remove?.steps ?? [])]);
    if (steps.length === 0) return undefined;
    const coverage = save?.coverage ?? remove?.coverage;
    const activation = save?.activation ?? remove?.activation;
    const label = save?.label ?? remove?.label;
    return {
      scope,
      ...(label === undefined ? {} : { label }),
      consequence: [...(save?.notes ?? []), ...(remove?.notes ?? [])].join(" "),
      steps,
      reads: [...(save?.reads ?? []), ...(remove?.reads ?? [])],
      previews: [...(save?.previews ?? []), ...(remove?.previews ?? [])],
      ...(coverage === undefined ? {} : { coverage }),
      ...(activation === undefined ? {} : { activation }),
    };
  }

  /** The reverse of a choice that was made, against what is there now. Only what that choice did is taken back. */
  async reverse(applied: ScopePlan): Promise<ScopePlan | Refusal> {
    const steps: Step[] = [];
    for (const step of [...applied.steps].reverse()) {
      const back: Step = { op: step.before.presence === "present" ? "put" : step.before.presence === "hidden" ? "hide" : "remove", key: step.key, before: step.after, after: step.before };
      const now = await this.coordinator.inspect(step.key);
      if (now.revision === back.after.revision) continue;
      if (now.revision !== back.before.revision) return { refused: `${keyOf(step.key)} changed since, and undoing would overwrite that. Propose the change you want instead` };
      steps.push(back);
    }
    if (steps.length === 0) return { refused: "it is already as it was before" };
    const previews: Preview[] = applied.previews.map(({ before, after, ...rest }) => ({ ...rest, title: `Undo: ${rest.title}`, ...(after === undefined ? {} : { before: after }), ...(before === undefined ? {} : { after: before }) }));
    return { scope: applied.scope, ...(applied.label === undefined ? {} : { label: applied.label }), consequence: "Takes the whole change back where it was made.", steps: ordered(steps), reads: [], previews };
  }
}
