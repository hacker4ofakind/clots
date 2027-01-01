/**
 * The budget of a confined turn: how much it may add to its session, and the bound that keeps it there.
 *
 * What the SDK enforces, measured against a local model transport (`tests/audit-integration.test.ts` holds it to this):
 * a `PostToolBatch` hook that answers `continue: false` stops the next request after tool calls; `CLAUDE_CODE_MAX_OUTPUT_TOKENS`
 * bounds a reply. A reply without calls can still be followed by requests of the CLI's own: up to three after a reply cut off
 * at its limit, one after an empty one. `maxTurns` does not count them, and no hook is asked before them that has seen why
 * the reply ended, so nothing can be relied on to stop them. So every request the turn is let to make has room for its
 * reply and for each of those (`CHAIN`): the bound covers every continuation there can be. The turn is still interrupted
 * at a reply nothing should follow, which saves those requests when it is in time.
 *
 * OpenCode makes no request by itself (`tests/engine/runner.test.ts` holds it to that) and asks before each one. Claude Code
 * goes on making its own inside one reply of OpenCode's (`tests/engine/contract.test.ts`), so room is kept for them wherever
 * Claude runs, and for none with another model (`chainOf`). What a request holds is told only at its end: until then it is `expect`ed.
 *
 * Claude's thinking counts as its reply, also at low effort, and 512 tokens of it held no proposal: a reply has 2,048.
 */
import type { Plan } from "../models.js";

/** What an audit may add to the session, at most. */
export const AUDIT_CAP = 32_768;
/** With less room than this an audit does not run. */
export const MIN_USABLE = 12_288;
/** At most, with those the CLI may make on its own. */
export const MAX_REQUESTS = 12;
/** The requests the CLI may make on its own after a reply: three after one cut off, one after an empty one. */
export const CHAIN = 4;
/** How many requests may follow a reply unasked where this plan's models run. */
export const chainOf = (plan: Plan): number => (plan === "claude" ? CHAIN : 0);
export const AUDIT_MS = 90_000;
/** Of that, how long a project may take to be read before the review goes on without it. */
export const DISCOVERY_MS = 20_000;
/** With less than this left, a review is not started. */
export const MIN_AUDIT_MS = 15_000;
/** Kept for the recap, and spare, as parts of the window. */
const RECAP_PART = 0.1;
const SPARE_PART = 0.02;
/** What Claude Code itself may add to each request: its note after a cut reply, its notes on tools that came and went. */
const OVERHEAD = 200;
/** Bytes kept back so that the refusals of calls that got no room fit too. */
const REFUSALS = 400;
/** The longest reply a confined turn may write is a sixteenth of what it may add, and never under this. */
const MIN_REPLY = 1024;
/** How long a tool call waits to be told the size of the reply that made it. */
const REPLY_WAIT_MS = 2000;

/** An estimate on the high side of the tokens in text of the daemon's own: three ASCII characters to one, one for each other byte. */
export function estimateTokens(text: string): number {
  let ascii = 0;
  for (const c of text) if (c.charCodeAt(0) < 128) ascii += 1;
  return Math.ceil(ascii / 3) + (Buffer.byteLength(text) - ascii);
}

export interface Budget {
  /** The session's context before the turn. */
  before: number;
  /** What its context may not pass. */
  limit: number;
  usable: number;
  /** The longest a reply of this turn may be. */
  maxOutput: number;
}

/** The budget of a turn, or undefined when the room for it cannot be established or is too small. */
export function planBudget(o: { tokens: number | null; window: number | null; summary: boolean }): Budget | undefined {
  if (o.tokens === null || o.window === null || o.window <= 0) return undefined;
  const room = Math.floor(o.window * (1 - SPARE_PART - (o.summary ? RECAP_PART : 0)));
  const limit = Math.min(o.tokens + AUDIT_CAP, room);
  const usable = limit - o.tokens;
  if (usable < MIN_USABLE) return undefined;
  return { before: o.tokens, limit, usable, maxOutput: Math.max(MIN_REPLY, Math.floor(usable / 16)) };
}

type Event = { type?: string; message?: { usage?: Record<string, number | undefined> }; content_block?: { type?: string }; delta?: { stop_reason?: string | null }; usage?: { output_tokens?: number } };

/** Watches one confined turn's requests. It is told of the stream and the hooks, and says when nothing more may be sent. */
export class TurnGuard {
  requests = 0;
  /** A check stopped the turn: it did not end by itself. */
  exhausted = false;
  private input: number | undefined;
  private output: number | undefined;
  private stop: string | undefined;
  private text = false;
  private toolUse = false;
  /** Bytes of tool results given back since the last request. */
  private given = 0;
  private waiting: (() => void)[] = [];
  /** What the turn itself brings to its first request, as estimated when it was admitted. */
  private brought = 0;
  /** What a request of this turn may not pass, with its reply: tighter than the budget's once the first one is measured. */
  private limit: number;

