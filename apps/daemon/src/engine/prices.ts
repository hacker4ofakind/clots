import { HAIKU, OPUS, SONNET } from "../models.js";
import { fullId } from "./models.js";

/**
 * List prices, in USD for a million tokens, for the spend reports: a subscription's calls cost nothing more, and the engine reports 0
 * for them. OpenAI's are from its catalogue in OpenCode 2.7.0 (`packages/ai/src/providers/catalog/openai.json`), read on 2026-12-30;
 * Claude's from https://platform.claude.com/docs/en/about-claude/pricing, read on 2027-01-01. Claude Code keeps its cache for an hour
 * on a subscription, so what it writes there is at the price of that.
 */
interface Price {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** Each model's price, and the one of a request whose input is over `over`, where that is another. */
const PRICES: Record<string, { base: Price; long?: Price & { over?: number } }> = {
  [OPUS]: { base: { input: 4, cacheRead: 0.2, cacheWrite: 8, output: 20 } },
  [SONNET]: { base: { input: 2, cacheRead: 0.1, cacheWrite: 4, output: 10 } },
  [HAIKU]: { base: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.2, output: 0.5 }, long: { over: 100_000, input: 0.5, cacheRead: 0.05, cacheWrite: 1, output: 2.5 } },
  "gpt-6.3-astra": { base: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 }, long: { input: 16, cacheRead: 0.8, cacheWrite: 20, output: 60 } },
  "gpt-6-luna": { base: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 }, long: { input: 0.2, cacheRead: 0.02, cacheWrite: 0.25, output: 0.75 } },
  "gpt-6.1-terra": { base: { input: 1, cacheRead: 0.05, cacheWrite: 1.25, output: 5 }, long: { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 7.5 } },
  "gpt-6.2-sol": { base: { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 }, long: { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 15 } },
};
/** Where the long price of OpenAI's models begins. */
const LONG = 272_000;

/** What a call took, as OpenCode counts it: `input` is without what the cache held. */
export interface Tokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

/** The tokens a request and its reply hold together. */
export const totalOf = (t: Tokens): number => t.input + t.output + t.reasoning + t.cache.read + t.cache.write;

/** What a call costs by the list, the model named as the engine names it; 0 for a model without a price. */
export function costOf(model: string, t: Tokens): number {
  const price = PRICES[fullId(model)];
  if (!price) return 0;
  const p = t.input + t.cache.read + t.cache.write > (price.long?.over ?? LONG) ? (price.long ?? price.base) : price.base;
  return (t.input * p.input + t.cache.read * p.cacheRead + t.cache.write * p.cacheWrite + (t.output + t.reasoning) * p.output) / 1_000_000;
}
