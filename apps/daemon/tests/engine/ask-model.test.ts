import { describe, expect, it } from "vitest";
import { buildReviewPrompt as buildBrowser, REVIEWER_SCHEMA as BROWSER_SCHEMA, REVIEWER_SYSTEM_PROMPT as BROWSER_RULES, sdkBrowserReviewer } from "../../src/browser/reviewer.js";
import { NO_ANSWER, REVIEWER_SYSTEM_PROMPT as WRITE_RULES, sdkWriteReviewer, type ReviewInput } from "../../src/composio/reviewer.js";
import { AskModel, MAX_CONCURRENT_CALLS } from "../../src/engine/ask-model.js";
import type { EngineHub } from "../../src/engine/events.js";

const tokens = { input: 1_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
/** The engine with recorded answers, one for each question of a session. */
function engine(answers: (string | Error | "hang")[], ready = true) {
  const made: any[] = [];
  const asked: string[] = [];
  const deleted: string[] = [];
  const written: Record<string, string>[] = [];
  const hub = {
    engine: { onDown: () => undefined, ready: async () => undefined },
    api: async (method: string, at: string, o: { body?: any; signal?: AbortSignal } = {}) => {
      if (method === "DELETE") return void deleted.push(at);
      if (at === "/api/session") return made.push(o.body), { data: { id: `ses_${made.length}` } };
      asked.push(o.body.prompt);
      const answer = answers.shift()!;
      if (answer === "hang") return new Promise(() => undefined);
      if (answer instanceof Error) throw answer;
      return { data: { text: answer, tokens } };
    },
  } as unknown as EngineHub;
  const model = new AskModel({ hub, rules: [BROWSER_RULES, WRITE_RULES], ready: () => ready, write: async (_folder, files) => void written.push(files), log: () => undefined });
  return { ask: model.ask, made, asked, deleted, written };
}

const click = { action: "click" as const, element: { role: "button", name: "Buy" }, url: "https://shop.example/", title: "", intent: "Buy it" } as unknown as Parameters<typeof buildBrowser>[0];
const write: ReviewInput = { clot: "x", slug: "LINEAR_ARCHIVE_ISSUE", description: "Archives.", args: {}, account: "linear:a", toolkit: "linear", audience: "team", outsiderTurn: false, targetCreatedByClot: false };
const HIGH = '{"rating":"high","reason":"it buys something"}';

describe("the reviewers' questions on the engine", () => {
  it("are judged by rules apart from the text, in a session of their own that goes again", async () => {
    const e = engine([HIGH]);
    const booked: [number, string | null][] = [];
    expect(await sdkBrowserReviewer((usd, clot) => void booked.push([usd, clot]), e.ask).review("x", click)).toEqual({ rating: "high", reason: "it buys something" });
    expect(e.made[0]).toMatchObject({ model: { providerID: "claude-agent", id: "haiku", variant: "medium" }, location: { directory: "/engine/reviews" } });
    expect(e.written[0]![`.opencode/agents/${e.made[0].agent}.md`]).toContain(BROWSER_RULES);
    expect(e.asked[0]).toContain(buildBrowser(click));
    expect(e.asked[0]).toContain(JSON.stringify(BROWSER_SCHEMA));
    expect(e.asked[0]).not.toContain(BROWSER_RULES.slice(0, 60));
    expect(e.deleted).toEqual(["/api/session/ses_1"]);
    expect(booked).toEqual([[0.5, "x"]]);
  });

  it("are asked once more where the answer does not fit, and both are booked", async () => {
    const e = engine(['{"verdict":"maybe","reason":"x"}', '```json\n{"verdict":"run","reason":"its own tidying"}\n```']);
    let usd = 0;
    expect(await sdkWriteReviewer((cost) => void (usd += cost), e.ask).review(write)).toEqual({ verdict: "run", reason: "its own tidying" });
    expect(e.asked).toHaveLength(2);
    expect(usd).toBe(1);
  });

  it.each([
    ["words around the JSON", [`Sure: ${HIGH}`, `${HIGH} Done.`]],
    ["a wrong shape twice", ['{"rating":"low"}', '{"rating":"none","reason":"x"}']],
    ["a try at a tool, which comes back as nothing", ["", ""]],
    ["a failed call", [new Error("500")]],
  ])("give no output for %s, and the reviewers then refuse or ask", async (_what, answers) => {
    expect((await engine([...answers]).ask({ prompt: "p", model: "claude-haiku-5-5", effort: "medium", systemPrompt: BROWSER_RULES, schema: BROWSER_SCHEMA })).output).toBeUndefined();
    await expect(sdkBrowserReviewer(() => undefined, engine([...answers]).ask).review("x", click)).rejects.toThrow("no clear answer");
    expect(await sdkWriteReviewer(() => undefined, engine([...answers]).ask).review(write)).toEqual(NO_ANSWER);
  });

  it("give no output when they take too long, or the engine is not there", async () => {
    const call = { prompt: "p", model: "claude-haiku-5-5", effort: "medium" as const, systemPrompt: BROWSER_RULES, schema: BROWSER_SCHEMA, timeoutMs: 30 };
    const e = engine(["hang"]);
    expect(await e.ask(call)).toEqual({});
    expect(e.deleted).toHaveLength(1);
    const away = engine([HIGH], false);
    expect(await away.ask(call)).toEqual({});
    expect(away.made).toEqual([]);
  });
});

describe("how many questions run at once", () => {
  /** An engine whose answers wait to be let go, each failing or not. */
  function held(fail: boolean) {
    const count = { active: 0, peak: 0, started: 0 };
    const release: (() => void)[] = [];
    const hub = {
      engine: { onDown: () => undefined, ready: async () => undefined },
      api: async (method: string, at: string) => {
        if (method === "DELETE") return;
        if (at === "/api/session") return { data: { id: "ses" } };
        count.started++;
        count.peak = Math.max(count.peak, ++count.active);
        try {
          await new Promise<void>((resolve) => release.push(resolve));
          if (fail) throw new Error("boom");
          return { data: { text: "true", tokens } };
        } finally {
          count.active--;
        }
      },
    } as unknown as EngineHub;
    const { ask } = new AskModel({ hub, rules: ["R"], ready: () => true, write: async () => undefined, log: () => undefined });
    const call = () => ask({ prompt: "p", model: "claude-haiku-5-5", effort: "low", systemPrompt: "R", schema: { type: "boolean" } });
    return { call, count, release };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  async function drain({ count, release }: ReturnType<typeof held>, total: number) {
    while (release.length > 0 || count.started < total) {
      release.shift()?.();
      await tick();
    }
  }

  it("is the limit, and the rest queue", async () => {
    const e = held(false);
    const total = MAX_CONCURRENT_CALLS + 3;
    const answers = Array.from({ length: total }, e.call);
    await tick();
    expect(e.count.started).toBe(MAX_CONCURRENT_CALLS);
    e.release.shift()!();
    await tick();
    expect(e.count.started).toBe(MAX_CONCURRENT_CALLS + 1);
    await drain(e, total);
    expect((await Promise.all(answers)).every((answer) => answer.output === true)).toBe(true);
    expect(e.count.peak).toBe(MAX_CONCURRENT_CALLS);
  });

  it("frees the place of one that fails", async () => {
    const e = held(true);
    const total = MAX_CONCURRENT_CALLS + 1;
    const answers = Array.from({ length: total }, e.call);
    await tick();
    await drain(e, total);
    expect((await Promise.all(answers)).map((answer) => answer.output)).toEqual(Array(total).fill(undefined));
    expect(e.count.started).toBe(total);
  });
});
