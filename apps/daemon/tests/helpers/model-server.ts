import http from "node:http";

/**
 * A local stand-in for the Messages API, for container tests: Claude Code in a container is pointed at it with
 * `ANTHROPIC_BASE_URL`, so what it sends can be read and what "the model" does is scripted. No paid call is made.
 */

export interface ModelRequest {
  system: unknown;
  tools: { name: string }[];
  messages: { role: string; content: unknown }[];
  max_tokens: number;
  model: string;
  thinking?: unknown;
}

/** One reply: words, tool calls, or both. */
export interface Reply {
  text?: string;
  thinking?: string;
  /** The reason the reply ended, when not the usual one. */
  stop?: string;
  tools?: { name: string; input: unknown; raw?: string }[];
  /** How long the model takes to answer, in milliseconds: at once, when not said. */
  after?: number;
}

export interface ModelServer {
  /** The address as a container reaches it. */
  url: string;
  /** Every request for a reply, oldest first. */
  requests: ModelRequest[];
  /** What the next requests are answered with, in order; with none left, "ok". */
  script: (Reply | ((request: ModelRequest) => Reply))[];
  close(): Promise<void>;
}

/** Only a turn's own requests carry tools or the Clot's prompt; the CLI's small helper calls are answered and not recorded. */
const isTurn = (request: ModelRequest): boolean => JSON.stringify(request.messages).includes("[probe") || (request.tools?.length ?? 0) > 0;

export async function modelServer(): Promise<ModelServer> {
  const requests: ModelRequest[] = [];
  const script: ModelServer["script"] = [];
  let ids = 0;

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    if (!req.url?.startsWith("/v1/messages")) return void res.writeHead(404).end("{}");
    if (req.url.startsWith("/v1/messages/count_tokens")) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: Math.ceil(body.length / 4) }));
    const request = JSON.parse(body) as ModelRequest & { stream?: boolean };
    let reply: Reply = { text: "ok" };
    if (isTurn(request)) {
      requests.push(request);
      const next = script.shift();
      if (next !== undefined) reply = typeof next === "function" ? next(request) : next;
    }
    const content = [
      ...(reply.thinking === undefined ? [] : [{ type: "thinking" as const, thinking: reply.thinking }]),
      ...(reply.text === undefined ? [] : [{ type: "text" as const, text: reply.text }]),
      ...(reply.tools ?? []).map((tool) => ({ type: "tool_use" as const, id: `toolu_${(ids += 1)}`, name: tool.name, input: tool.input, ...(tool.raw === undefined ? {} : { raw: tool.raw }) })),
    ];
    const stop = reply.stop ?? (reply.tools?.length ? "tool_use" : "end_turn");
    const usage = { input_tokens: Math.ceil(body.length / 4), output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const message = { id: `msg_${(ids += 1)}`, type: "message", role: "assistant", model: request.model };
    if (reply.after) await new Promise((resolve) => setTimeout(resolve, reply.after));
    if (!request.stream) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...message, content, stop_reason: stop, stop_sequence: null, usage }));

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const chunks: string[] = [];
    const send = (type: string, data: Record<string, unknown>) => void (process.env.ONE_CHUNK ? chunks.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`) : res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
    send("message_start", { message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } });
    content.forEach((block, index) => {
      if (block.type === "thinking") {
        send("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
        send("content_block_delta", { index, delta: { type: "thinking_delta", thinking: block.thinking } });
        send("content_block_delta", { index, delta: { type: "signature_delta", signature: "c2lnbmF0dXJl" } });
      } else if (block.type === "text") {
        send("content_block_start", { index, content_block: { type: "text", text: "" } });
        send("content_block_delta", { index, delta: { type: "text_delta", text: block.text } });
      } else {
        const { raw, ...call } = block as typeof block & { raw?: string };
        send("content_block_start", { index, content_block: { ...call, input: {} } });
        send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: raw ?? JSON.stringify(call.input) } });
      }
      send("content_block_stop", { index });
    });
    send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } });
    send("message_stop", {});
    res.end(chunks.join(""));
  };
  // The CLI hangs up on a request the budget has stopped; that is an aborted read here, not a failure of the test.
  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => res.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://host.docker.internal:${port}`,
    requests,
    script,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}
