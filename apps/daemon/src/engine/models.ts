import { MODEL_NAMES, MODELS, PLAN_NAMES, type ModelChoice, type Plan } from "../models.js";

/** A model of the engine, with how hard it thinks. */
export interface EngineModel {
  providerID: string;
  id: string;
  /** "" for a model that has no such choice, or to leave it at the provider's own. */
  variant: string;
}

/** OpenCode's provider for each plan. */
export const PROVIDERS: Record<Plan, string> = { claude: "claude-agent", chatgpt: "openai" };
export const planOfProvider = (providerID: string): Plan => (providerID === PROVIDERS.claude ? "claude" : "chatgpt");

/** Claude's provider knows a model by its rank alone; which version that is, `CLAUDE_VERSIONS` says. */
const engineId = (model: ModelChoice["model"]): string => (MODELS[model].plan === "claude" ? model : MODELS[model].id);

export const engineModel = ({ model, effort }: ModelChoice): EngineModel => ({ providerID: PROVIDERS[MODELS[model].plan], id: engineId(model), variant: effort });

/** The engine's model for a turn, which names it by the provider's full ID. */
export function engineModelOf(id: string, effort: string): EngineModel {
  const model = MODEL_NAMES.find((name) => MODELS[name].id === id);
  return model ? { providerID: PROVIDERS[MODELS[model].plan], id: engineId(model), variant: effort } : { providerID: PROVIDERS.chatgpt, id, variant: effort };
}

/** The full ID of a model the engine names, as `MODELS` has it. */
export const fullId = (id: string): string => {
  const model = MODEL_NAMES.find((name) => engineId(name) === id);
  return model ? MODELS[model].id : id;
};

/** Holds Claude Code's ranks to the versions `MODELS` names, whatever a newer Claude Code takes them for. */
export const CLAUDE_VERSIONS: Record<string, string> = {
  ANTHROPIC_DEFAULT_OPUS_MODEL: MODELS.opus.id,
  ANTHROPIC_DEFAULT_SONNET_MODEL: MODELS.sonnet.id,
  ANTHROPIC_DEFAULT_HAIKU_MODEL: MODELS.haiku.id,
};

export const notOffered = (model: EngineModel): string => `the ${PLAN_NAMES[planOfProvider(model.providerID)]} plan does not offer ${fullId(model.id)}: choose another model under Settings › Models`;
