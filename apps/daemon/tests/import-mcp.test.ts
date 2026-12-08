import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ServiceServer, ToolkitSummaryView } from "@clots/ui-api-schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config-store.js";
import { addMcpServer, matchServices, type ServiceDeps } from "../src/import/services.js";
import { LiveEnv } from "../src/live-env.js";
import { ApiError } from "../src/ui-api/server.js";

const toolkits = [
  { slug: "linear", name: "Linear", auth: "oauth" },
  { slug: "supabase", name: "Supabase", auth: "key" },
  { slug: "notion", name: "Notion", auth: "oauth" },
  { slug: "microsoft_teams", name: "Microsoft Teams", auth: "oauth" },
  { slug: "vercel", name: "Vercel", auth: "oauth" },
] as ToolkitSummaryView[];

let dir: string;
let config: ConfigStore;
let deps: ServiceDeps;
let logs: string[];
const server = (o: Partial<ServiceServer>): ServiceServer => ({ name: "demo", args: [], headers: {}, env: {}, ...o });
const file = () => fs.readFileSync(path.join(dir, "clots.config.json"), "utf8");
const env = () => fs.readFileSync(path.join(dir, ".env"), "utf8");
const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: unknown) => (e instanceof ApiError ? e.status : 500),
  );

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-services-"));
  const envFile = path.join(dir, ".env");
  fs.writeFileSync(envFile, "CLAUDE_CODE_OAUTH_TOKEN=a\nCLOT_GITHUB_TOKEN=b\nGITHUB_WEBHOOK_SECRET=c\nMCP_TAKEN_X_API=old\n");
  const configFile = path.join(dir, "clots.config.json");
  fs.writeFileSync(configFile, JSON.stringify({ timeZone: "UTC", image: "i", publicUrl: "https://box.example.ts.net", clots: [{ name: "Home" }, { name: "Test" }], mcpServers: { existing: { url: "https://e.example/mcp" } } }));
  config = new ConfigStore({ file: configFile, envFile, env: new LiveEnv(envFile, {}) });
  logs = [];
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation((...a: unknown[]) => void logs.push(a.join(" ")));
  deps = { config, clots: () => ["Home", "Test"], status: async () => ({ status: "connected" }) };
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("matching a service to a Composio toolkit", () => {
  const match = (name: string, plugin: string, url?: string) => matchServices([{ id: "1", name, plugin, ...(url ? { url } : {}) }], toolkits)["1"]?.slug;

  it("takes the server's name, then the plugin's, then the URL's domain", () => {
    expect(match("linear-mcp", "x")).toBe("linear");
    expect(match("api", "supabase")).toBe("supabase");
    expect(match("main", "thing", "https://mcp.notion.com/mcp")).toBe("notion");
    expect(match("Microsoft Teams MCP Server", "x")).toBe("microsoft_teams");
    expect(match("linear", "supabase")).toBe("linear");
  });

  it("matches nothing near, no shared hosting domain, no two-part suffix and no address", () => {
    expect(match("linear-tools", "x")).toBeUndefined();
    expect(match("lin", "x")).toBeUndefined();
    expect(match("a", "b", "https://thing.vercel.app/mcp")).toBeUndefined();
    expect(match("a", "b", "https://notion.co.uk/mcp")).toBeUndefined();
    expect(match("a", "b", "http://127.0.0.1:3000/mcp")).toBeUndefined();
    expect(match("a", "b", "http://localhost/mcp")).toBeUndefined();
  });
});

describe("writing an MCP server", () => {
  it("puts each value in a key of its own, names the keys in the entry and nothing else anywhere", async () => {
    const done = await addMcpServer(deps, {
      server: server({ name: "Demo", url: "https://demo.example/mcp", headers: { Authorization: "Bearer {{TOKEN}}", "X-Id": "{{lit-1}}" } }),
      secrets: { TOKEN: "abc123", "lit-1": "sekrit-123" },
      clot: "Test",
    });
    expect(done).toEqual({ ok: true, name: "demo", oauth: false, status: "connected" });
    expect(JSON.parse(file()).mcpServers.demo).toEqual({ url: "https://demo.example/mcp", headers: { Authorization: "MCP_DEMO_AUTHORIZATION", "X-Id": "MCP_DEMO_X_ID" }, clot: "Test", callable: true });
    expect(env()).toContain("MCP_DEMO_AUTHORIZATION=Bearer abc123");
    expect(env()).toContain("MCP_DEMO_X_ID=sekrit-123");
    for (const value of ["abc123", "sekrit-123"]) {
      expect(file()).not.toContain(value);
      expect(logs.join("\n")).not.toContain(value);
    }
  });

  it("marks a command server to run in a container, and numbers a key that is taken", async () => {
    await addMcpServer(deps, { server: server({ name: "taken x", command: "npx", args: ["-y", "pkg"], env: { API: "{{lit-1}}" } }), secrets: { "lit-1": "v1" }, clot: null });
    expect(JSON.parse(file()).mcpServers["taken-x"]).toEqual({ command: "npx", args: ["-y", "pkg"], env: { API: "MCP_TAKEN_X_API_2" }, container: true, callable: true });
    expect(env()).toContain("MCP_TAKEN_X_API=old");
    expect(env()).toContain("MCP_TAKEN_X_API_2=v1");
  });

  it("refuses what it cannot set up, a name already configured, an empty value and an unknown Clot", async () => {
    expect(await status(addMcpServer(deps, { server: server({ name: "existing", url: "https://a.example/mcp" }), secrets: {}, clot: null }))).toBe(409);
    for (const bad of [server({ command: "docker", args: ["run"] }), server({ command: "npx", env: { DOCKER_HOST: "{{a}}" } }), server({ url: "https://a.example/sse", transport: "sse" }), server({ command: "npx", args: ["--api-key", "x"] })]) {
      expect(await status(addMcpServer(deps, { server: bad, secrets: { a: "1" }, clot: null }))).toBe(400);
    }
    expect(await status(addMcpServer(deps, { server: server({ url: "https://a.example/mcp", headers: { A: "Bearer {{T}}" } }), secrets: { T: "" }, clot: null }))).toBe(400);
    expect(await status(addMcpServer(deps, { server: server({ url: "https://a.example/mcp" }), secrets: {}, clot: "Nobody" }))).toBe(400);
    expect(Object.keys(JSON.parse(file()).mcpServers)).toEqual(["existing"]);
  });

  it("leaves no key behind when the entry cannot be saved", async () => {
    const before = env();
    const failing = await status(addMcpServer(deps, { server: server({ url: "https://a.example/mcp", headers: { A: "{{x}}", B: "{{y}}" } }), secrets: { x: "one", y: "two\nthree" }, clot: null }));
    expect(failing).toBe(400);
    expect(env()).toBe(before);
    expect(file()).not.toContain("demo");
  });

  it("probes a URL with no header, and marks one that answers 401 for sign-in", async () => {
    let asked = "";
    const probe = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        asked = body;
        res.writeHead(401).end();
      });
    });
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(probe.address() as net.AddressInfo).port}/mcp`;
    const done = await addMcpServer({ ...deps, status: async () => ({ status: "needs login" }) }, { server: server({ url }), secrets: {}, clot: null });
    probe.close();
    expect(done).toMatchObject({ oauth: true, status: "needs login" });
    expect(JSON.parse(file()).mcpServers.demo.oauth).toBe(true);
    expect(JSON.parse(asked)).toMatchObject({ method: "initialize" });
  });
});
