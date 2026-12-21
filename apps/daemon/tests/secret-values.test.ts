import { describe, expect, it } from "vitest";
import type { McpServer } from "../src/config.js";
import { holdsSecret } from "../src/improvements/screen.js";
import { daemonSecretValues, secretValues } from "../src/secret-values.js";

// What a developer's .env holds: a good many values that are not secrets, and the ones that are.
const ENV = {
  CLOTS_UI_DEV_HOST: "localhost",
  CLOTS_UI_DEV_OWNER: "owner@example.test",
  CLOTS_DAEMON_URL: "http://127.0.0.1:8788",
  SUPABASE_MAIN_URL: "https://project.supabase.example",
  PUBLIC_PORT: "443443443",
  HOME_LOGIN: "hunter22xy",
  GITHUB_PAT: "abcdefgh",
  WEBHOOK_HMAC: "plainwords",
  AUTHOR: "somebodyelse",
  COMPOSIO_API_KEY: "ak_live_9d8c7b6a5f4e",
  EMAIL_HOME_PASSWORD: "correct horse battery",
  RECIPE_LINEAR_SECOND: "9f8a7b6c5d4e3f2a1b0c",
  CALLBACK: "x7Kp29QmZr41LsVb83Td",
  DATABASE: "postgres://app:s3cretpw@db.example.test/app",
};

describe("which values of the daemon's own configuration are secrets", () => {
  const secrets = secretValues(ENV);

  it("leaves out hosts, addresses, ports and names, which ordinary text holds", () => {
    for (const value of [ENV.CLOTS_UI_DEV_HOST, ENV.CLOTS_UI_DEV_OWNER, ENV.CLOTS_DAEMON_URL, ENV.SUPABASE_MAIN_URL, ENV.PUBLIC_PORT, ENV.AUTHOR]) expect(secrets).not.toContain(value);
  });

  it("keeps what a name, a random look or a password in an address says is one", () => {
    for (const value of [ENV.COMPOSIO_API_KEY, ENV.EMAIL_HOME_PASSWORD, ENV.RECIPE_LINEAR_SECOND, ENV.CALLBACK, ENV.DATABASE, ENV.HOME_LOGIN, ENV.GITHUB_PAT, ENV.WEBHOOK_HMAC]) expect(secrets).toContain(value);
  });

  it("refuses a text that holds a secret and none that holds an ordinary value", () => {
    expect(holdsSecret("Open http://localhost:3000, or localhost on the dev machine, as owner@example.test.", secrets)).toBe(false);
    expect(holdsSecret("The daemon answers at http://127.0.0.1:8788 and the project is https://project.supabase.example.", secrets)).toBe(false);
    for (const value of [ENV.COMPOSIO_API_KEY, ENV.EMAIL_HOME_PASSWORD, ENV.CALLBACK, ENV.DATABASE]) expect(holdsSecret(`Use ${value} for it.`, secrets), value).toBe(true);
    // Every value as a secret, as before, is what refused a text about localhost.
    expect(holdsSecret("Browse localhost first.", Object.values(ENV))).toBe(true);
  });

  it("takes an MCP server's keys and headers, and what follows Bearer, and not its plain settings", () => {
    const servers: Record<string, McpServer> = {
      docs: { kind: "http", url: "https://docs.example.test", headers: { Authorization: "Bearer d0cs-t0ken-value", "Content-Type": "application/json", Accept: "text/event-stream" }, oauth: false },
      local: { kind: "stdio", command: "npx", args: [], env: { LOG_LEVEL: "production-debug", API_KEY: "mcp-key-12345678" } },
    } as never;
    servers.query = { kind: "http", url: "https://mcp.example.test/sse?api_key=q8w7e6r5t4&region=eu-west", headers: {}, oauth: false } as never;
    servers.pass = { kind: "http", url: "https://user:pa55w0rd-x@mcp.example.test/sse", headers: {}, oauth: false } as never;
    servers.args = { kind: "stdio", command: "npx", args: ["-y", "server", "--access-token=tkn90210abcd", "--verbose", "r4nd0mArg9x", "--api-key", "plainwordsonly", "-t", "alsoplainword"], env: {} } as never;
    servers.token = { kind: "http", url: "https://ghtoken9x8y7z6@mcp.example.test/sse", headers: {}, oauth: false } as never;
    servers.encoded = { kind: "http", url: "https://u:p%40ss%ZZw0rd@mcp.example.test/sse?x=1", headers: {}, oauth: false } as never;
    const found = daemonSecretValues({ CLOTS_UI_DEV_HOST: "localhost" }, servers);
    expect(found).toEqual(expect.arrayContaining(["q8w7e6r5t4", "pa55w0rd-x", "tkn90210abcd", "r4nd0mArg9x", "plainwordsonly", "ghtoken9x8y7z6", "p%40ss%ZZw0rd"]));
    for (const plain of ["eu-west", "server", "--verbose", "mcp.example.test"]) expect(found).not.toContain(plain);
    expect(found).toEqual(expect.arrayContaining(["Bearer d0cs-t0ken-value", "d0cs-t0ken-value", "mcp-key-12345678"]));
    for (const plain of ["localhost", "application/json", "text/event-stream", "production-debug"]) expect(found).not.toContain(plain);
  });
});
