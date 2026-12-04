import { mcpServerName, NEEDS_ADDRESS, serviceProblem, type ServiceMcpBody, type ServiceMcpResult, type ServiceMatch, type ToolkitSummaryView } from "@clots/ui-api-schemas";
import type { ConfigStore } from "../config-store.js";
import { ApiError } from "../ui-api/server.js";

/**
 * The services a plugin's MCP servers connect to (spec 4.7). With a Composio key each is first looked up in Composio's
 * catalogue; the rest are written to `mcpServers` from the plugin's own configuration, with no model call, so what the row
 * shows is what runs. Their values go to `.env` keys of their own and are never written anywhere else.
 */

/** Hosts whose first label before them names a customer's own app, not a service. */
const SHARED_HOSTS = ["vercel.app", "netlify.app", "workers.dev", "railway.app", "onrender.com", "fly.dev", "herokuapp.com", "run.app"];
const TWO_PART_SUFFIX = /\.(co|com|org|net|ac|gov|edu)\.[a-z]{2}$/;
const IGNORED_WORDS = new Set(["mcp", "server", "plugin"]);

const normalise = (name: string): string =>
  name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "" && !IGNORED_WORDS.has(word))
    .join("");

/** The label of a URL's host that names a service: `mcp.supabase.com` is `supabase`. None for an address, localhost or shared hosting. */
function hostLabel(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (host.includes(":") || /^\d+(\.\d+){3}$/.test(host) || host === "localhost" || host.endsWith(".localhost")) return undefined;
  if (SHARED_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`)) || TWO_PART_SUFFIX.test(host)) return undefined;
  const labels = host.split(".");
  return labels.length < 2 ? undefined : labels[labels.length - 2];
}

/** Each server's toolkit, by id: the server's name, then the plugin's, then the URL's domain must be a toolkit's slug or name. */
export function matchServices(servers: { id: string; name: string; plugin: string; url?: string }[], toolkits: Pick<ToolkitSummaryView, "slug" | "name">[]): Record<string, ServiceMatch> {
  const byName = new Map<string, ServiceMatch>();
  for (const toolkit of toolkits) for (const key of [normalise(toolkit.slug), normalise(toolkit.name)]) if (key !== "" && !byName.has(key)) byName.set(key, { slug: toolkit.slug, name: toolkit.name });
  const matches: Record<string, ServiceMatch> = {};
  for (const server of servers) {
    for (const candidate of [server.name, server.plugin, hostLabel(server.url)]) {
      const key = candidate === undefined ? "" : normalise(candidate);
      const found = key === "" ? undefined : byName.get(key);
      if (found === undefined) continue;
      matches[server.id] = found;
      break;
    }
  }
  return matches;
}

export interface ServiceDeps {
  config: ConfigStore;
  clots(): string[];
  /** Whether the server has a public address, looked for first when none is set: a sign-in link comes back to it. */
  hasAddress?(): Promise<boolean>;
  /** The server's state once its first connect ended, or "starting" when it has not yet. */
  status(name: string): Promise<{ status: ServiceMcpResult["status"]; reason?: string }>;
}

const PROBE_MS = 10_000;

/** Whether a server asks for sign-in: an `initialize` with no credentials answered 401. */
async function needsLogin(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_MS),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "clots", version: "1.0.0" } } }),
    });
    await response.body?.cancel();
    return response.status === 401;
  } catch {
    return false;
  }
}

const keyPart = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");

/** The templates with their `{{id}}` places filled. A place with no value, or an empty one, is refused. */
function compose(templates: Record<string, string>, secrets: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(templates).map(([name, template]) => {
      const value = template.replace(/\{\{([^{}]+)\}\}/g, (_, id: string) => {
        const secret = Object.hasOwn(secrets, id) ? secrets[id]! : "";
        if (secret === "") throw new ApiError(400, `A value is needed for ${name}.`);
        return secret;
      });
      if (value === "") throw new ApiError(400, `A value is needed for ${name}.`);
      return [name, value];
    }),
  );
}

/** Writes one MCP server of a plugin into the configuration, its values into `.env`, and says how its first connect went. */
export async function addMcpServer(d: ServiceDeps, body: ServiceMcpBody): Promise<ServiceMcpResult> {
  const { server, secrets, clot } = body;
  if (clot !== null && !d.clots().includes(clot)) throw new ApiError(400, `There is no Clot named ${clot}.`);
  const name = mcpServerName(server.name);
  const configured = () => Object.keys((d.config.json().mcpServers ?? {}) as object);
  const problem = serviceProblem(server, configured(), secrets);
  if (problem !== undefined) throw new ApiError(configured().includes(name) ? 409 : 400, problem);
  const values = server.url === undefined ? compose(server.env, secrets) : compose(server.headers, secrets);
  const oauth = server.url !== undefined && Object.keys(server.headers).length === 0 && (await needsLogin(server.url));
  // Asked before the file is touched: the configuration takes no sign-in server without an address.
  if (oauth && d.hasAddress && !(await d.hasAddress())) throw new ApiError(409, NEEDS_ADDRESS, { needsAddress: true });

  // One change of the file: the name is checked and the keys are named against it as it is when this request's turn comes.
  const done = await d.config.update<never>((raw) => {
    const servers = (raw.mcpServers ?? {}) as Record<string, unknown>;
    if (Object.hasOwn(servers, name)) throw new ApiError(409, `A server named ${name} is already configured.`);
    const undos: (() => void)[] = [];
    const undo = () => undos.reverse().forEach((u) => u());
    const taken = new Set(d.config.keys().map((k) => k.name));
    const named: Record<string, string> = {};
    try {
      for (const [field, value] of Object.entries(values)) {
        const base = `MCP_${keyPart(name)}_${keyPart(field)}`;
        let key = base;
        for (let n = 2; taken.has(key) || d.config.usersOf(key).length > 0; n++) key = `${base}_${n}`;
        taken.add(key);
        undos.push(d.config.keyUndo(key));
        const written = d.config.setKey(key, value);
        if (!written.ok) throw new ApiError(400, written.error);
        named[field] = key;
      }
    } catch (error) {
      undo();
      throw error;
    }
    const shared = { ...(clot === null ? {} : { clot }), callable: true };
    const entry =
      server.url === undefined
        ? { command: server.command, args: server.args, env: named, container: true, ...shared }
        : { url: server.url, headers: named, ...(oauth ? { oauth: true } : {}), ...shared };
    return { patch: { mcpServers: { ...servers, [name]: entry } }, undo };
  });
  if ("refused" in done) throw new ApiError(400, "The server could not be saved.");
  if (!done.saved.ok) throw new ApiError(400, Object.values(done.saved.errors)[0] ?? "The server could not be saved.");
  const { status, reason } = await d.status(name);
  return { ok: true, name, oauth, status, ...(reason === undefined ? {} : { reason }) };
}
