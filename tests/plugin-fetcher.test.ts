import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { EXPORT_SCRIPT, parseExport, PluginFetcher, type FetchDocker } from "../src/import/fetcher.js";

const fixture = (name: string) => fs.readFileSync(new URL(`fixtures/plugins/${name}`, import.meta.url), "utf8");
const CACHE = "/home/clot/.claude/plugins/cache";
const MARKETS = "/home/clot/.claude/plugins/marketplaces";

interface FakePlugin {
  id: string;
  version: string;
  files: Record<string, string>;
}

let calls: string[][];
let installs: Record<string, { outcome: "ok" | "failed"; pluginId?: string; message?: string; throws?: string }>;
let plugins: FakePlugin[];
let marketplace: Record<string, unknown>;
let logs: string[];

const pathOf = (p: FakePlugin) => `${CACHE}/${p.id.split("@")[1]}/${p.id.split("@")[0]}/${p.version}`;
const line = (file: string, text: string) => `F ${Buffer.from(file).toString("base64")} ${Buffer.from(text).toString("base64")}`;

const docker: FetchDocker = async (args) => {
  calls.push(args);
  const [verb] = args;
  if (verb === "run") return { stdout: "abc123\n", stderr: "" };
  if (verb !== "exec") return { stdout: "", stderr: "" };
  const command = args.slice(2);
  if (command[0] === "claude" && command[2] === "install") {
    const answer = installs[command[3]!] ?? { outcome: "ok" as const, pluginId: `${command[3]}@mkt` };
    if (answer.throws) throw Object.assign(new Error(answer.throws), { stdout: "", stderr: answer.throws });
    const stdout = `${JSON.stringify({ command: "install", ...answer })}\n`;
    if (answer.outcome === "failed") throw Object.assign(new Error("exit 1"), { stdout, stderr: "✘ Failed" });
    return { stdout, stderr: "" };
  }
  if (command[0] === "claude" && command[2] === "list") {
    return { stdout: JSON.stringify([...plugins.map((p) => ({ id: p.id, version: p.version, installPath: pathOf(p) })), { id: "cc-plugin-privacy@builtin", version: "unknown" }]), stderr: "" };
  }
  if (command[0] === "cat") {
    if (command[1]!.endsWith("known_marketplaces.json")) return { stdout: JSON.stringify({ mkt: { installLocation: `${MARKETS}/mkt` } }), stderr: "" };
    if (command[1] === `${MARKETS}/mkt/.claude-plugin/marketplace.json`) return { stdout: JSON.stringify(marketplace), stderr: "" };
    throw new Error("No such file");
  }
  if (command[0] === "node") {
    const [root, ...roots] = command.slice(3);
    const plugin = plugins.find((p) => pathOf(p) === root)!;
    const out = Object.entries(plugin.files).filter(([file]) => roots.some((r) => file === r || file.startsWith(`${r}/`)));
    return { stdout: [...out.map(([f, t]) => line(f, t)), "END", ""].join("\n"), stderr: "" };
  }
  throw new Error(`unexpected ${args.join(" ")}`);
};

const fetcher = () => new PluginFetcher({ image: () => "clots-clot:dev", docker, log: (l) => logs.push(l) });
const source = { type: "github" as const, repo: "o/mkt" };
const request = (name: string) => ({ name, marketplace: "mkt", source });

beforeEach(() => {
  calls = [];
  installs = {};
  logs = [];
  plugins = [
    { id: "parent@mkt", version: "1.0.0", files: { ".claude-plugin/plugin.json": JSON.stringify({ name: "parent", dependencies: ["child"], skills: "./extra", mcpServers: "./servers.json" }), "servers.json": "{}", "extra/s/SKILL.md": "s", "skills/p/SKILL.md": "p", "README.md": "no", "src/code.ts": "no" } },
    { id: "child@mkt", version: "2.0.0", files: { "skills/c/SKILL.md": "c", ".gitignore": "x" } },
  ];
  marketplace = { name: "mkt", plugins: [{ name: "parent", source: "./parent", description: "P" }, { name: "child", source: "./child" }] };
});

