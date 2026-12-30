import { z } from "zod";

/**
 * What the daemon and the engine's plugin say to each other: one JSON message on each line, over the bridge the daemon opens
 * (`engine/bridge.mjs`). Both ends ask and answer. Every request of the plugin names the folder it comes from.
 */

/** What the plugin asks the daemon. */
export const requestSchemas = {
  judge: z.object({ sessionId: z.string(), callId: z.string(), tool: z.string(), input: z.unknown() }),
  /** Answered in pieces (`ExecChunk`). */
  exec: z.object({ ticket: z.string() }),
  cancel: z.object({ ticket: z.string() }),
  file: z.object({ ticket: z.string() }),
  tool: z.object({ ticket: z.string() }),
  after: z.object({ sessionId: z.string(), callId: z.string(), tool: z.string(), input: z.unknown(), ok: z.boolean() }),
  idle: z.object({ sessionId: z.string(), background: z.array(z.object({ kind: z.string(), sessionID: z.string() }).loose()) }),
} as const;

export type RequestKind = keyof typeof requestSchemas;

export type JudgeAnswer = { run: true; ticket: string } | { run: false; reason: string };
/** Output travels as base64, so that a character cut between two pieces survives. */
export type ExecChunk = { out: string } | { err: string } | { exit: number };

/** What a replaced tool gives back: the forms OpenCode's own tools have. */
export interface ToolOutput {
  content?: string | { type: string; [key: string]: unknown }[];
  output?: unknown;
  metadata?: Record<string, unknown>;
  /** The call failed, and this is what the model reads. */
  error?: string;
}

interface Answers {
  judge: JudgeAnswer;
  exec: void;
  cancel: void;
  file: ToolOutput;
  tool: ToolOutput;
  after: { note?: string };
  idle: { goOn?: string };
}

export type Requests = { [K in RequestKind]: { in: z.infer<(typeof requestSchemas)[K]>; out: Answers[K] } };

/** What the daemon asks the plugin. */
export type AskKind = "hello" | "tools" | "generate";

/** From the plugin. `seen` counts the pieces of an answer that arrived, `resume` asks for the rest of one after a lost channel. */
export const fromPlugin = z.discriminatedUnion("t", [
  z.object({ t: z.literal("req"), id: z.string(), folder: z.string(), kind: z.enum(Object.keys(requestSchemas) as [RequestKind, ...RequestKind[]]), payload: z.unknown() }),
  z.object({ t: z.literal("seen"), id: z.string(), count: z.number().int().nonnegative() }),
  z.object({ t: z.literal("resume"), id: z.string(), count: z.number().int().nonnegative() }),
  z.object({ t: z.literal("ans"), id: z.string(), value: z.unknown().optional(), error: z.string().optional() }),
]);

/** To the plugin. `n` numbers the pieces of one answer from 0. */
export type ToPlugin =
  | { t: "res"; id: string; value?: unknown; error?: string }
  | { t: "piece"; id: string; n: number; value: ExecChunk }
  | { t: "ask"; id: string; folder: string; kind: AskKind; payload: unknown };

/** What a call is told when the daemon that was running it is gone. */
export const LOST_ANSWER = "The connection was lost. This may already have happened: check before doing it again.";
