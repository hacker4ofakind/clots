import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importedPluginSteps, MANAGED_SETTINGS, SWAP_PLUGIN_SCRIPT, WRITE_MANAGED_SCRIPT } from "../src/agent/container.js";
import { buildPlugin } from "../src/import/plugin-copy.js";
import { PluginSync, type PluginContainers } from "../src/import/sync.js";
import { Store } from "../src/store.js";

let root: string;
let store: Store;
let calls: string[];
let held: Map<string, string>;
let fail: { managed?: string; install?: string };
let working: boolean;
let clock: number;
let sync: PluginSync;

const containers: PluginContainers = {
  async managedSettings(clot) {
    calls.push(`managed ${clot}`);
    if (fail.managed) throw new Error(fail.managed);
  },
  async hashes(clot) {
    calls.push(`hashes ${clot}`);
    return new Map(held);
  },
  async install(clot, name, dir) {
    calls.push(`install ${clot} ${name}`);
    if (fail.install === name) throw new Error("no space left on device");
    held.set(name, fs.readFileSync(path.join(dir, ".clots-hash"), "utf8"));
  },
  async remove(clot, name) {
    calls.push(`remove ${clot} ${name}`);
    held.delete(name);
  },
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clots-sync-"));
  store = new Store(":memory:", { importDir: root });
  calls = [];
  held = new Map();
  fail = {};
  working = false;
  clock = 1_000_000;
  sync = new PluginSync({ store: store.imports, containers, workerRunning: () => working, now: () => clock, log: () => undefined });
});
afterEach(() => {
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function add(name: string, text = "hi", clot: string | null = null) {
  const built = buildPlugin({ name, files: new Map([[`skills/${name}/SKILL.md`, Buffer.from(`---\nname: ${name}\n---\n${text}`)]]) });
  store.imports.put({ name, clot, kind: "snapshot", marketplace: null, source: null, version: built.version, hash: built.hash, features: built.features, explicit: true }, built.files);
  return built.hash;
}

const dirs = (clot = "Home") => sync.dirs(clot);

describe("PluginSync", () => {
  it("copies what is missing or has another hash, removes what is not wanted, and leaves the rest", async () => {
    const a = add("a");
    add("b");
    add("other", "x", "Test");
    held = new Map([
      ["a", a],
      ["b", "an-old-hash"],
      ["gone", "h"],
    ]);
    await sync.atStart("Home");
    expect(calls).toEqual(["managed Home", "hashes Home", "install Home b", "remove Home gone"]);
    expect(dirs()).toEqual(["/opt/clots/plugins/a", "/opt/clots/plugins/b"]);
  });

  it("runs no docker command before a turn while nothing changed, and looks again after a change", async () => {
    add("a");
    await sync.atStart("Home");
    calls = [];
    await sync.beforeTurn("Home");
    expect(calls).toEqual([]);
    add("b");
    await sync.beforeTurn("Home");
    expect(calls).toEqual(["hashes Home", "install Home b"]);
    expect(dirs()).toEqual(["/opt/clots/plugins/a", "/opt/clots/plugins/b"]);
    store.imports.remove("a");
    expect(dirs()).toEqual(["/opt/clots/plugins/b"]);
    await sync.beforeTurn("Home");
    expect(held.has("a")).toBe(false);
  });

  it("passes no imported plugin to a container whose managed settings could not be written", async () => {
    add("a");
    fail.managed = "read-only file system";
    await sync.atStart("Home");
    expect(dirs()).toEqual([]);
    expect(calls).toEqual(["managed Home"]);
    expect(sync.errors("a")).toEqual([{ clot: "Home", reason: "read-only file system" }]);
  });

  it("replaces or removes nothing while a worker of the Clot runs, and still adds", async () => {
    add("a", "one");
    add("c");
    await sync.atStart("Home");
    working = true;
    calls = [];
    add("a", "two");
    store.imports.remove("c");
    add("b");
    await sync.beforeTurn("Home");
    expect(calls).toEqual(["hashes Home", "install Home b"]);
    // The old copy of a is still there; c is no longer passed to a session.
    expect(dirs()).toEqual(["/opt/clots/plugins/a", "/opt/clots/plugins/b"]);
    working = false;
    calls = [];
    await sync.beforeTurn("Home");
    expect(calls).toEqual(["hashes Home", "install Home a", "remove Home c"]);
  });

  it("reports a failed copy on the plugin and does not try again for ten minutes", async () => {
    add("a");
    add("b");
    fail.install = "a";
    await sync.atStart("Home");
    expect(dirs()).toEqual(["/opt/clots/plugins/b"]);
    expect(sync.errors("a")).toEqual([{ clot: "Home", reason: "no space left on device" }]);
    expect(sync.errors("b")).toEqual([]);
    calls = [];
    clock += 9 * 60_000;
    await sync.beforeTurn("Home");
    expect(calls).toEqual([]);
    fail = {};
    clock += 60_000;
    await sync.beforeTurn("Home");
    expect(calls).toContain("install Home a");
    expect(sync.errors("a")).toEqual([]);
  });

  it("brings a container started again to the set, whatever it synced before", async () => {
    add("a");
    await sync.atStart("Home");
    held = new Map();
    calls = [];
    await sync.atStart("Home");
    expect(calls).toEqual(["managed Home", "hashes Home", "install Home a"]);
  });

  it("never throws", async () => {
    add("a");
    const broken = new PluginSync({ store: store.imports, containers: { ...containers, hashes: () => Promise.reject(new Error("docker is gone")) }, workerRunning: () => false, log: () => undefined });
    await expect(broken.atStart("Home")).resolves.toBeUndefined();
    await expect(broken.beforeTurn("Home")).resolves.toBeUndefined();
    expect(broken.dirs("Home")).toEqual([]);
  });
});

describe("the container side", () => {
  it("writes the managed settings that stop file hooks, inline commands and MCP servers from a project or the user's settings", () => {
    expect(JSON.parse(MANAGED_SETTINGS)).toEqual({ allowManagedHooksOnly: true, disableSkillShellExecution: true, strictPluginOnlyCustomization: ["mcp"] });
  });

  it("keeps what an image's managed settings already hold, and fails on a file it cannot read", () => {
    const file = path.join(root, "etc", "managed-settings.json");
    const write = () => execFileSync(process.execPath, ["-e", WRITE_MANAGED_SCRIPT, file, MANAGED_SETTINGS], { stdio: "pipe" });
    write();
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(JSON.parse(MANAGED_SETTINGS));
    fs.writeFileSync(file, JSON.stringify({ permissions: { deny: ["WebFetch"] }, allowManagedHooksOnly: false }));
    write();
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ permissions: { deny: ["WebFetch"] }, ...JSON.parse(MANAGED_SETTINGS) });
    fs.writeFileSync(file, "not json");
    expect(write).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe("not json");
  });

  it("copies into a staging folder, hands it to root and swaps it in", () => {
    const steps = importedPluginSteps("clot-home", "pro-skills");
    expect(steps.map((s) => s.args[0])).toEqual(["exec", "cp", "exec", "exec"]);
    expect(steps[0]!.args.join(" ")).toContain("/opt/clots/plugins/.new-pro-skills");
    expect(steps[1]).toEqual({ args: ["cp", "./.", "clot-home:/opt/clots/plugins/.new-pro-skills"], inSource: true });
    expect(steps[2]!.args.join(" ")).toContain("chown -R root:root");
    expect(steps[3]!.args.slice(-3)).toEqual(["/opt/clots/plugins/pro-skills", "/opt/clots/plugins/.new-pro-skills", "/opt/clots/plugins/.old-pro-skills"]);
  });

  it("leaves one folder when it replaces a copy, run in a real shell", () => {
    let sh = true;
    try {
      execFileSync("sh", ["-c", "true"], { stdio: "ignore" });
    } catch {
      sh = false;
    }
    if (!sh) return;
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "clots-swap-"));
    const make = (dir: string, text: string) => {
      fs.mkdirSync(path.join(base, dir), { recursive: true });
      fs.writeFileSync(path.join(base, dir, "f"), text);
    };
    const swap = () => execFileSync("sh", ["-c", SWAP_PLUGIN_SCRIPT, "sh", "p", ".new-p", ".old-p"], { cwd: base });
    make(".new-p", "one");
    swap();
    make(".new-p", "two");
    swap();
    expect(fs.readdirSync(base)).toEqual(["p"]);
    expect(fs.readdirSync(path.join(base, "p"))).toEqual(["f"]);
    expect(fs.readFileSync(path.join(base, "p", "f"), "utf8")).toBe("two");
    fs.rmSync(base, { recursive: true, force: true });
  });
});
