import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Asks } from "../src/asks.js";
import { pluginUpdateKind } from "../src/asks/plugin-update.js";
import { fetchKey, type FetchedPlugin, type FetchRequest, type FetchResult } from "../src/import/fetcher.js";
import { buildPlugin } from "../src/import/plugin-copy.js";
import { PluginUpdates } from "../src/import/updates.js";
import { Store } from "../src/store.js";
import { FakeConversation } from "./helpers/conversation.js";

let root: string;
let store: Store;
let conv: FakeConversation;
let asks: Asks;
let updates: PluginUpdates;
let results: Map<string, FetchResult>;
let fetched: string[][];
let clock: number;
const source = { type: "github" as const, repo: "o/mkt" };

const skill = (name: string, body: string) => new Map([[`skills/${name}/SKILL.md`, Buffer.from(`---\nname: ${name}\n---\n${body}`)]]);
const plugin = (name: string, body: string, o: { version?: string; hooks?: boolean; mcp?: string; dependencies?: string[] } = {}): FetchedPlugin => {
  const files = skill(name, body);
  if (o.hooks) files.set("hooks/hooks.json", Buffer.from(JSON.stringify({ hooks: { Stop: [] } })));
  if (o.mcp) files.set(".mcp.json", Buffer.from(JSON.stringify({ mcpServers: { [o.mcp]: {} } })));
  return { name, marketplace: "mkt", files, entry: undefined, version: o.version ?? "1", dependencies: o.dependencies ?? [] };
};
const upstream = (...plugins: FetchedPlugin[]) => results.set(`${plugins[0]!.name}@mkt`, { ok: true, plugins });

function install(name: string, body: string, o: { version?: string; explicit?: boolean; checkedAt?: number } = {}) {
  const copy = buildPlugin({ name, version: o.version ?? "1", files: skill(name, body) });
  store.imports.put({ name, clot: null, kind: "git", marketplace: "mkt", source, version: copy.version, hash: copy.hash, features: copy.features, explicit: o.explicit ?? true, ...(o.checkedAt === undefined ? {} : { checkedAt: o.checkedAt }) }, copy.files);
}

