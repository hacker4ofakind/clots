import type { TurnRequest } from "../../src/agent/runner.js";

/** A turn's request with its prompt as the session reads it: the daemon's context, sent apart, then the prompt itself. */
export function asRead<T extends TurnRequest>(req: T): T {
  return req.context === undefined ? req : { ...req, prompt: `${req.context}\n\n${req.prompt}` };
}