  /** `chain`: how many requests the runner may make by itself after a reply. */
  constructor(
    readonly budget: Budget,
    private chain = CHAIN,
  ) {
    this.limit = budget.limit;
  }

  /** Whether a first request of about this many tokens fits, with everything that may follow it unasked. */
  admits(prompt: number): boolean {
    this.brought = prompt;
    return this.budget.before + prompt + this.reserve() <= this.budget.limit;
  }

  /** What the next request holds, on the high side, for a runner that is told it late: all that came before it and what was given back since. */
  expect(): number {
    if (this.requests === 0 || this.input === undefined) return Math.max(1, this.budget.before + this.brought);
    return this.input + (this.output ?? this.budget.maxOutput) + Math.ceil(this.given / 2) + OVERHEAD;
  }

  /** What a request may set off by itself: its longest reply, and each further one the CLI may ask for. */
  private reserve(): number {
    return (1 + this.chain) * (this.budget.maxOutput + OVERHEAD);
  }

  /** Reads a stream event. "stop": the turn is to be interrupted now, so that nothing follows this reply. */
  observe(event: unknown): "stop" | undefined {
    const e = event as Event;
    if (e.type === "message_start") {
      this.requests += 1;
      const usage = e.message?.usage;
      const input = (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0);
      this.input = input > 0 ? input : undefined;
      this.output = undefined;
      this.stop = undefined;
      this.text = false;
      this.toolUse = false;
      this.given = 0;
      if (this.input === undefined) return this.halt();
      // A confined request leaves tools out, so it can be far smaller than the session was: what the turn may add is counted
      // from what its first request holds besides its own prompt, so that the smaller start buys it no more.
      if (this.requests === 1) this.limit = Math.min(this.budget.limit, this.input - this.brought + this.budget.usable);
    } else if (e.type === "content_block_start") {
      if (e.content_block?.type === "text") this.text = true;
      if (e.content_block?.type === "tool_use") this.toolUse = true;
    } else if (e.type === "message_delta") {
      this.output = e.usage?.output_tokens;
      this.stop = e.delta?.stop_reason ?? undefined;
      for (const done of this.waiting.splice(0)) done();
      return this.after();
    }
    return undefined;
  }

  /** "stop" unless the reply made calls, which are checked after their batch, or ended with words as it should. */
  private after(): "stop" | undefined {
    if (this.toolUse || this.stop === undefined) return undefined;
    if (this.stop === "end_turn" && this.text) return undefined;
    return this.halt();
  }

  /** What a request really took, told late: on the engine a reply's size is known only once its calls are done. */
  measured(input: number, output: number): void {
    this.input = input;
    this.output = output;
  }

  /** Nothing more may be sent: the turn is over its budget. */
  halt(): "stop" {
    this.exhausted = true;
    return "stop";
  }

  private replied(): Promise<void> {
    if (this.stop !== undefined) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, REPLY_WAIT_MS);
      this.waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** The bytes of results the current batch may still give back, at two bytes to a token. */
  private allowance(): number {
    if (this.input === undefined) return 0;
    const reply = this.output ?? this.budget.maxOutput;
    // The next request holds this one, its reply and these results, and everything it may set off must still fit.
    return 2 * (this.limit - this.input - reply - OVERHEAD - this.reserve()) - REFUSALS - this.given;
  }

  /** A tool result cut to what fits, all the calls of one batch counted together. */
  async fit(result: string): Promise<string> {
    await this.replied();
    const room = this.allowance();
    const cut = "\n[cut short: there is no more room in this review]";
    let text = result;
    if (Buffer.byteLength(text) > room) {
      const keep = room - Buffer.byteLength(cut);
      text = keep > 0 ? `${Buffer.from(result).subarray(0, keep).toString("utf8").replace(/�+$/, "")}${cut}` : "Refused: there is no room left in this review. Finish now.";
    }
    this.given += Buffer.byteLength(text);
    return text;
  }

  /** Whether the request after this batch of calls may be made, with the ones it may set off. */
  afterBatch(): boolean {
    const fits = this.input !== undefined && this.requests < MAX_REQUESTS - this.chain && this.input + (this.output ?? this.budget.maxOutput) + Math.ceil(this.given / 2) + OVERHEAD + this.reserve() <= this.limit;
    if (!fits) this.exhausted = true;
    return fits;
  }
}
