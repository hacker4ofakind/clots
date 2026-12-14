import os from "node:os";
import { query, type Options } from "@anthropic-ai/claude-agent-sdk";

export interface StructuredCall {
  prompt: string;
  model: string;
  effort: NonNullable<Options["effort"]>;
  systemPrompt: string;
  schema: Record<string, unknown>;
  /** The call is abandoned after this long, and answers nothing. Without it a call waits as long as it takes. */
  timeoutMs?: number;
}

/** Called with what a call cost in USD, and the Clot it is for (null when it is the daemon's). */
export type OnCost = (usd: number, clot: string | null) => void;

/**
 * A one-shot model call without tools, answering with JSON that fits a schema. Triage, the router and
 * the routing call all run this. `output` is the structured answer of a successful result; `costUsd` is
 * the result's own cost, success or not. Never throws: a failed call answers nothing.
 */
export async function structuredQuery(call: StructuredCall): Promise<{ output?: unknown; costUsd?: number }> {
  await acquireSlot();
  try {
    return await run(call);
  } finally {
    releaseSlot();
  }
}

/** Each call spawns its own Claude Code process, so only this many run at once; the rest wait their turn. */
export const MAX_CONCURRENT_CALLS = 4;
let running = 0;
const waiting: (() => void)[] = [];

async function acquireSlot(): Promise<void> {
  if (running < MAX_CONCURRENT_CALLS) {
    running++;
    return;
  }
  // The releasing call hands its slot straight to the next waiter, so `running` stays put.
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function releaseSlot(): void {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

// The timeout starts when the call gets its slot, not while it waits in the queue.
async function run(call: StructuredCall): Promise<{ output?: unknown; costUsd?: number }> {
  const abort = new AbortController();
  const timer = call.timeoutMs === undefined ? undefined : setTimeout(() => abort.abort(), call.timeoutMs);
  try {
    const run = query({
      prompt: call.prompt,
      options: {
        abortController: abort,
        // The prompt holds strangers' text, and this runs on the daemon's host: no `@path` in it is read.
        verbatimPrompts: true,
        model: call.model,
        effort: call.effort,
        cwd: os.tmpdir(),
        systemPrompt: call.systemPrompt,
        settingSources: [],
        strictMcpConfig: true,
        tools: [],
        maxTurns: 3,
        outputFormat: { type: "json_schema", schema: call.schema },
      },
    });
    for await (const message of run) {
      if (message.type !== "result") continue;
      const costUsd = typeof message.total_cost_usd === "number" ? message.total_cost_usd : undefined;
      return message.subtype === "success" ? { output: message.structured_output, costUsd } : { costUsd };
    }
  } catch {
    // The caller falls back to its default.
  } finally {
    clearTimeout(timer);
  }
  return {};
}