describe("PluginFetcher", () => {
  it("fetches a plugin with its dependencies, taking only its manifest files and component folders", async () => {
    const got = await fetcher().fetch([request("parent")]);
    const result = got.get("parent@mkt")!;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plugins.map((p) => [p.name, p.version, p.requiredBy, p.dependencies])).toEqual([
      ["parent", "1.0.0", undefined, ["child"]],
      ["child", "2.0.0", "parent", []],
    ]);
    expect([...result.plugins[0]!.files.keys()].sort()).toEqual([".claude-plugin/plugin.json", "extra/s/SKILL.md", "servers.json", "skills/p/SKILL.md"]);
    expect([...result.plugins[1]!.files.keys()].sort()).toEqual([".gitignore", "skills/c/SKILL.md"]);
    expect(result.plugins[0]!.entry).toEqual({ name: "parent", source: "./parent", description: "P" });
    // One export per component root, after the manifest files.
    expect(calls.filter((c) => c[2] === "node").length).toBeGreaterThanOrEqual(5);
    expect(calls.at(-1)).toEqual(["rm", "-f", "abc123"]);
  });

  it("keeps each dependency's marketplace, and fails a plugin that needs two of one name", async () => {
    plugins = [
      { id: "parent@mkt", version: "1", files: { ".claude-plugin/plugin.json": JSON.stringify({ name: "parent", dependencies: ["child@other", "mid"] }) } },
      { id: "mid@mkt", version: "1", files: { ".claude-plugin/plugin.json": JSON.stringify({ name: "mid", dependencies: ["child"] }) } },
      { id: "child@mkt", version: "1", files: {} },
      { id: "child@other", version: "1", files: {} },
    ];
    const got = await fetcher().fetch([request("parent")]);
    expect(got.get("parent@mkt")).toEqual({ ok: false, reason: "It needs two plugins named child." });
  });

  it("runs a throwaway container that holds nothing, with no prompt allowed", async () => {
    await fetcher().fetch([request("parent"), request("child")]);
    const runs = calls.filter((c) => c[0] === "run");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual(["run", "-d", "--rm", "--label", "clots.fetch=1", "--network", "clots-fetch", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "1g", "--pids-limit", "256", "-e", "GIT_TERMINAL_PROMPT=0", "clots-clot:dev", "sleep", "1440"]);
    for (const args of calls) for (const forbidden of ["-y", "--accept-command", "-v", "--volume", "--mount"]) expect(args).not.toContain(forbidden);
    const installed = calls.filter((c) => c[2] === "claude" && c[4] === "install");
    expect(installed[0]).toEqual(["exec", "abc123", "claude", "plugin", "install", "parent", "--marketplace", "o/mkt", "--json"]);
  });

  it("appends a ref to the marketplace and runs one container per source", async () => {
    await fetcher().fetch([request("parent"), { name: "child", marketplace: "mkt", source: { type: "github", repo: "o/mkt", ref: "v2" } }]);
    expect(calls.filter((c) => c[0] === "run")).toHaveLength(2);
    expect(calls.some((c) => c.includes("o/mkt#v2"))).toBe(true);
  });

  it("gives a short reason for a failed install, logs the rest, and removes the container", async () => {
    installs.parent = { outcome: "failed", message: JSON.parse(fixture("install-failed.json")).message };
    const got = await fetcher().fetch([request("parent")]);
    const result = got.get("parent@mkt")!;
    expect(result).toEqual({ ok: false, reason: "The repository could not be downloaded. It may be private or no longer exist." });
    expect(logs.join("\n")).toContain("HTTPS authentication failed");
    expect(calls.at(-1)).toEqual(["rm", "-f", "abc123"]);
  });

  it("fails a plugin that installs under another marketplace's name", async () => {
    installs.parent = { outcome: "ok", pluginId: "parent@renamed" };
    const result = (await fetcher().fetch([request("parent")])).get("parent@mkt")!;
    expect(result.ok).toBe(false);
  });

  it("says a fetch that outlived its container took too long", async () => {
    installs.parent = { outcome: "ok", throws: "Error response from daemon: No such container: abc123" };
    expect((await fetcher().fetch([request("parent")])).get("parent@mkt")).toEqual({ ok: false, reason: "The fetch took too long" });
  });

  it("answers every request when the container cannot start", async () => {
    const broken = new PluginFetcher({ image: () => "x", docker: async () => Promise.reject(new Error("Cannot connect to the Docker daemon")), log: () => undefined });
    expect((await broken.fetch([request("parent")])).get("parent@mkt")?.ok).toBe(false);
  });

  it("removes containers a stopped daemon left", async () => {
    const left = new PluginFetcher({
      image: () => "x",
      docker: async (args) => {
        calls.push(args);
        return { stdout: args[0] === "ps" ? "a1\nb2\n" : "", stderr: "" };
      },
    });
    await left.removeLeftovers();
    expect(calls).toEqual([["ps", "-aq", "--filter", "label=clots.fetch=1"], ["rm", "-f", "a1", "b2"]]);
  });
});

describe("the export script", () => {
  it("reads files and folders, skipping tool folders, links and anything resolving outside the plugin", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "clots-export-"));
    const root = path.join(base, "plugin");
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
      fs.writeFileSync(path.join(base, file), text);
    };
    write("plugin/skills/a/SKILL.md", "a");
    write("plugin/skills/a/node_modules/x.js", "no");
    write("plugin/skills/a/big.bin", "x".repeat(1024 * 1024 + 1));
    write("outside/secret.md", "secret");
    write("plugin/manifest.json", "{}");
    let links = true;
    try {
      fs.symlinkSync(path.join(base, "outside"), path.join(root, "skills", "linked"), "junction");
      fs.symlinkSync(path.join(base, "outside"), path.join(root, "away"), "junction");
    } catch {
      links = false;
    }
    const out = execFileSync(process.execPath, ["-e", EXPORT_SCRIPT, root, "skills", "manifest.json", "away/secret.md", "missing"], { encoding: "utf8" });
    const { files, tooBig } = parseExport(out);
    expect([...files.keys()].sort()).toEqual(["manifest.json", "skills/a/SKILL.md"]);
    expect(tooBig).toEqual(["skills/a/big.bin"]);
    if (links) expect(out).not.toContain(Buffer.from("secret").toString("base64"));
    expect(() => parseExport("F x y\n")).toThrow();
    fs.rmSync(base, { recursive: true, force: true });
  });
});
