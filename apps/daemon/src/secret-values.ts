import type { McpServer } from "./config.js";

/**
 * Which of the daemon's own configuration values are secrets, for the places that refuse or mask a text that holds one. A value
 * of `.env` is not a secret for being there: a host name, a port, an address or an owner's name turns up in ordinary text (the
 * shipped browser skill says `localhost`), and refusing every text that holds one stops proposals that say nothing secret.
 */

/** Names that say what the value is. */
const NAMED = /key|token|secret|pass(word|wd)?|pwd|private|credential|authorization|cookie|dsn|signature/i;
/** A value that looks drawn at random whatever it is called: long, letters and digits, no spaces, dots or slashes of a path. */
const RANDOM = /^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9+=_~-]{16,}$/;
/** A URL with a password in it. */
const WITH_PASSWORD = /:\/\/[^\s/:@]+:[^\s/@]+@/;

/** The values of a set of named settings that are secrets: by name, by looking random, or by carrying a password. */
export function secretValues(entries: Record<string, string>): string[] {
  const found = new Set<string>();
  for (const [name, value] of Object.entries(entries)) {
    if (value === "" || !(NAMED.test(name) || RANDOM.test(value) || WITH_PASSWORD.test(value))) continue;
    found.add(value);
    const bearer = /^\s*(?:bearer|token)\s+(.+)$/i.exec(value)?.[1];
    if (bearer) found.add(bearer.trim());
  }
  return [...found];
}

/** What an MCP server is given: its `env` or its headers. */
export const serverSettings = (server: McpServer): Record<string, string> => (server.kind === "stdio" ? server.env : server.headers);

/** Every secret of `.env` and of what the MCP servers are given. */
export const daemonSecretValues = (env: Record<string, string>, servers: Record<string, McpServer>): string[] => [...secretValues(env), ...Object.values(servers).flatMap((server) => secretValues(serverSettings(server)))];
