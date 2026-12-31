import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startScriptedModel, type ScriptedModel } from "../helpers/scripted-model.js";

let model: ScriptedModel;
beforeEach(async () => {
  model = await startScriptedModel();
});
afterEach(() => model.close());

/** The data lines of a streamed answer. */
async function stream(path: string, body: unknown): Promise<Record<string, any>[]> {
  const response = await fetch(`${model.local}${path}`, { method: "POST", body: JSON.stringify({ stream: true, ...(body as object) }) });
  const text = await response.text();
  return text.split("\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
}

const PROMPT = 'Do it. CALL [{"name":"read","args":{"path":"a"}}] END CALL [{"name":"glob","args":{"pattern":"*"}},{"name":"grep","args":{"pattern":"x"}}] END';

describe("OpenAI's API", () => {
  const ask = (input: unknown[]) => stream("/v1/responses", { model: "gpt", input, tools: [] });
  const calls = (events: Record<string, any>[]) => events.at(-1)!.response.output.filter((o: any) => o.type === "function_call").map((o: any) => [o.name, JSON.parse(o.arguments)]);
  const user = { role: "user", content: [{ type: "input_text", text: PROMPT }] };

  it("makes one call, then two at once after its result, then echoes", async () => {
    const one = await ask([user]);
    expect(calls(one)).toEqual([["read", { path: "a" }]]);
    const first = [{ type: "function_call", call_id: "1", name: "read", arguments: "{}" }, { type: "function_call_output", call_id: "1", output: "A" }];
    expect(calls(await ask([user, ...first]))).toEqual([["glob", { pattern: "*" }], ["grep", { pattern: "x" }]]);
    const second = [{ type: "function_call", call_id: "2", name: "glob", arguments: "{}" }, { type: "function_call", call_id: "3", name: "grep", arguments: "{}" }, { type: "function_call_output", call_id: "2", output: "B" }, { type: "function_call_output", call_id: "3", output: "C" }];
    const last = await ask([user, ...first, ...second]);
    expect(last.find((e) => e.type === "response.output_text.done")!.text).toBe("ECHO Do it.");
  });

  it("calls a freeform tool with its text", async () => {
    const text = 'CALL [{"name":"patch","args":"*** Begin Patch"}] END';
    const events = await stream("/v1/responses", { model: "gpt", input: [{ role: "user", content: text }], tools: [{ type: "custom", name: "patch" }] });
    expect(events.at(-1)!.response.output[0]).toMatchObject({ type: "custom_tool_call", name: "patch", input: "*** Begin Patch" });
  });
});

describe("Anthropic's API", () => {
  const ask = (messages: unknown[]) => stream("/v1/messages", { model: "claude", messages, tools: [{ name: "mcp__opencode__read" }, { name: "mcp__opencode__glob" }, { name: "mcp__opencode__grep" }] });
  const calls = (events: Record<string, any>[]) => events.filter((e) => e.content_block?.type === "tool_use").map((e) => e.content_block.name);

  it("makes one call, then two at once after its result, then echoes", async () => {
    const user = { role: "user", content: [{ type: "text", text: PROMPT }] };
    expect(calls(await ask([user]))).toEqual(["mcp__opencode__read"]);
    const first = [{ role: "assistant", content: [{ type: "tool_use", id: "1", name: "read", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "A" }] }];
    expect(calls(await ask([user, ...first]))).toEqual(["mcp__opencode__glob", "mcp__opencode__grep"]);
    const second = [{ role: "assistant", content: [{ type: "tool_use", id: "2", name: "glob", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "2", content: "B" }] }];
    const last = await ask([user, ...first, ...second]);
    expect(last.filter((e) => e.delta?.type === "text_delta").map((e) => e.delta.text).join("")).toBe("ECHO Do it.");
  });

  it("keeps what it was sent", async () => {
    await ask([{ role: "user", content: "hello" }]);
    expect(model.requests.at(-1)).toMatchObject({ api: "anthropic", model: "claude", prompt: "hello" });
  });
});
