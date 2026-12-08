import type { McpServer } from "../config.js";

/**
 * One cleaning for every reason, error and result of an MCP server before it is stored, logged, returned or shown: the server's
 * `env` and header values (and what follows `Bearer`) become `***`, and control characters go. A server can echo its own key.
 */

/** The longest error kept: a server decides how much it says. */
export const MCP_ERROR_CHARS = 500;

function secretsOf(server: McpServer | undefined): string[] {
  if (server === undefined) return [];
  const values = Object.values(server.kind === "stdio" ? server.env : server.headers);
  const found = new Set<string>();
  for (const value of values) {
    found.add(value);
    const bearer = /^\s*(?:bearer|token)\s+(.+)$/i.exec(value)?.[1];
    if (bearer) found.add(bearer.trim());
  }
  // A value of a character or two (a flag, "1") would mask half of any text and keeps nothing.
  return [...found].filter((value) => value.length >= 3).sort((a, b) => b.length - a.length);
}

export function cleanMcp(server: McpServer | undefined, text: string): string {
  let out = text;
  for (const secret of secretsOf(server)) out = out.split(secret).join("***");
  // eslint-disable-next-line no-control-regex
  return out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

export function cleanMcpError(server: McpServer | undefined, error: unknown): string {
  const text = cleanMcp(server, error instanceof Error ? error.message : String(error));
  return text.length > MCP_ERROR_CHARS ? `${text.slice(0, MCP_ERROR_CHARS)}…` : text;
}

/** Every string of a value, cleaned. */
export function cleanMcpValue(server: McpServer | undefined, value: unknown): unknown {
  if (typeof value === "string") return cleanMcp(server, value);
  if (Array.isArray(value)) return value.map((item) => cleanMcpValue(server, item));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [cleanMcp(server, key), cleanMcpValue(server, item)]));
  return value;
}
