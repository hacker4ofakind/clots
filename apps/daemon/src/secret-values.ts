import type { McpServer } from "./config.js";

/**
 * Which of the daemon's own configuration values are secrets, for the places that refuse or mask a text that holds one. A value
 * of `.env` is not a secret for being there: a host name, a port, an address or an owner's name turns up in ordinary text (the
 * shipped browser skill says `localhost`), and refusing every text that holds one stops proposals that say nothing secret.
 */

/** Names that say what the value is. */
const NAMED = /key|token|secret|pass(word|wd)?|pwd|private|credential|authorization|auth(?!or)|hmac|salt|cookie|dsn|signature|(^|[^a-z])pat([^a-z]|$)/i;
/** A value that looks drawn at random whatever it is called: letters and digits together, no spaces, dots or slashes of a path. */
const RANDOM = /^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9+=_~-]{8,}$/;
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

/** The name and value of a command-line argument written `--name=value` or `name=value`; a bare argument has no name. */
const argument = (arg: string): [string, string] => {
  const found = /^-{0,2}([A-Za-z][A-Za-z0-9_.-]*)=(.*)$/s.exec(arg);
  return found ? [found[1]!, found[2]!] : ["", arg];
};

/**
 * What an MCP server is given that may be a secret, by the name it goes under: its `env` or headers, the arguments of its command,
 * and the password and query values of its address.
 */
export function serverSettings(server: McpServer): Record<string, string> {
  if (server.kind === "stdio") return { ...server.env, ...Object.fromEntries(server.args.map((arg, i) => [`arg${i}:${argument(arg)[0]}`, argument(arg)[1]])) };
  const out: Record<string, string> = { ...server.headers };
  try {
    const url = new URL(server.url);
    if (url.password !== "") out.urlPassword = decodeURIComponent(url.password);
    for (const [name, value] of url.searchParams) out[`query:${name}`] = value;
  } catch {
    // Not an address: the config refuses it before it gets here.
  }
  return out;
}

/** Every secret of `.env` and of what the MCP servers are given. */
export const daemonSecretValues = (env: Record<string, string>, servers: Record<string, McpServer>): string[] => [...secretValues(env), ...Object.values(servers).flatMap((server) => secretValues(serverSettings(server)))];
