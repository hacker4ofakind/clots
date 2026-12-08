import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import { mcpToolName } from "./command-check.js";

/** The claude.ai login's connectors a session has, as far as they may be read from. */
export interface Connectors {
  /** The tools that only read, by the name a hook sees. */
  tools: Set<string>;
  /** The names of the connectors that have at least one such tool, as the MCP status gives them. */
  servers: string[];
}

/**
 * A server is a claude.ai connector when its scope or its source says so. A server from a project's
 * settings, a plugin or the SDK host never is, whatever it is called.
 */
export function isClaudeAiConnector(server: Pick<McpServerStatus, "scope" | "source">): boolean {
  return server.scope === "claudeai" || server.source === "claudeai";
}

/**
 * The tools a connector-only session may call: those of connected claude.ai connectors that declare
 * themselves read-only, not destructive and not open-world. A tool with no annotation is not trusted to read.
 */
export function connectorTools(statuses: McpServerStatus[]): Connectors {
  const tools = new Set<string>();
  const servers: string[] = [];
  for (const server of statuses) {
    if (server.status !== "connected" || !isClaudeAiConnector(server)) continue;
    let any = false;
    for (const tool of server.tools ?? []) {
      // openWorld tools reach arbitrary outside addresses (a scrape, a search): text a stranger wrote could make one carry data out in a URL.
      if (tool.annotations?.readOnly !== true || tool.annotations.destructive === true || tool.annotations.openWorld === true) continue;
      tools.add(mcpToolName(server.name, tool.name));
      any = true;
    }
    if (any) servers.push(server.name);
  }
  return { tools, servers };
}

/** A tool of a connected claude.ai connector, as a turn's hook finds it from its name. */
export interface ConnectorTool {
  /** The connector's name, as the MCP status gives it ("claude.ai Gmail"). */
  server: string;
  /** The tool's own name. */
  tool: string;
  /** The tool declares itself read-only and not destructive: calling it changes nothing. */
  readOnly: boolean;
  description: string;
}

/** Whether a tool's annotations promise it only reads. A tool with no annotation is not trusted to read. */
export const readsOnly = (annotations: { readOnly?: boolean; destructive?: boolean } | undefined): boolean => annotations?.readOnly === true && annotations.destructive !== true;

/** The connector tool a hook sees as `mcp__<server>__<tool>`, when one of the session's connected claude.ai connectors has it. */
export function findConnectorTool(statuses: McpServerStatus[], toolName: string): ConnectorTool | undefined {
  for (const server of statuses) {
    if (server.status !== "connected" || !isClaudeAiConnector(server)) continue;
    for (const tool of server.tools ?? []) {
      if (mcpToolName(server.name, tool.name) !== toolName) continue;
      return { server: server.name, tool: tool.name, readOnly: readsOnly(tool.annotations), description: (tool as { description?: string }).description ?? "" };
    }
  }
  return undefined;
}

/**
 * Whether the session's own daemon server (`own`, passed in by the SDK) is the only server its tools' prefix can mean. Any other
 * server whose name Claude Code would clean to the same prefix (a project's `.mcp.json`, which the managed settings keep out) shares
 * the tool names, and then none of them is trusted.
 */
export function ownServerAlone(statuses: McpServerStatus[], own: string): boolean {
  const clean = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return statuses.every((server) => clean(server.name) !== own || (server.name === own && (server.scope === "dynamic" || server.source === "sdk")));
}

/** The names of the servers a status shows as still connecting. */
export const stillConnecting = (statuses: McpServerStatus[]): string[] => statuses.filter((server) => server.status === "pending").map((server) => server.name);

/**
 * Waits for a session's claude.ai connectors before its first message is sent: Claude Code builds the first request from the tools it
 * has then, and tells the model that tools which are not there yet were removed. Waits up to `appearMs` for one connector to be listed
 * (the account may have none), then until none is still connecting, `settleMs` in all at most. A connector in `stuck` (still
 * connecting when an earlier wait gave up) is waited for only `stuckMs` in all: one that hangs would otherwise hold back every turn,
 * and one that works again connects within that. Returns the last status.
 */
export async function waitForConnectors(read: () => Promise<McpServerStatus[]>, o: { appearMs: number; settleMs: number; stuck?: ReadonlySet<string>; stuckMs?: number; everyMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<McpServerStatus[]> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const start = now();
  for (;;) {
    const status = await read();
    const listed = status.some(isClaudeAiConnector);
    const waited = now() - start;
    const pending = stillConnecting(status);
    if (listed && pending.length === 0) return status;
    const onlyStuck = pending.every((name) => o.stuck?.has(name));
    if (waited >= (!listed ? o.appearMs : onlyStuck ? (o.stuckMs ?? o.settleMs) : o.settleMs)) return status;
    await sleep(o.everyMs ?? 100);
  }
}

/**
 * Polls the MCP status until no server is still connecting, for up to `timeoutMs`. With `expectServers`, an empty list
 * counts as not settled too: a login's connectors are fetched after the session starts, and the list is empty until then.
 * Returns the last status.
 */
export async function settledStatus(read: () => Promise<McpServerStatus[]>, o: { timeoutMs?: number; everyMs?: number; expectServers?: boolean; sleep?: (ms: number) => Promise<void> } = {}): Promise<McpServerStatus[]> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const every = o.everyMs ?? 500;
  let waited = 0;
  let status = await read();
  const unsettled = (list: McpServerStatus[]) => list.some((server) => server.status === "pending") || (o.expectServers === true && list.length === 0);
  while (unsettled(status) && waited < (o.timeoutMs ?? 30_000)) {
    await sleep(every);
    waited += every;
    status = await read();
  }
  return status;
}
