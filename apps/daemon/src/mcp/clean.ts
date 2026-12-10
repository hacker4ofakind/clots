import type { McpServer } from "../config.js";

/**
 * One cleaning for every reason, error and result of an MCP server before it is stored, logged, returned or shown: the server's
 * `env` and header values (and what follows `Bearer`) become `***`, and control characters go. A server can echo its own key.
 */

/** The longest error kept: a server decides how much it says. */
export const MCP_ERROR_CHARS = 500;

/** What a server's configuration holds that must not be shown: its `env` and header values, and what follows `Bearer`. */
export function serverSecrets(server: McpServer | undefined): string[] {
  if (server === undefined) return [];
  const values = Object.values(server.kind === "stdio" ? server.env : server.headers);
  const found = new Set<string>();
  for (const value of values) {
    found.add(value);
    const bearer = /^\s*(?:bearer|token)\s+(.+)$/i.exec(value)?.[1];
    if (bearer) found.add(bearer.trim());
  }
  return [...found];
}

/** The text with each secret replaced by `***`, and without control characters. */
function clean(secrets: Iterable<string>, text: string): string {
  // A value of a character or two (a flag, "1") would mask half of any text and keeps nothing. The longest go first.
  const ordered = [...new Set(secrets)].filter((value) => value.length >= 3).sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of ordered) out = out.split(secret).join("***");
  // eslint-disable-next-line no-control-regex
  return out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

export const cleanMcp = (server: McpServer | undefined, text: string): string => clean(serverSecrets(server), text);

export function cleanMcpError(server: McpServer | undefined, error: unknown): string {
  const text = cleanMcp(server, error instanceof Error ? error.message : String(error));
  return text.length > MCP_ERROR_CHARS ? `${text.slice(0, MCP_ERROR_CHARS)}…` : text;
}

/** Every string of a value, keys too, with the secrets replaced. */
export function maskSecrets(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return clean(secrets, value);
  if (Array.isArray(value)) return value.map((item) => maskSecrets(item, secrets));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(secrets, key), maskSecrets(item, secrets)]));
  return value;
}

/** Every string of a value, cleaned. */
export const cleanMcpValue = (server: McpServer | undefined, value: unknown): unknown => maskSecrets(value, serverSecrets(server));
