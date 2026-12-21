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

/**
 * The command-line arguments by the name they go under: `--name=value` and `name=value` carry it, and a flag written alone
 * (`--api-key`, `-t`) names the argument after it.
 */
function argumentSettings(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  args.forEach((arg, i) => {
    const found = /^-{0,2}([A-Za-z][A-Za-z0-9_.-]*)=(.*)$/s.exec(arg);
    const flag = /^-{1,2}([A-Za-z][A-Za-z0-9_.-]*)$/.exec(args[i - 1] ?? "")?.[1];
    out[`arg${i}:${found?.[1] ?? flag ?? ""}`] = found ? found[2]! : arg;
  });
  return out;
}

/** The part of an address that may be a secret: what is before the @, both as written and decoded, and its query values. */
function addressSettings(address: string): Record<string, string> {
  const out: Record<string, string> = {};
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    // Not an address: the config refuses it before it gets here.
    return out;
  }
  const decoded = (text: string) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };
  for (const [part, value] of [["password", url.password], ["username", url.username]] as const) {
    if (value === "") continue;
    out[`urlCredential-${part}`] = value;
    out[`urlCredential-${part}-decoded`] = decoded(value);
  }
  if (url.username !== "" || url.password !== "") out.urlCredential = address;
  for (const [name, value] of url.searchParams) out[`query:${name}`] = value;
  return out;
}

/**
 * What an MCP server is given that may be a secret, by the name it goes under: its `env` or headers, the arguments of its command,
 * and the credentials and query values of its address.
 */
export function serverSettings(server: McpServer): Record<string, string> {
  return server.kind === "stdio" ? { ...server.env, ...argumentSettings(server.args) } : { ...server.headers, ...addressSettings(server.url) };
}

/** Every secret of `.env` and of what the MCP servers are given. */
export const daemonSecretValues = (env: Record<string, string>, servers: Record<string, McpServer>): string[] => [...secretValues(env), ...Object.values(servers).flatMap((server) => secretValues(serverSettings(server)))];
