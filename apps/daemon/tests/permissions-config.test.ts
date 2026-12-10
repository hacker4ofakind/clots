import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseRule } from "@clots/ui-api-schemas";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { check, configValue, parseKey, PERMISSION_KEYS, PERMISSION_REFUSAL } from "../src/config-edit.js";
import { ConfigStore } from "../src/config-store.js";
import { loadConfig } from "../src/config.js";
import { LiveEnv } from "../src/live-env.js";
import { DEFAULT_PERMISSIONS, DEFAULTS_STATE, seedDefaults, type DefaultRule } from "../src/permissions/defaults.js";

const base = { timeZone: "UTC", image: "clots-clot:dev", ui: { owner: "me@example.com" }, clots: [{ name: "home" }] };
const ENV = "CLAUDE_CODE_OAUTH_TOKEN=c\nCLOT_GITHUB_TOKEN=gh\nGITHUB_WEBHOOK_SECRET=w\n";
const env = { CLAUDE_CODE_OAUTH_TOKEN: "c", CLOT_GITHUB_TOKEN: "gh", GITHUB_WEBHOOK_SECRET: "w" };
const entries = (rules: DefaultRule[]) => rules.map((d) => ({ rule: d.rule, action: "ask", note: d.note }));

let dir: string;
let file: string;
let state: Map<string, string>;
let offered: DefaultRule[][];
const opened: ConfigStore[] = [];

const write = (json: unknown) => fs.writeFileSync(file, JSON.stringify(json, null, 2));
const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
const recorded = () => JSON.parse(state.get(DEFAULTS_STATE) ?? "[]") as string[];

function configStore(): ConfigStore {
  const envFile = path.join(dir, ".env");
  fs.writeFileSync(envFile, ENV);
  const store = new ConfigStore({ file, envFile, env: new LiveEnv(envFile, {}) });
  opened.push(store);
  return store;
}

/** One start of the daemon, as far as the defaults go. */
async function start(defaults?: DefaultRule[], answers = true): Promise<void> {
  await seedDefaults({
    config: configStore(),
    store: { getState: (k) => state.get(k), setState: (k, v) => void state.set(k, v) },
    offer: async (rules) => {
      offered.push(rules);
      return answers;
    },
    log: () => undefined,
    ...(defaults ? { defaults } : {}),
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-perm-"));
  file = path.join(dir, "clots.config.json");
  state = new Map();
  offered = [];
  write(base);
});
afterEach(() => opened.splice(0).forEach((s) => s.close()));

describe("the default rules", () => {
  it("all parse, under ids of their own", () => {
    for (const d of DEFAULT_PERMISSIONS) expect(parseRule(d.rule), d.rule).not.toHaveProperty("error");
    expect(new Set(DEFAULT_PERMISSIONS.map((d) => d.id)).size).toBe(DEFAULT_PERMISSIONS.length);
    expect(new Set(DEFAULT_PERMISSIONS.map((d) => d.rule)).size).toBe(DEFAULT_PERMISSIONS.length);
  });

  it("are exactly what the example configuration holds", () => {
    const example = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../../clots.config.example.json", import.meta.url)), "utf8"));
    expect(example.permissions).toEqual(entries(DEFAULT_PERMISSIONS));
  });
});

describe("seeding", () => {
  it("writes the defaults into a file with no permissions key, and records every id", async () => {
    await start();
    expect(read().permissions).toEqual(entries(DEFAULT_PERMISSIONS));
    expect(recorded().sort()).toEqual(DEFAULT_PERMISSIONS.map((d) => d.id).sort());
    expect(offered).toEqual([]);
  });

  it("leaves an emptied list empty across restarts", async () => {
    await start();
    write({ ...base, permissions: [] });
    await start();
    await start();
    expect(read().permissions).toEqual([]);
    expect(offered).toEqual([]);
  });

  it("records the ids of a list copied from the example, writing and asking nothing", async () => {
    write({ ...base, permissions: entries(DEFAULT_PERMISSIONS) });
    const before = fs.readFileSync(file, "utf8");
    await start();
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(recorded()).toHaveLength(DEFAULT_PERMISSIONS.length);
    expect(offered).toEqual([]);
  });

  it("offers a default added later once, and never a removed one again", async () => {
    await start();
    const added = { id: "new-one", rule: "Bash(newtool *publish*)", note: "Publishing a package" };
    write({ ...read(), permissions: entries(DEFAULT_PERMISSIONS.slice(1)) });
    await start([...DEFAULT_PERMISSIONS, added]);
    expect(offered).toEqual([[added]]);
    await start([...DEFAULT_PERMISSIONS, added]);
    expect(offered).toHaveLength(1);
    expect(read().permissions).toEqual(entries(DEFAULT_PERMISSIONS.slice(1)));
  });

  it("offers it again when the user could not be asked", async () => {
    await start();
    const added = { id: "new-one", rule: "Bash(newtool *publish*)", note: "Publishing a package" };
    await start([...DEFAULT_PERMISSIONS, added], false);
    expect(recorded()).not.toContain("new-one");
    await start([...DEFAULT_PERMISSIONS, added]);
    expect(offered).toHaveLength(2);
    expect(recorded()).toContain("new-one");
  });
});

describe("the permissions key", () => {
  it("never fails a load, whatever it holds", () => {
    expect(loadConfig(base, env).permissions).toEqual([]);
    expect(loadConfig({ ...base, permissions: [{ rule: "Bash(", action: "allow", extra: 1 }, "x"] }, env).permissions).toHaveLength(2);
    expect(loadConfig({ ...base, permissions: { rule: "x" } }, env).permissions).toEqual([{ rule: "x" }]);
  });

  it("applies live", async () => {
    const store = configStore();
    const seen: number[] = [];
    store.onChange(["permissions"], (next) => void seen.push(next.permissions.length));
    expect(await store.save({ permissions: [{ rule: "WebSearch", action: "deny" }] })).toEqual({ ok: true, applied: ["permissions"], needsRestart: [] });
    expect(seen).toEqual([1]);
  });

  it("is refused by config_get and config_set, which still list the other keys", () => {
    expect(PERMISSION_KEYS).toEqual(["permissions"]);
    for (const key of ["permissions", "permissions.0", "permissions.0.rule"]) {
      expect(parseKey(key)).toBe(PERMISSION_REFUSAL);
      expect(configValue(read(), key)).toEqual({ refused: PERMISSION_REFUSAL });
    }
    expect(check(base, "permissions", [])).toBe(PERMISSION_REFUSAL);
    expect(parseKey("nothing")).not.toContain("permissions");
    expect(configValue({ ...base, permissions: [] }, undefined)).toEqual({ value: base });
    expect(configValue(base, "timeZone")).toEqual({ value: "UTC" });
  });
});
