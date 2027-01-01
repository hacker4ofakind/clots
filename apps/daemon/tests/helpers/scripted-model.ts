import { execFileSync } from "node:child_process";
import http from "node:http";

/**
 * A stand-in for a model, for tests against the real engine: it speaks OpenAI's Responses API and Anthropic's Messages API, both
 * streamed. What it does is in the prompt: each `CALL [{"name","args"}] END` is one reply with those tool calls, in the order they
 * are written, and when none is left it answers `ECHO` and the prompt without them. No paid call is made.
 *
 * Also understood in a prompt: `SLOW <ms>` waits before the answer's end; `STATUS <code>` answers with that HTTP error.
 */

export interface ModelRequest {
  api: "openai" | "anthropic";
  model: string;
  /** The names of the tools it was offered, as they were sent. */
  tools: string[];
  /** The last thing said to it that is not a tool's result. */
  prompt: string;
  /** Results of the calls made since that prompt, as text. */
  results: string[];
  /** What it was signed with. */
  token: string;
  /** The whole request. */
  body: Record<string, any>;
}

export interface Call {
  name: string;
  /** A freeform tool takes its text as it is. */
  args: unknown;
}

export interface ModelReply {
  text?: string;
  calls?: Call[];
  /** Waited after the text was sent, before the reply ends. */
  slowMs?: number;
  status?: number;
  /** Why Claude's reply ended, when not the usual reason: "max_tokens" for one cut off at its limit. */
  stop?: string;
  /** What the reply says its request held, in tokens. */
  inputTokens?: number;
  headers?: Record<string, string>;
}

export interface ScriptedModel {
  port: number;
  /** The address as this machine reaches it. */
  local: string;
  /** The address as a container reaches it (made with `--add-host host.docker.internal:host-gateway`). */
  url: string;
  requests: ModelRequest[];
  /** Looked at first; undefined leaves the answer to the prompt. */
  answer?: (request: ModelRequest) => ModelReply | undefined;
  close(): Promise<void>;
}

const CALL = /CALL\s+(\[[\s\S]*?\])\s+END/g;

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.filter((part) => typeof part?.text === "string").map((part) => part.text).join("\n") : "";

/** What a conversation comes down to: its last prompt, the rounds of calls made since, and their results. */
interface Position {
  prompt: string;
  rounds: number;
  results: string[];
}

function openaiPosition(input: unknown): Position {
  const at: Position = { prompt: "", rounds: 0, results: [] };
  if (typeof input === "string") return { ...at, prompt: input };
  let calling = false;
  for (const item of input as Record<string, any>[]) {
    if (item.role === "user") Object.assign(at, { prompt: textOf(item.content), rounds: 0, results: [] });
    const call = item.type === "function_call" || item.type === "custom_tool_call";
    if (call && !calling) at.rounds += 1;
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") at.results.push(typeof item.output === "string" ? item.output : textOf(item.output));
    // Reasoning and text between two calls of one reply do not end it; a result does.
    calling = call || (calling && item.type === "reasoning");
  }
  return at;
}

function anthropicPosition(messages: Record<string, any>[]): Position {
  const at: Position = { prompt: "", rounds: 0, results: [] };
  for (const { role, content } of messages) {
    const parts: Record<string, any>[] = Array.isArray(content) ? content : [];
    if (role === "assistant" && parts.some((part) => part.type === "tool_use")) at.rounds += 1;
    if (role !== "user") continue;
    const results = parts.filter((part) => part.type === "tool_result");
    if (results.length > 0) at.results.push(...results.map((part) => textOf(part.content)));
    else Object.assign(at, { prompt: textOf(content), rounds: 0, results: [] });
  }
  return at;
}

function scripted(at: Position): ModelReply {
  const status = /STATUS (\d+)/.exec(at.prompt);
  if (status) return { status: Number(status[1]) };
  const rounds = [...at.prompt.matchAll(CALL)].map((match) => JSON.parse(match[1]!) as Call[]);
  if (at.rounds < rounds.length) return { calls: rounds[at.rounds]! };
  const slow = /SLOW (\d+)/.exec(at.prompt);
  return { text: `ECHO ${at.prompt.replace(CALL, "").trim()}`, ...(slow ? { slowMs: Number(slow[1]) } : {}) };
}

