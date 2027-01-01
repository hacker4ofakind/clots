import type { Asks } from "./asks.js";
import type { Store } from "./store.js";

const SWEEP_KEYS = ["sweep-last-start", "sweep-record", "sweep-failures", "sweep-failing-told"];

/**
 * What an install from before the claude.ai connectors went is left with, settled at the start: open questions about a connector's call
 * are withdrawn, and where the connectors were watched the first Clot's chat says once that they no longer are.
 */
export async function connectorsGone(d: { store: Pick<Store, "getState" | "deleteState">; asks: Pick<Asks, "retire">; first: () => string | undefined; post: (clot: string, text: string) => Promise<void> }): Promise<void> {
  await d.asks.retire("connector", (ask) => ({
    note: `Withdrawn: ${ask.summary}. claude.ai connectors are no longer supported, so it was not run. Do not ask again. The service can be connected in Settings › Integrations, over Composio or as an MCP server.`,
    line: `Withdrawn: ${ask.summary}. claude.ai connectors are no longer supported. Connect the service in Settings › Integrations.`,
  }));
  const first = d.first();
  if (d.store.getState("sweep-last-start") === undefined || first === undefined) return;
  try {
    await d.post(first, "Clots no longer reads your claude.ai connectors. To keep watching those services, connect them in Settings › Integrations.");
  } catch (error) {
    console.warn("[connectors] saying that they are gone failed; it is tried again at the next start:", error);
    return;
  }
  for (const key of SWEEP_KEYS) d.store.deleteState(key);
}
