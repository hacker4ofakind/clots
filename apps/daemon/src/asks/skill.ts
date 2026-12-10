import type { AskKind, Asks } from "../asks.js";
import { labelOf } from "../clot-name.js";
import type { SkillStore } from "../browser/teach/skills.js";
import { ALL } from "../browser/teach/skills.js";
import { blockedLine } from "./common.js";

export interface SkillPayload {
  clot: string;
  /** The skill's name in the Clot's own scope. */
  name: string;
}

export interface SkillKindDeps {
  skills: Pick<SkillStore, "list" | "moveToAll">;
  scopeOf(clot: string): string;
}

/**
 * A Clot offering one of its taught skills to every Clot (`share_skill`). Allow moves it to `all/`; Block keeps it with the Clot; silence
 * blocks. It is never withdrawn: the skill going away only makes an Allow fail, with the reason.
 */
export function skillKind(d: SkillKindDeps): AskKind<SkillPayload> {
  const descriptionOf = (p: SkillPayload): string => d.skills.list(d.scopeOf(p.clot)).find((s) => s.name === p.name)?.description ?? "";
  return {
    kind: "skill",
    answers: ["allow", "block"],
    view: (clot, p) => ({
      heading: `Share ${labelOf(clot)}'s skill with every Clot?`,
      shortHeading: "Share a skill?",
      rows: [{ label: "Skill", value: p.name }],
      body: descriptionOf(p),
      bodyProse: true,
      labels: { allow: "Share", block: "Keep" },
    }),
    texts: {
      filed: "Asked the user. End your turn now; you will be told what they decide.",
      already: "The user is already being asked about sharing this skill. End your turn.",
      full: (n) => `Not asked: ${n} skills already wait for the user to decide on sharing them.`,
      notAsked: () => "The user could not be asked just now.",
    },

    async onAnswer(ask, answer, io) {
      const p = ask.payload;
      if (answer.action === "block") {
        await io.close("declined", `The user kept your skill ${p.name} with you only. Do not offer it again unless they ask.`, `Kept: skill ${p.name} stays with ${labelOf(ask.clot)}.`);
        return;
      }
      if (answer.action !== "allow") return;
      const moved = d.skills.moveToAll(d.scopeOf(p.clot), p.name);
      if (moved.ok) await io.close("approved", `The user shared your skill ${p.name} with every Clot. It is now a taught skill for all of them.`, `Shared: skill ${p.name} is now every Clot's.`);
      else await io.close("failed", `The skill ${p.name} could not be shared: ${moved.reason}. It stays with you.`, `Could not share skill ${p.name}: ${moved.reason}.`);
    },

    async onDeadline(ask, io) {
      await io.close("timed_out", `The user did not answer within the time given, so your skill ${ask.payload.name} stays with you only. Do not ask again unless the user does.`, blockedLine(ask));
    },
  };
}

export interface AskShareSkillDeps {
  asks: Pick<Asks, "open">;
  kind: AskKind<SkillPayload>;
  skills: Pick<SkillStore, "list">;
  scopeOf(clot: string): string;
}

/** `share_skill`: checks the Clot has the skill and every Clot does not, then opens the ask. Returns what the tool tells the Clot. */
export async function askShareSkill(d: AskShareSkillDeps, a: { clot: string; name: string }): Promise<string> {
  const own = d.skills.list(d.scopeOf(a.clot)).find((s) => s.name === a.name);
  if (!own) return `You have no taught skill named ${a.name}. Only skills the user taught you can be shared.`;
  if (d.skills.list(ALL).some((s) => s.name === a.name)) return `Every Clot already has a skill named ${a.name}.`;
  return d.asks.open(d.kind, a.clot, { clot: a.clot, name: a.name }, { summary: `share the skill ${a.name} with every Clot`, dedupe: a.name, max: 3 }).catch(() => d.kind.texts.notAsked());
}