const open = () => store.openAsks("Home").filter((a) => a.kind === "plugin-update");
const said = () => conv.posts.map((p) => p.text);
const installed = () => fs.readFileSync(path.join(root, "plugins", "pro", "skills", "pro", "SKILL.md"), "utf8");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clots-updates-"));
  store = new Store(":memory:", { importDir: root });
  store.upsertClot("Home");
  conv = new FakeConversation();
  results = new Map();
  fetched = [];
  clock = 100 * 3600_000;
  const kind = pluginUpdateKind({ apply: (name) => updates.applyHeld(name) });
  asks = new Asks({ store, conv, now: () => clock, kick: () => undefined, after: () => () => undefined, emit: () => undefined, timeoutMs: () => 10 * 60_000, kinds: [kind] });
  updates = new PluginUpdates({
    store: store.imports,
    fetcher: {
      fetch: async (requests: FetchRequest[]) => {
        fetched.push(requests.map(fetchKey));
        return new Map(requests.map((r) => [fetchKey(r), results.get(fetchKey(r)) ?? ({ ok: false, reason: "The connection failed." } as FetchResult)]));
      },
    },
    say: async (text) => void (await conv.post("Home", text, { kind: "note" })),
    ask: (payload) => asks.open(kind, "Home", payload, { summary: `update ${payload.name}`, dedupe: `${payload.name}:${payload.hash}`, max: 3 }).then((answer) => answer === kind.texts.filed),
    withdraw: (name, reason) => asks.withdrawWhere<{ name: string }>("plugin-update", (p) => p.name === name, reason),
    now: () => clock,
    log: () => undefined,
  });
});
afterEach(() => {
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("PluginUpdates", () => {
  it("records a check that found nothing new", async () => {
    install("pro", "one");
    upstream(plugin("pro", "one"));
    await updates.run();
    expect(store.imports.get("pro")).toMatchObject({ checkedAt: clock, checkError: null, version: "1", held: null });
    expect(said()).toEqual([]);
  });

  it("records a version that moved with nothing else, without a note", async () => {
    install("pro", "one");
    upstream(plugin("pro", "one", { version: "2" }));
    await updates.run();
    expect(store.imports.get("pro")!.version).toBe("2");
    expect(said()).toEqual([]);
  });

  it("applies a newer copy and says so in the first Clot's chat", async () => {
    install("pro", "one");
    upstream(plugin("pro", "two", { version: "2" }));
    await updates.run();
    expect(installed()).toContain("two");
    expect(store.imports.get("pro")!.version).toBe("2");
    expect(said()).toEqual(["Updated pro from 1 to 2."]);
  });

  it("holds an update that adds hooks or a server, and asks once", async () => {
    install("pro", "one");
    upstream(plugin("pro", "two", { version: "2", hooks: true }));
    await updates.run();
    expect(installed()).toContain("one");
    expect(store.imports.get("pro")!.held).toMatchObject({ version: "2", asked: true });
    expect(open()).toHaveLength(1);
    expect(asks.list()[0]!.view).toMatchObject({ heading: "pro 2 adds hooks or MCP servers. Update anyway? Its hooks stay off either way.", labels: { allow: "Update", block: "Keep this version" } });
    await updates.run();
    expect(open()).toHaveLength(1);
    expect(conv.asksPosted).toHaveLength(1);
  });

  it("applies the held copy on allow", async () => {
    install("pro", "one");
    upstream(plugin("pro", "two", { version: "2", mcp: "db" }));
    await updates.run();
    await asks.answer(open()[0]!.id, { action: "allow" });
    expect(installed()).toContain("two");
    expect(store.imports.get("pro")).toMatchObject({ version: "2", held: null, features: { hooks: [], mcp: ["db"] } });
    expect(said()).toContain("Updated pro from 1 to 2.");
  });

  it("asks no second time after a no, and applies the declined update later from Settings", async () => {
    install("pro", "one");
    upstream(plugin("pro", "two", { version: "2", hooks: true }));
    await updates.run();
    await asks.answer(open()[0]!.id, { action: "block" });
    await updates.run();
    expect(open()).toEqual([]);
    expect(installed()).toContain("one");
    expect(await updates.applyHeld("pro")).toEqual({ from: "1", to: "2" });
    expect(installed()).toContain("two");
    expect(await updates.applyHeld("pro")).toBeUndefined();
  });

  it("asks no second time after silence, and asks about a newer held copy, withdrawing the old ask", async () => {
    install("pro", "one");
    upstream(plugin("pro", "two", { version: "2", hooks: true }));
    await updates.run();
    clock += 11 * 60_000;
    await asks.sweep(false);
    await updates.run();
    expect(open()).toEqual([]);
    upstream(plugin("pro", "three", { version: "3", hooks: true }));
    await updates.run();
    expect(open()).toHaveLength(1);
    upstream(plugin("pro", "four", { version: "4", hooks: true }));
    await updates.run();
    expect(open()).toHaveLength(1);
    expect(store.imports.get("pro")!.held!.version).toBe("4");
  });

  it("closes an open ask when Settings applies the update", async () => {
    install("pro", "one");
    upstream(plugin("pro", "two", { version: "2", hooks: true }));
    await updates.run();
    await updates.applyHeld("pro");
    expect(open()).toEqual([]);
  });

  it("keeps the installed copy when a check fails, and clears the error at the next success", async () => {
    install("pro", "one");
    await updates.run();
    expect(store.imports.get("pro")!.checkError).toBe("The connection failed.");
    expect(installed()).toContain("one");
    upstream(plugin("pro", "one"));
    await updates.run();
    expect(store.imports.get("pro")!.checkError).toBeNull();
  });

  it("skips at start what was checked in the last 20 hours, and snapshots always", async () => {
    install("pro", "one", { checkedAt: clock - 3600_000 });
    install("old", "x", { checkedAt: clock - 21 * 3600_000 });
    const snap = buildPlugin({ name: "snap", files: skill("snap", "s") });
    store.imports.put({ name: "snap", clot: null, kind: "snapshot", marketplace: null, source: null, version: snap.version, hash: snap.hash, features: snap.features, explicit: true }, snap.files);
    await updates.run({ atStart: true });
    expect(fetched).toEqual([["old@mkt"]]);
    await updates.run();
    expect(fetched.slice(1)).toEqual([["old@mkt", "pro@mkt"]]);
  });

  it("leaves a dependency the user uploaded as it is, and still updates what needs it", async () => {
    install("pro", "one");
    const mine = buildPlugin({ name: "dep", files: plugin("dep", "mine").files });
    store.imports.put({ name: "dep", clot: null, kind: "snapshot", marketplace: "mkt", source: null, version: mine.version, hash: mine.hash, features: mine.features, explicit: true }, mine.files);
    upstream(plugin("pro", "two", { dependencies: ["dep"] }), { ...plugin("dep", "theirs"), requiredBy: "pro" });
    await updates.run();
    expect(store.imports.get("dep")).toMatchObject({ kind: "snapshot", hash: mine.hash });
    expect(store.imports.get("pro")!.checkError).toBeNull();
  });

  it("adds a dependency an update brings, and removes one no longer needed", async () => {
    install("pro", "one");
    upstream(plugin("pro", "two", { dependencies: ["dep"] }), { ...plugin("dep", "d"), requiredBy: "pro" });
    await updates.run();
    expect(store.imports.get("dep")).toMatchObject({ explicit: false });
    expect(store.imports.requiredBy("dep")).toEqual(["pro"]);
    upstream(plugin("pro", "three"));
    await updates.run();
    expect(store.imports.get("dep")).toBeUndefined();
  });

  it("drops what was fetched for a plugin the user has since replaced with an upload of the same files", async () => {
    install("pro", "one");
    upstream(plugin("pro", "two", { version: "2" }));
    const running = updates.run();
    const row = store.imports.get("pro")!;
    store.imports.put({ name: "pro", clot: null, kind: "snapshot", marketplace: "mkt", source: null, version: row.version, hash: row.hash, features: row.features, explicit: true }, store.imports.read("pro"));
    await running;
    expect(installed()).toContain("one");
    expect(store.imports.get("pro")).toMatchObject({ kind: "snapshot", checkedAt: null, checkError: null });
  });

  it("installs nothing, and says nothing, when a dependency's name is taken", async () => {
    install("pro", "one");
    store.imports.put({ name: "dep", clot: null, kind: "snapshot", marketplace: "elsewhere", source: null, version: "1", hash: "h", features: { hooks: [], mcp: [] }, explicit: true }, plugin("dep", "x").files);
    upstream(plugin("pro", "two", { dependencies: ["dep"] }), { ...plugin("dep", "d"), requiredBy: "pro" });
    await updates.run();
    expect(installed()).toContain("one");
    expect(said()).toEqual([]);
    expect(store.imports.get("pro")!.checkError).toBe("A plugin named dep is already imported");
  });

  it("brings a held update's new dependency once it is applied", async () => {
    install("pro", "one");
    upstream(plugin("pro", "two", { version: "2", hooks: true, dependencies: ["dep"] }), { ...plugin("dep", "d"), requiredBy: "pro" });
    await updates.run();
    expect(store.imports.get("dep")).toBeUndefined();
    await updates.applyHeld("pro");
    await updates.settled();
    expect(store.imports.requiredBy("dep")).toEqual(["pro"]);
  });

  it("writes the parent and what it needs before anything is said", async () => {
    install("pro", "one");
    upstream(plugin("pro", "two", { dependencies: ["dep"] }), { ...plugin("dep", "d"), requiredBy: "pro" });
    const deps = (updates as unknown as { d: { say(text: string): Promise<void> } }).d;
    const say = deps.say;
    let needed: string[] = [];
    deps.say = async (text) => {
      needed = store.imports.requiredBy("dep");
      await say(text);
    };
    await updates.run();
    expect(needed).toEqual(["pro"]);
  });

  it("does not run two checks at once", async () => {
    install("pro", "one");
    upstream(plugin("pro", "one"));
    await Promise.all([updates.run(), updates.run()]);
    expect(fetched).toHaveLength(1);
  });
});
