import { createHash } from "node:crypto";
import { z } from "zod";
import type { Effort } from "../types.js";
import type { EngineHub } from "./events.js";
import { markdown } from "./folder.js";
import { engineModelOf } from "./models.js";
import { costOf, type Tokens } from "./prices.js";

export interface StructuredCall {
  prompt: string;
  /** The full model ID. */
  model: string;
  effort: Effort;
  systemPrompt: string;
  schema: Record<string, unknown>;
  /** The call is abandoned after this long, and answers nothing. Without it a call waits as long as it takes. */
  timeoutMs?: number;
}

/** A one-shot question without tools, answered with JSON that fits a schema. Never throws: a failed call answers nothing. */
export type Ask = (call: StructuredCall) => Promise<{ output?: unknown; costUsd?: number }>;

/** Only this many run at once; the rest wait their turn. */
export const MAX_CONCURRENT_CALLS = 4;
let running = 0;
const waiting: (() => void)[] = [];

/** Runs a call once it has a place among those that run at once. */
async function inSlot<T>(job: () => Promise<T>): Promise<T> {
  // A call that ends hands its place straight to the next waiter, so `running` stays put.
  if (running < MAX_CONCURRENT_CALLS) running++;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await job();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/** The folder of the reviewers' sessions, which are no Clot's. */
export const REVIEW_FOLDER = "/engine/reviews";

/** Only an answer that is the JSON and nothing else is one: words around it may be a stranger's. */
function read(text: string, schema: z.ZodType): unknown {
  try {
    const parsed = schema.safeParse(JSON.parse(text.trim().replace(/^```(?:json)?\n([\s\S]*)\n```$/, "$1")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One question to a model on the engine, answered with JSON that fits a schema. Each has a
 * session of its own that is deleted afterwards. The rules are its agent's prompt, apart from the text they judge, and it has no turn, so
 * the daemon refuses every tool it tries. One that does not answer, or twice not as asked, answers nothing.
 */
export class AskModel {
  private agents: Map<string, string>;
  private writing: Promise<void> | undefined;

  /** `rules`: every text a question may be judged by. */
  constructor(private d: { hub: EngineHub; rules: string[]; ready(): boolean; write(folder: string, files: Record<string, string>): Promise<void>; log?: (line: string) => void }) {
    this.agents = new Map(d.rules.map((rules) => [rules, `review-${createHash("sha256").update(rules).digest("hex").slice(0, 12)}`]));
    d.hub.engine.onDown(() => (this.writing = undefined));
  }

  readonly ask: Ask = (call) => inSlot(() => this.run(call));

  /** The rules as agents of the folder, written once for each start of the engine. */
  private prepare(): Promise<void> {
    if (this.writing) return this.writing;
    const agents = [...this.agents].map(([rules, name]) => [`.opencode/agents/${name}.md`, markdown({ name, description: "Reviews one thing and answers with JSON.", mode: "primary" }, rules)]);
    const writing = this.d.write(REVIEW_FOLDER, { "opencode.json": `${JSON.stringify({ compaction: { auto: false } })}\n`, ...Object.fromEntries(agents) }).then(async () => void (await this.d.hub.engine.ready(REVIEW_FOLDER)));
    this.writing = writing;
    writing.catch(() => this.writing === writing && (this.writing = undefined));
    return writing;
  }

  private async run(call: StructuredCall): Promise<{ output?: unknown; costUsd?: number }> {
    const { hub } = this.d;
    if (!this.d.ready()) return {};
    const signal = call.timeoutMs === undefined ? undefined : AbortSignal.timeout(call.timeoutMs);
    const model = engineModelOf(call.model, call.effort);
    const schema = z.fromJSONSchema(call.schema as Parameters<typeof z.fromJSONSchema>[0]);
    const prompt = `${call.prompt}\n\nAnswer with one JSON value that fits this JSON schema, and with nothing before or after it:\n${JSON.stringify(call.schema)}`;
    let session: string | undefined;
    let costUsd: number | undefined;
    const work = async (): Promise<unknown> => {
      const agent = this.agents.get(call.systemPrompt);
      if (agent === undefined) throw new Error("it is asked by rules it was not given");
      await this.prepare();
      session = (await hub.api<{ data: { id: string } }>("POST", "/api/session", { signal, body: { title: "Clots", agent, model: { providerID: model.providerID, id: model.id, variant: model.variant }, location: { directory: REVIEW_FOLDER } } })).data.id;
      for (const text of [prompt, `${prompt}\n\nYour last answer was not such a JSON value alone. Answer again.`]) {
        const { data } = await hub.api<{ data: { text: string; tokens: Tokens } }>("POST", `/api/session/${session}/generate`, { body: { prompt: text }, signal, ms: call.timeoutMs ?? 10 * 60_000 });
        costUsd = (costUsd ?? 0) + costOf(model.id, data.tokens);
        const output = read(data.text, schema);
        if (output !== undefined) return output;
      }
      return undefined;
    };
    let output: unknown;
    try {
      const late = new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("it took too long")), { once: true }));
      output = await Promise.race([work(), late]);
    } catch (error) {
      // The caller falls back to its default.
      if (!signal?.aborted) (this.d.log ?? ((line) => console.error(`[engine] ${line}`)))(`a reviewer's question failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (session !== undefined) void hub.api("DELETE", `/api/session/${session}`).catch(() => undefined);
    }
    return { ...(output === undefined ? {} : { output }), ...(costUsd === undefined ? {} : { costUsd }) };
  }
}
