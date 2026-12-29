import type { Effort, WorkerModel } from "./types.js";

/** A change of this model must rerun `scripts/spike-judge-fork.ts`. */
export const OPUS = "claude-opus-5-6";
export const SONNET = "claude-sonnet-5-6";
export const HAIKU = "claude-haiku-5-5";

/** The model a worker is started with, by the name the main session gives it. */
export const WORKER_MODELS: Record<WorkerModel, string> = { opus: OPUS, sonnet: SONNET, haiku: HAIKU };

const NAMES: Record<WorkerModel, string> = { opus: "Opus 5.6", sonnet: "Sonnet 5.6", haiku: "Haiku 5.5" };

/** Every turn of a main session runs at this; work that needs more is a worker's. */
export const MAIN_EFFORT = "low" satisfies Effort;

/** How a worker's model is shown to the user: "Sonnet 5.6 medium". */
export function modelLabel(model: WorkerModel, effort: Effort): string {
  return `${NAMES[model]} ${effort}`;
}

/** One step cheaper, for a worker's model and effort while usage is tight. Sonnet medium and Haiku stay as they are. */
export const CHEAPER_WORKERS: [string, string][] = [
  ["Opus medium", "Opus low"],
  ["Opus low", "Sonnet medium"],
];
