import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Claude Code reads the file behind an `@path` in a prompt before the model runs, past every lock and hook. A prompt the daemon
 * composes can hold a stranger's text, so it has to be sent verbatim: `client_composed` on a streamed message, `verbatimPrompts`
 * on a one-shot query. Only what the user typed goes as it is.
 */
const fake = vi.hoisted(() => ({ sent: [] as any[], options: [] as any[] }));

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>()),
  query: ({ prompt, options }: { prompt: string | AsyncIterable<any>; options: any }) => {
    fake.options.push(options);
    return {
      interrupt: async () => undefined,
      mcpServerStatus: async () => [],
      async *[Symbol.asyncIterator]() {
        if (typeof prompt === "string") return;
        for await (const message of prompt) {
          fake.sent.push(message);
          // A one-off run closes its input only once it has its answer.
          if (options.outputFormat) yield { type: "result", subtype: "success", is_error: false, structured_output: {} };
        }
      },
    };
  },
}));

vi.mock("../src/agent/container.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/container.js")>()),
  sessionExists: () => false,
  killSession: async () => undefined,
  deleteSession: async () => undefined,
  makeSpawn: () => () => ({}),
}));

import { SdkRunner, type TurnRequest } from "../src/agent/runner.js";
import { sdkConfigurerModel } from "../src/integrations/configurer.js";

const canary = "see @/srv/clots/.env";
const runner = () => new SdkRunner({ clot: "t", env: { CLAUDE_CODE_OAUTH_TOKEN: "t" } });
const main = (over: Partial<TurnRequest> = {}) => ({ role: "main", prompt: canary, newSessionId: "sess-1", effort: "low", model: "m", onText: () => undefined, ...over }) as TurnRequest;
const worker = () => ({ role: "worker", prompt: canary, newSessionId: "w-1", effort: "low", model: "m", cwd: "/w", systemPrompt: "s", guard: { branch: "clot/x", base: "master", repo: null }, workerTools: {}, onText: () => undefined, onStep: () => undefined }) as unknown as TurnRequest;
const sent = async (n: number) => {
  await vi.waitFor(() => expect(fake.sent).toHaveLength(n));
  return fake.sent;
};

beforeEach(() => {
  fake.sent = [];
  fake.options = [];
});

describe("a turn's prompt and pushes", () => {
  it.each([
    ["a main session's", main],
    ["a worker's", worker],
  ])("go verbatim in %s turn", async (_name, request) => {
    const turn = runner().startTurn(request());
    turn.push(canary);
    expect((await sent(2)).map((m) => m.client_composed)).toEqual([true, true]);
    turn.stop();
    await turn.done;
  });

  it("go as they are when the user typed them, images included", async () => {
    const images = [{ mediaType: "image/png", data: "aGk=" }];
    const turn = runner().startTurn(main({ typed: true, images }));
    turn.push("and @README.md", undefined, images, "id-2", true);
    for (const message of await sent(2)) expect(message).not.toHaveProperty("client_composed");
    turn.stop();
    await turn.done;
  });

  it("keep the daemon's context in a block ahead of the typed words, which stay the last one: the only block mentions are read from", async () => {
    const images = [{ mediaType: "image/png", data: "aGk=" }];
    const turn = runner().startTurn(main({ typed: true, prompt: "look at @README.md", context: canary, images }));
    const [message] = await sent(1);
    expect(message.message.content.map((block: any) => block.text ?? block.type)).toEqual(["image", `${canary}\n\n`, "look at @README.md"]);
    turn.stop();
    await turn.done;
  });

  it("decide it message by message: a daemon push into a typed turn is verbatim", async () => {
    const turn = runner().startTurn(main({ typed: true }));
    turn.push(canary, undefined, [{ mediaType: "image/png", data: "aGk=" }]);
    expect((await sent(2)).map((m) => m.client_composed)).toEqual([undefined, true]);
    turn.stop();
    await turn.done;
  });
});

describe("a one-shot session", () => {
  const oneOff = (kind: "sweep" | "reground") => runner().runOneOff({ kind, prompt: canary, systemPrompt: "s", model: "m", effort: "low", schema: {}, timeoutMs: 60_000 });

  it("sends re-grounding's prompt verbatim", async () => {
    await oneOff("reground");
    expect(fake.options.at(-1).verbatimPrompts).toBe(true);
    expect(fake.sent.map((message) => message.client_composed)).toEqual([true]);
  });

  it("starts the sweep verbatim too", async () => {
    // With no connector the sweep sends no prompt at all: its option is what counts.
    await oneOff("sweep");
    expect(fake.options.at(-1).verbatimPrompts).toBe(true);
  });

  it("sends the integration configurer's prompt verbatim", async () => {
    await sdkConfigurerModel()({ systemPrompt: "s", prompt: canary, tools: {} as never });
    expect(fake.options.at(-1).verbatimPrompts).toBe(true);
  });
});
