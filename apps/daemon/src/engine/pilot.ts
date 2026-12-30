import type { WorkerModel } from "../types.js";

/** A model of the engine, with how hard it thinks. */
export interface EngineModel {
  providerID: string;
  id: string;
  /** "" for a model that has no such choice. */
  variant: string;
  /** How it is shown: "Astra high". */
  label: string;
}

const openai = (id: string, variant: string, name: string): EngineModel => ({ providerID: "openai", id, variant, label: `${name} ${variant}` });

/** The test Clot's models, by the names the tools use today. The effort a call names is not looked at. */
export const PILOT_MODELS: Record<"main" | WorkerModel, EngineModel> = {
  main: openai("gpt-6.3-astra", "medium", "Astra"),
  opus: openai("gpt-6.3-astra", "high", "Astra"),
  sonnet: openai("gpt-6.2-sol", "high", "Sol"),
  haiku: openai("gpt-6.2-sol", "medium", "Sol"),
};
export type EngineModels = typeof PILOT_MODELS;
