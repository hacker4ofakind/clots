import { describe, expect, it } from "vitest";
import { engineModel, engineModelOf, fullId } from "../../src/engine/models.js";
import { costOf } from "../../src/engine/prices.js";
import { MODEL_NAMES, MODELS } from "../../src/models.js";

const million = { input: 1_000_000, output: 1_000_000, reasoning: 0, cache: { read: 1_000_000, write: 1_000_000 } };

describe("the engine's models", () => {
  it("go there and back: what a turn reports is an ID the daemon knows", () => {
    for (const model of MODEL_NAMES) {
      const there = engineModelOf(MODELS[model].id, "high");
      expect(there).toEqual(engineModel({ model, effort: "high" }));
      expect(there.providerID).toBe(MODELS[model].plan === "claude" ? "claude-agent" : "openai");
      expect(fullId(there.id)).toBe(MODELS[model].id);
    }
  });

  it("each have a price, by either name", () => {
    for (const model of MODEL_NAMES) {
      const cost = costOf(engineModel({ model, effort: "low" }).id, million);
      expect(cost).toBeGreaterThan(0);
      expect(costOf(MODELS[model].id, million)).toBe(cost);
    }
    expect(costOf("opus", million)).toBeCloseTo(4 + 20 + 0.2 + 8);
    // Haiku's long price begins earlier than that of OpenAI's models.
    expect(costOf("haiku", { ...million, input: 90_000, output: 0, cache: { read: 0, write: 0 } })).toBeCloseTo(0.009);
    expect(costOf("haiku", { ...million, input: 110_000, output: 0, cache: { read: 0, write: 0 } })).toBeCloseTo(0.055);
    expect(costOf("gpt-unknown", million)).toBe(0);
  });
});