/** Docker's default bridge as this machine has it, which is what `host-gateway` means. Node does not list it while no container uses it. */
const bridgeAddress = (): string => execFileSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" }).trim();

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startScriptedModel(): Promise<ScriptedModel> {
  let ids = 0;
  const id = (prefix: string) => `${prefix}_${process.pid}_${(ids += 1)}`;
  const model: Omit<ScriptedModel, "port" | "local" | "url" | "close"> = { requests: [] };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const json = (status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const path = (req.url ?? "").split("?")[0]!;
    const api = path.endsWith("/responses") ? "openai" : path.endsWith("/messages") ? "anthropic" : undefined;
    if (path.endsWith("/count_tokens")) return json(200, { input_tokens: Math.ceil(raw.length / 4) });
    if (api === undefined || req.method !== "POST") return json(404, { error: { type: "not_found_error", message: `No ${path} here` } });

    const body = JSON.parse(raw) as Record<string, any>;
    const at = api === "openai" ? openaiPosition(body.input) : anthropicPosition(body.messages);
    const request: ModelRequest = { api, model: body.model, tools: (body.tools ?? []).map((tool: { name?: string; type: string }) => tool.name ?? tool.type), prompt: at.prompt, results: at.results, token: String(req.headers.authorization ?? req.headers["x-api-key"] ?? "").replace(/^Bearer /i, ""), body };
    model.requests.push(request);
    const reply = (model as ScriptedModel).answer?.(request) ?? scripted(at);
    const inputTokens = reply.inputTokens ?? Math.ceil(raw.length / 4);
    if (reply.status !== undefined) {
      const type = reply.status === 429 ? "rate_limit_error" : reply.status === 401 ? "authentication_error" : "api_error";
      return void res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers }).end(JSON.stringify({ type: "error", error: { type, message: `scripted ${reply.status}` } }));
    }

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...reply.headers });
    let sequence = 0;
    const send = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...(api === "openai" ? { sequence_number: (sequence += 1) } : {}), ...data })}\n\n`);
    const pieces = (text: string) => text.match(/[\s\S]{1,40}/g) ?? [];

    if (api === "openai") {
      const freeform = new Set((body.tools ?? []).filter((tool: { type: string }) => tool.type === "custom").map((tool: { name: string }) => tool.name));
      const response = { id: id("resp"), object: "response", created_at: Math.floor(Date.now() / 1000), model: body.model, status: "in_progress", output: [] as unknown[] };
      send("response.created", { response });
      if (reply.text !== undefined) {
        const item = { id: id("msg"), type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply.text, annotations: [] }] };
        const index = response.output.length;
        const where = { item_id: item.id, output_index: index, content_index: 0 };
        send("response.output_item.added", { output_index: index, item: { ...item, status: "in_progress", content: [] } });
        send("response.content_part.added", { ...where, part: { type: "output_text", text: "", annotations: [] } });
        for (const delta of pieces(reply.text)) send("response.output_text.delta", { ...where, delta });
        if (reply.slowMs) await wait(reply.slowMs);
        send("response.output_text.done", { ...where, text: reply.text });
        send("response.content_part.done", { ...where, part: item.content[0] });
        send("response.output_item.done", { output_index: index, item });
        response.output.push(item);
      }
      for (const call of reply.calls ?? []) {
        const index = response.output.length;
        const custom = freeform.has(call.name);
        const input = typeof call.args === "string" ? call.args : JSON.stringify(call.args);
        const item = custom
          ? { id: id("ctc"), type: "custom_tool_call", call_id: id("call"), name: call.name, input, status: "completed" }
          : { id: id("fc"), type: "function_call", call_id: id("call"), name: call.name, arguments: input, status: "completed" };
        const kind = custom ? "custom_tool_call_input" : "function_call_arguments";
        send("response.output_item.added", { output_index: index, item: { ...item, ...(custom ? { input: "" } : { arguments: "" }), status: "in_progress" } });
        send(`response.${kind}.delta`, { item_id: item.id, output_index: index, delta: input });
        send(`response.${kind}.done`, { item_id: item.id, output_index: index, ...(custom ? { input } : { arguments: input }) });
        send("response.output_item.done", { output_index: index, item });
        response.output.push(item);
      }
      const usage = { input_tokens: inputTokens, output_tokens: 20, total_tokens: inputTokens + 20, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
      send("response.completed", { response: { ...response, status: "completed", usage } });
      return void res.end();
    }

    const offered = request.tools;
    // Claude is offered the engine's tools under a prefix, and calls them by it.
    const named = (name: string) => (offered.includes(name) ? name : (offered.find((tool) => tool.endsWith(`__${name}`)) ?? name));
    const usage = { input_tokens: inputTokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    send("message_start", { message: { id: id("msg"), type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } });
    let index = 0;
    if (reply.text !== undefined) {
      send("content_block_start", { index, content_block: { type: "text", text: "" } });
      for (const text of pieces(reply.text)) send("content_block_delta", { index, delta: { type: "text_delta", text } });
      if (reply.slowMs) await wait(reply.slowMs);
      send("content_block_stop", { index });
      index += 1;
    }
    for (const call of reply.calls ?? []) {
      send("content_block_start", { index, content_block: { type: "tool_use", id: id("toolu"), name: named(call.name), input: {} } });
      send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.args) } });
      send("content_block_stop", { index });
      index += 1;
    }
    send("message_delta", { delta: { stop_reason: reply.stop ?? (reply.calls?.length ? "tool_use" : "end_turn"), stop_sequence: null }, usage: { output_tokens: 20 } });
    send("message_stop", {});
    res.end();
  };

  // An interrupted turn hangs up: that is no failure of the test.
  const server = http.createServer((req, res) => void handle(req, res).catch(() => res.destroy()));
  // Never on every address: Docker Desktop brings a container's call to loopback, and on Linux it comes to Docker's own bridge.
  const host = process.platform === "linux" ? bridgeAddress() : "127.0.0.1";
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const { port } = server.address() as { port: number };
  return Object.assign(model, {
    port,
    local: `http://${host}:${port}`,
    url: `http://host.docker.internal:${port}`,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  });
}
