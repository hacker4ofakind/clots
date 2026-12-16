import { beforeEach, describe, expect, it, vi } from "vitest";

const answer = vi.hoisted(() => ({ messages: [] as unknown[], fail: false }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () =>
    (async function* () {
      if (answer.fail) throw new Error("boom");
      for (const message of answer.messages) yield message;
    })(),
}));

import { sdkWriteReviewer, type ReviewInput } from "../src/composio/reviewer.js";

const input: ReviewInput = { clot: "graphite", toolkit: "linear", account: "linear:main", audience: "team", slug: "LINEAR_CREATE_ISSUE", description: "Creates an issue.", args: {}, outsiderTurn: false, targetCreatedByClot: "unknown" };
const result = (output: unknown, cost?: number, subtype = "success") => [{ type: "result", subtype, structured_output: output, ...(cost === undefined ? {} : { total_cost_usd: cost }) }];

beforeEach(() => {
  answer.fail = false;
  answer.messages = [];
});

describe("the cost of the reviewers' calls", () => {
  const costs: [number, string | null][] = [];
  const reviewer = sdkWriteReviewer((usd, clot) => void costs.push([usd, clot]));
  beforeEach(() => void (costs.length = 0));

  it("is reported with the Clot the call is for", async () => {
    answer.messages = result({ verdict: "run", reason: "A private note." }, 0.004);
    expect(await reviewer.review(input)).toMatchObject({ verdict: "run" });
    expect(costs).toEqual([[0.004, "graphite"]]);
  });

  it("is reported even when the answer did not fit, and not at all when the call failed before a result", async () => {
    answer.messages = result(undefined, 0.001, "error_max_structured_output_retries");
    expect(await reviewer.review(input)).toMatchObject({ verdict: "ask" });
    answer.fail = true;
    expect(await reviewer.review(input)).toMatchObject({ verdict: "ask" });
    expect(costs).toEqual([[0.001, "graphite"]]);
  });
});
