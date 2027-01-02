import { beforeEach, describe, expect, it } from "vitest";

import { sdkWriteReviewer, type ReviewInput } from "../src/composio/reviewer.js";
import type { Ask } from "../src/engine/ask-model.js";

const input: ReviewInput = { clot: "graphite", toolkit: "linear", account: "linear:main", audience: "team", slug: "LINEAR_CREATE_ISSUE", description: "Creates an issue.", args: {}, outsiderTurn: false, targetCreatedByClot: "unknown" };
/** What a question to a model comes back with: nothing of it where the call failed before a result. */
let answer: Awaited<ReturnType<Ask>>;

beforeEach(() => void (answer = {}));

describe("the cost of the reviewers' calls", () => {
  const costs: [number, string | null][] = [];
  const reviewer = sdkWriteReviewer((usd, clot) => void costs.push([usd, clot]), async () => answer);
  beforeEach(() => void (costs.length = 0));

  it("is reported with the Clot the call is for", async () => {
    answer = { output: { verdict: "run", reason: "A private note." }, costUsd: 0.004 };
    expect(await reviewer.review(input)).toMatchObject({ verdict: "run" });
    expect(costs).toEqual([[0.004, "graphite"]]);
  });

  it("is reported even when the answer did not fit, and not at all when the call failed before a result", async () => {
    answer = { costUsd: 0.001 };
    expect(await reviewer.review(input)).toMatchObject({ verdict: "ask" });
    answer = {};
    expect(await reviewer.review(input)).toMatchObject({ verdict: "ask" });
    expect(costs).toEqual([[0.001, "graphite"]]);
  });
});
