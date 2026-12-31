import type { Effort, ModelName } from "./types.js";

/** Whose subscription a Clot's sessions run on. */
export type Plan = "claude" | "chatgpt";
export const PLAN_NAMES: Record<Plan, string> = { claude: "Claude", chatgpt: "ChatGPT" };

/** A change of this model must rerun `scripts/spike-judge-fork.ts`. */
export const OPUS = "claude-opus-5-6";
export const SONNET = "claude-sonnet-5-6";
export const HAIKU = "claude-haiku-5-5";

export const EFFORTS = ["low", "medium", "high", "xhigh"] as const satisfies Effort[];

export interface ModelInfo {
  plan: Plan;
  /** The provider's own ID. */
  id: string;
  /** How it is shown on a card: "Astra". */
  short: string;
  /** How it is shown where it is chosen: "GPT-6.3 Astra". */
  name: string;
  /** It may run a main chat, whose session is long and reads what outsiders wrote. */
  main: boolean;
  /** Its context window, where the main models of a plan differ in it. */
  window?: number;
}

/** Every model that can be chosen. Each takes all of `EFFORTS`. */
export const MODELS: Record<ModelName, ModelInfo> = {
  opus: { plan: "claude", id: OPUS, short: "Opus 5.6", name: "Opus 5.6", main: true },
  sonnet: { plan: "claude", id: SONNET, short: "Sonnet 5.6", name: "Sonnet 5.6", main: true },
  haiku: { plan: "claude", id: HAIKU, short: "Haiku 5.5", name: "Haiku 5.5", main: false },
  astra: { plan: "chatgpt", id: "gpt-6.3-astra", short: "Astra", name: "GPT-6.3 Astra", main: true, window: 400_000 },
  sol: { plan: "chatgpt", id: "gpt-6.2-sol", short: "Sol", name: "GPT-6.2 Sol", main: true, window: 628_000 },
  terra: { plan: "chatgpt", id: "gpt-6.1-terra", short: "Terra", name: "GPT-6.1 Terra", main: false },
};
export const MODEL_NAMES = Object.keys(MODELS) as [ModelName, ...ModelName[]];
export const modelsOf = (plan: Plan): ModelName[] => MODEL_NAMES.filter((name) => MODELS[name].plan === plan);

export interface ModelChoice {
  model: ModelName;
  effort: Effort;
}

/** What a model is chosen for: the main chat, and a worker by how hard its work is. */
export const WORKER_ROLES = ["everyday", "light", "hard"] as const;
export type WorkerRole = (typeof WORKER_ROLES)[number];
export type Role = "main" | WorkerRole;
export type RoleChoices = Record<Role, ModelChoice>;
export type ModelSettings = Record<Plan, RoleChoices>;

/** Until the user chooses (the `models` configuration key). */
export const DEFAULT_MODELS: ModelSettings = {
  claude: { main: { model: "opus", effort: "low" }, everyday: { model: "sonnet", effort: "medium" }, light: { model: "sonnet", effort: "low" }, hard: { model: "opus", effort: "medium" } },
  chatgpt: { main: { model: "astra", effort: "medium" }, everyday: { model: "sol", effort: "high" }, light: { model: "sol", effort: "medium" }, hard: { model: "astra", effort: "high" } },
};

/** How a worker's model is shown to the user: "Sonnet 5.6 medium". */
export const modelLabel = (model: ModelName, effort: Effort): string => `${MODELS[model].short} ${effort === "xhigh" ? "extra high" : effort}`;

/** For a session that began when its instructions still had it name a worker's model: it keeps those until it is replaced. */
export const ROLES_NOTE =
  "How workers are started has changed, and this replaces what your instructions say of choosing a worker's model and effort. Give start_session a role: everyday for most work, light for a known edit with no planning, hard for the hardest and broadest problems. The user has set in Settings, Models what each role runs on. Leave model and effort out unless the user asks for one in the message you are answering.";

/** The kind of work a model stands for, where a name of another plan has to be translated: an agent's file, or a worker from before its Clot changed plan. */
export const roleOfModel = (model: ModelName): WorkerRole => (model === "opus" || model === "astra" ? "hard" : model === "haiku" || model === "terra" ? "light" : "everyday");

const EFFORT_WORDS: Record<Effort, string> = { low: "low", medium: "medium", high: "(?<!extra[ -])high", xhigh: "(?:xhigh|extra[ -]high)" };
/** Words that take back what follows them. */
const NOT = /(?:\b(?:not|no|never|without|avoid|except|than|instead of)|n['’]t)(?:\s+[\w-]+){0,2}\s+$/iu;

/**
 * Of the model and effort a tool call names, those the user's own words ask for: a Clot may not pass over what the user has set. Only a
 * plain request counts ("use Opus", "on Haiku at high effort"). Where the words could mean something else the role's choice stays, and the
 * Clot is told, so it can ask.
 */
export function namedByUser(text: string, a: { model?: ModelName; effort?: Effort }): { model?: ModelName; effort?: Effort } {
  const says = (pattern: string) => [...text.matchAll(new RegExp(pattern, "giu"))].some((match) => !NOT.test(text.slice(0, match.index)));
  const name = (model: string) => `(?<![\\p{L}\\p{N}])(?:claude[ -]|gpt-[\\d.]+[ -])?${model}(?![\\p{L}\\p{N}])(?:[ -]\\d[\\d.-]*)?`;
  const model = a.model;
  const alone = text.trim().split(/\s+/).length <= 3;
  const wantsModel =
    model !== undefined &&
    (says(`\\b(?:use|using|with|on|via|try|want|pick|choose|run|prefer|let|have|to)\\s+(?:an?\\s+|the\\s+)?${name(model)}(?!\\s+(?:bug|issue|error|file|codec|format|support|test|page|docs)\\b)`) ||
      says(`${name(model)}(?:\\s+(?:worker|please|for (?:this|that|it))\\b|[ ,]+(?:at |on )?(?:low|medium|high|xhigh|extra[ -]high)\\b)`) ||
      (alone && says(name(model))));
  const word = a.effort && EFFORT_WORDS[a.effort];
  const wantsEffort =
    word !== undefined &&
    (says(`\\b${word}\\s+(?:effort|reasoning|thinking)\\b`) ||
      says(`\\beffort\\s*(?:of|to|at|on|:|=)?\\s*${word}\\b`) ||
      MODEL_NAMES.some((one) => says(`${name(one)}[ ,]+(?:at |on )?${word}\\b`)));
  return { ...(wantsModel ? { model } : {}), ...(wantsEffort ? { effort: a.effort } : {}) };
}

/** What a new worker runs on: its role's choice, unless the user asked for a model or an effort. A text says why not. */
export function chooseWorker(plan: Plan, choices: RoleChoices, a: { role?: WorkerRole; model?: ModelName; effort?: Effort }): ModelChoice | string {
  const role = a.role ?? "everyday";
  if (!WORKER_ROLES.includes(role)) return `the role is ${WORKER_ROLES.join(", ")}`;
  if (a.effort !== undefined && !EFFORTS.includes(a.effort)) return `the effort is ${EFFORTS.join(", ")}`;
  if (a.model !== undefined && MODELS[a.model]?.plan !== plan) return `this Clot runs on a ${PLAN_NAMES[plan]} plan, whose models are ${modelsOf(plan).join(", ")}; leave the model out and give a role`;
  return { model: a.model ?? choices[role].model, effort: a.effort ?? choices[role].effort };
}
