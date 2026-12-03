import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { McpServer } from "../config.js";

/**
 * A command server the import wrote runs in a container of its own, one per server and shared by the Clots that may use it:
 * never in a Clot's container, where workers have a shell as the same user and could read its keys. It has no capability, a
 * network of its own, and a cache volume as its home, so packages are downloaded once. Killing the `docker run` client does
 * not stop the container, so it is removed before every start, at every drop and at the daemon's start.
 */

const LABEL = "clots.mcp=1";
const containerOf = (name: string) => `clots-mcp-${name}`;
const volumeOf = (name: string) => `clots-mcp-${name}-cache`;

/** The `docker run` arguments of a server's container. Keys go by name: their values come from the docker client's own environment. */
export function mcpRunArgs(o: { name: string; image: string; command: string; args: string[]; envKeys: string[] }): string[] {
  const name = containerOf(o.name);
  return [
    "run", "-i", "--rm", "--init", "--name", name, "--label", LABEL, "--network", name,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "512m", "--pids-limit", "256",
    "-v", `${volumeOf(o.name)}:/home/clot`,
    ...o.envKeys.flatMap((key) => ["-e", key]),
    o.image, o.command, ...o.args,
  ];
}

/** What the MCP client starts for a command server: the command itself, or `docker run` for a contained one. */
export function stdioParams(name: string, server: Extract<McpServer, { kind: "stdio" }>, image: string): { command: string; args: string[]; env: Record<string, string> } {
  const env = { ...getDefaultEnvironment(), ...server.env };
  if (!server.container) return { command: server.command, args: server.args, env };
  // The docker client reads its own environment, so a variable of this kind would steer it, not the server.
  const steering = Object.keys(server.env).find((key) => /^DOCKER_/i.test(key));
  if (steering !== undefined) throw new Error(`${steering} cannot be given to a server in a container`);
  return { command: "docker", args: mcpRunArgs({ name, image, command: server.command, args: server.args, envKeys: Object.keys(server.env) }), env };
}

export type ContainerDocker = (args: string[]) => Promise<{ stdout: string }>;

const run = promisify(execFile);
const defaultDocker: ContainerDocker = (args) => run("docker", args, { timeout: 60_000 });

export class McpContainers {
  /** One step at a time per server, so a removal under way never takes the container that replaces it. */
  private queue = new Map<string, Promise<unknown>>();

  /** How many starts each server has had. */
  private starts = new Map<string, number>();

  constructor(private docker: ContainerDocker = defaultDocker) {}

  private serial(name: string, step: () => Promise<void>): Promise<void> {
    const next = (this.queue.get(name) ?? Promise.resolve()).then(step).catch(() => undefined);
    this.queue.set(name, next);
    return next;
  }

  private quiet(args: string[]): Promise<unknown> {
    return this.docker(args).catch(() => undefined);
  }

  /**
   * Before a start: whatever is left of an earlier one goes, and the server's network is made. Answers the removal of this
   * start's container, which does nothing once a later start has taken the name.
   */
  prepare(name: string): Promise<() => Promise<void>> {
    const start = (this.starts.get(name) ?? 0) + 1;
    this.starts.set(name, start);
    return this.serial(name, async () => {
      await this.quiet(["rm", "-f", containerOf(name)]);
      // "already exists" is the usual answer.
      await this.quiet(["network", "create", containerOf(name)]);
    }).then(() => () => (this.starts.get(name) === start ? this.remove(name, { volume: false }) : Promise.resolve()));
  }

  /** Removes the container; with `volume`, its cache and network too (the server is gone, or runs something else now). */
  remove(name: string, o: { volume: boolean }): Promise<void> {
    return this.serial(name, async () => {
      await this.quiet(["rm", "-f", containerOf(name)]);
      if (!o.volume) return;
      await this.quiet(["volume", "rm", "-f", volumeOf(name)]);
      await this.quiet(["network", "rm", containerOf(name)]);
    });
  }

  /** At the daemon's start: containers an earlier daemon left running go. */
  async sweep(): Promise<void> {
    try {
      const ids = (await this.docker(["ps", "-aq", "--filter", `label=${LABEL}`])).stdout.split(/\s+/).filter(Boolean);
      if (ids.length > 0) await this.docker(["rm", "-f", ...ids]);
    } catch {
      // Docker not answering: each server's start removes its own container anyway.
    }
  }
}

/** What each contained server ran when its cache was last kept. */
const RUNS_KEY = "mcp-container-runs";

/**
 * Removes the cache of every contained server that is gone or now runs something else, whichever way it changed: Remove,
 * `config_set`, or an edit made by hand while the daemon was down. Called at the daemon's start and at each change.
 */
export function dropStaleCaches(state: { getState(key: string): string | undefined; setState(key: string, value: string): void }, servers: Record<string, McpServer>, containers: Pick<McpContainers, "remove"> = mcpContainers): void {
  const now = Object.fromEntries(Object.entries(servers).flatMap(([name, server]) => (server.kind === "stdio" && server.container ? [[name, JSON.stringify([server.command, server.args])]] : [])));
  const before = JSON.parse(state.getState(RUNS_KEY) ?? "{}") as Record<string, string>;
  for (const [name, runs] of Object.entries(before)) if (now[name] !== runs) void containers.remove(name, { volume: true });
  state.setState(RUNS_KEY, JSON.stringify(now));
}

/** The daemon's own. */
export const mcpContainers = new McpContainers();

export const removeServerContainer = (name: string, o: { volume: boolean }): Promise<void> => mcpContainers.remove(name, o);
