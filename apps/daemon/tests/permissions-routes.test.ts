import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { permissionsViewSchema, type PermissionsView } from "@clots/ui-api-schemas";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/config-store.js";
import { LiveEnv } from "../src/live-env.js";
import { PermissionEdits } from "../src/permissions/edits.js";
import { PermissionRules } from "../src/permissions/rules.js";
import { Store } from "../src/store.js";
import { EventBus } from "../src/ui-api/events.js";
import { registerPermissionRoutes } from "../src/ui-api/routes/permissions.js";
import { UiApi } from "../src/ui-api/server.js";

const base = { timeZone: "UTC", image: "clots-clot:dev", clots: [{ name: "graphite" }, { name: "shop" }] };

let file: string;
let config: ConfigStore;
let api: UiApi;
let pushed: number;
let call: (init?: { method: string; body: unknown }) => Promise<Response>;

const view = async (res: Response | Promise<Response>): Promise<PermissionsView> => permissionsViewSchema.parse(await (await res).json());
const saved = () => JSON.parse(fs.readFileSync(file, "utf8")).permissions;

beforeEach(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-perm-routes-"));
  file = path.join(dir, "clots.config.json");
  fs.writeFileSync(file, JSON.stringify({ ...base, permissions: [{ rule: "WebSearch", action: "deny", clot: "shop" }, { rule: "Bash(", action: "deny" }] }));
  const envFile = path.join(dir, ".env");
  fs.writeFileSync(envFile, "CLAUDE_CODE_OAUTH_TOKEN=c\nCLOT_GITHUB_TOKEN=g\nGITHUB_WEBHOOK_SECRET=w\n");
  config = new ConfigStore({ file, envFile, env: new LiveEnv(envFile, {}) });
  pushed = 0;
  config.onChange(["permissions"], () => void pushed++);
  const rules = new PermissionRules(() => config.current.permissions);
  api = new UiApi({ secret: () => "s", bus: new EventBus("b") });
  registerPermissionRoutes(api, { rules, edits: new PermissionEdits({ config, store: new Store(":memory:") }), clots: () => ["graphite", "shop"] });
  const server = await api.listen(0);
  const port = (server.address() as net.AddressInfo).port;
  call = (init) => fetch(`http://127.0.0.1:${port}/api/v1/permissions`, { method: init?.method ?? "GET", headers: { "x-clots-ui-secret": "s", "content-type": "application/json" }, ...(init ? { body: JSON.stringify(init.body) } : {}) });
});
afterEach(async () => {
  config.close();
  await api.close();
});

describe("/permissions", () => {
  it("lists the rules, those left out with why, and the Clots", async () => {
    const got = await view(call());
    expect(got.rules).toEqual([{ rule: "WebSearch", action: "deny", clot: "shop" }]);
    expect(got.skipped).toEqual([{ rule: "Bash(", error: expect.any(String) }]);
    expect(got.clots).toEqual(["graphite", "shop"]);
  });

  it("shows a rule a hand-edited file lists twice once, as the one in force, so the page can still save", async () => {
    await config.save({ permissions: [{ rule: "WebSearch", action: "ask" }, { rule: "WebSearch", action: "deny" }] });
    const got = await view(call());
    expect(got.rules).toEqual([{ rule: "WebSearch", action: "deny" }]);
    expect((await call({ method: "PUT", body: { rules: got.rules, version: got.version } })).status).toBe(200);
    expect(saved()).toEqual([{ rule: "WebSearch", action: "deny" }]);
  });

  it("replaces the list, applying it live and keeping what was left out", async () => {
    const { version } = await view(call());
    const next = [{ rule: "Bash(npm publish:*)", action: "deny" }];
    const got = await view(call({ method: "PUT", body: { rules: next, version } }));
    expect(got.rules).toEqual(next);
    expect(got.version).not.toBe(version);
    expect(saved()).toEqual([...next, { rule: "Bash(", action: "deny" }]);
    expect(pushed).toBe(1);
  });

  it("refuses a bad rule and a rule listed twice with the reason, saving nothing", async () => {
    const { version } = await view(call());
    const bad = await call({ method: "PUT", body: { rules: [{ rule: "Mcp(x)", action: "ask" }], version } });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "Mcp takes a server and a tool, such as Mcp(elevenlabs:*)." });
    const twice = await call({ method: "PUT", body: { rules: [{ rule: "WebSearch", action: "ask" }, { rule: "WebSearch", action: "deny" }], version } });
    expect(await twice.json()).toEqual({ error: "WebSearch is listed twice for all Clots." });
    expect(saved()).toHaveLength(2);
    expect(pushed).toBe(0);
  });

  it("answers 409 to a save made against a list that has changed", async () => {
    const { version } = await view(call());
    await config.save({ permissions: [] });
    const res = await call({ method: "PUT", body: { rules: [], version } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "The rules changed meanwhile. Reload to see them." });
  });
});
