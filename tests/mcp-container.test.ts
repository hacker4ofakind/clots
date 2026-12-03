import { describe, expect, it } from "vitest";
import type { McpServer } from "../src/config.js";
import { dropStaleCaches, mcpRunArgs, McpContainers, stdioParams, type ContainerDocker } from "../src/mcp/container.js";

const server = (o: Partial<Extract<McpServer, { kind: "stdio" }>> = {}): Extract<McpServer, { kind: "stdio" }> => ({ kind: "stdio", command: "npx", args: ["-y", "x"], env: { DEMO_KEY: "s3cret-value" }, callable: true, ...o });

describe("a command server's container", () => {
  it("runs with no capabilities, a network and cache of its own, its keys by name, and nothing of the host", () => {
    const args = mcpRunArgs({ name: "demo", image: "clots-clot:dev", command: "npx", args: ["-y", "x"], envKeys: ["DEMO_KEY"] });
    expect(args).toEqual(["run", "-i", "--rm", "--init", "--name", "clots-mcp-demo", "--label", "clots.mcp=1", "--network", "clots-mcp-demo", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "512m", "--pids-limit", "256", "-v", "clots-mcp-demo-cache:/home/clot", "-e", "DEMO_KEY", "clots-clot:dev", "npx", "-y", "x"]);
    expect(args.join(" ")).not.toContain("docker.sock");
    expect(args.filter((a) => a === "-v")).toHaveLength(1);
  });

  it("gives the values to the docker client's own environment, never to its arguments", () => {
    const params = stdioParams("demo", server({ container: true }), "clots-clot:dev");
    expect(params.command).toBe("docker");
    expect(params.args.join(" ")).not.toContain("s3cret-value");
    expect(params.args).toContain("DEMO_KEY");
    expect(params.env.DEMO_KEY).toBe("s3cret-value");
  });

  it("keeps a hand-written command server on the host", () => {
    const params = stdioParams("demo", server(), "clots-clot:dev");
    expect(params).toMatchObject({ command: "npx", args: ["-y", "x"] });
    expect(params.env.DEMO_KEY).toBe("s3cret-value");
  });

  it("refuses a variable that would steer the docker client", () => {
    expect(() => stdioParams("demo", server({ container: true, env: { DOCKER_HOST: "tcp://x" } }), "i")).toThrow("DOCKER_HOST");
  });

  it("removes a container, and with it the cache and network when asked, one step at a time", async () => {
    const calls: string[] = [];
    const docker: ContainerDocker = async (args) => {
      calls.push(args.join(" "));
      return { stdout: args[0] === "ps" ? "a1\nb2\n" : "" };
    };
    const containers = new McpContainers(docker);
    await containers.prepare("demo");
    expect(calls).toEqual(["rm -f clots-mcp-demo", "network create clots-mcp-demo"]);
    calls.length = 0;
    await containers.remove("demo", { volume: false });
    expect(calls).toEqual(["rm -f clots-mcp-demo"]);
    calls.length = 0;
    await containers.remove("demo", { volume: true });
    expect(calls).toEqual(["rm -f clots-mcp-demo", "volume rm -f clots-mcp-demo-cache", "network rm clots-mcp-demo"]);
    calls.length = 0;
    await containers.sweep();
    expect(calls).toEqual(["ps -aq --filter label=clots.mcp=1", "rm -f a1 b2"]);
  });

  it("lets only the newest start remove the container of that name", async () => {
    const ran: string[] = [];
    const containers = new McpContainers(async (args) => (ran.push(args.join(" ")), { stdout: "" }));
    const first = await containers.prepare("demo");
    const second = await containers.prepare("demo");
    ran.length = 0;
    await first();
    expect(ran).toEqual([]);
    await second();
    expect(ran).toEqual(["rm -f clots-mcp-demo"]);
  });

  it("drops the cache of a server gone or running something else, also after a restart, and keeps the others", () => {
    const state = new Map<string, string>();
    const store = { getState: (k: string) => state.get(k), setState: (k: string, v: string) => void state.set(k, v) };
    const removed: string[] = [];
    const containers = { remove: async (name: string, o: { volume: boolean }) => void removed.push(`${name}:${o.volume}`) };
    const kept = server({ container: true });
    dropStaleCaches(store, { a: kept, b: server({ container: true }), c: server({ container: true }), host: server() }, containers);
    expect(removed).toEqual([]);
    dropStaleCaches(store, { a: { ...kept, env: { DEMO_KEY: "new-value" } }, b: server({ container: true, args: ["-y", "y"] }), host: server({ command: "other" }) }, containers);
    expect(removed).toEqual(["b:true", "c:true"]);
  });

  it("carries on when docker refuses a step", async () => {
    const containers = new McpContainers(async () => Promise.reject(new Error("no such container")));
    await expect(containers.remove("demo", { volume: true })).resolves.toBeUndefined();
    await expect(containers.sweep()).resolves.toBeUndefined();
  });
});
