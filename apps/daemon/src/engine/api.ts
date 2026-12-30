import type { Engine } from "./container.js";

export class EngineApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const engineHeaders = (password: string): Record<string, string> => ({ authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`, "content-type": "application/json" });

/** One request to OpenCode's API. `folder` is the session folder it is about, where the path does not say. */
export async function engineApi<T = any>(engine: Pick<Engine, "url" | "password">, method: string, at: string, o: { body?: unknown; folder?: string; ms?: number; signal?: AbortSignal } = {}): Promise<T> {
  const url = new URL(at, engine.url);
  if (o.folder !== undefined) url.searchParams.set("location[directory]", o.folder);
  const signals = [AbortSignal.timeout(o.ms ?? 30_000), ...(o.signal ? [o.signal] : [])];
  const response = await fetch(url, { method, headers: engineHeaders(engine.password), signal: AbortSignal.any(signals), ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) });
  const text = await response.text();
  if (!response.ok) throw new EngineApiError(response.status, `${method} ${url.pathname}: ${response.status} ${text.slice(0, 300)}`);
  return (text === "" ? undefined : JSON.parse(text)) as T;
}
