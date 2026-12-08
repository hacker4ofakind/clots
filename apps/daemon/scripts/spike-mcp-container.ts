// Live check of command servers in containers, with the daemon's own flags: one npx, one uvx and one bunx server start and
// list their tools. It needs Docker, the rebuilt Clot image (pnpm run image) and the network. Run on x64, and on arm64 at
// deploy: pnpm exec tsx apps/daemon/scripts/spike-mcp-container.ts [image]
import { sdkOpener } from "../src/mcp/hub.js";
import { McpContainers } from "../src/mcp/container.js";
import type { McpServer } from "../src/config.js";

const IMAGE = process.argv[2] ?? "clots-clot:dev";
const server = (command: string, args: string[]): McpServer => ({ kind: "stdio", command, args, env: {}, container: true, callable: true });
const servers: Record<string, McpServer> = {
  [`spike-npx-${process.pid}`]: server("npx", ["-y", "@modelcontextprotocol/server-everything"]),
  [`spike-uvx-${process.pid}`]: server("uvx", ["mcp-server-time"]),
  [`spike-bunx-${process.pid}`]: server("bunx", ["@modelcontextprotocol/server-sequential-thinking"]),
};

const containers = new McpContainers();
const opener = sdkOpener({ servers, auth: () => undefined, image: () => IMAGE, containers });
let failures = 0;
for (const name of Object.keys(servers)) {
  const started = Date.now();
  try {
    const session = await opener.open(name);
    const tools = await session.listTools();
    await session.close();
    console.log(`pass ${name.split("-")[1]}: ${tools.length} tools (${tools.slice(0, 4).map((t) => t.name).join(", ")}) in ${Math.round((Date.now() - started) / 1000)} s`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name.split("-")[1]}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await containers.remove(name, { volume: true });
  }
}
process.exit(failures === 0 ? 0 : 1);
