import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Asks } from "../src/asks.js";
import { permissionKind, type PermissionPayload } from "../src/asks/permission.js";
import { ConfigStore } from "../src/config-store.js";
import { LiveEnv } from "../src/live-env.js";
import { ClotPermissions } from "../src/permissions/clot-tools.js";
import { PermissionEdits } from "../src/permissions/edits.js";
import { PermissionRules } from "../src/permissions/rules.js";
import { announceSkippedRules } from "../src/skipped-notice.js";
import { Store } from "../src/store.js";
import { makeSharedTools, type ToolDeps, type TurnContext } from "../src/tools.js";
import { FakeConversation } from "./helpers/conversation.js";

const base = { timeZone: "UTC", image: "clots-clot:dev", clots: [{ name: "graphite" }, { name: "shop" }] };

let dir: string;
let file: string;
let store: Store;
let config: ConfigStore;
let rules: PermissionRules;
let edits: PermissionEdits;
let tools: ClotPermissions;
let asks: Asks;
let said: string[];
let pushes: number;

const list = () => (JSON.parse(fs.readFileSync(file, "utf8")).permissions ?? []) as { rule: string; action: string; clot?: string; note?: string }[];
const open = () => store.openAsks("graphite").filter((a) => a.kind === "permission");
const view = () => asks.snapshot(open()[0]!)!.view;
const answer = (action: "allow" | "block") => asks.answer(open()[0]!.id, { action });
const ctx = (o: Partial<TurnContext> = {}): TurnContext => ({ clot: "graphite", kind: "chat", outsider: false, ...o });
const add = (rule: string, action: "ask" | "deny" = "deny", scope: "all" | "this" = "all", note?: string, c = ctx()) => tools.add(c, { rule, action, scope, ...(note ? { note } : {}) });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-perm-tools-"));
  file = path.join(dir, "clots.config.json");
  fs.writeFileSync(file, JSON.stringify({ ...base, permissions: [] }));
  const envFile = path.join(dir, ".env");
  fs.writeFileSync(envFile, "CLAUDE_CODE_OAUTH_TOKEN=c\nCLOT_GITHUB_TOKEN=g\nGITHUB_WEBHOOK_SECRET=w\n");
  config = new ConfigStore({ file, envFile, env: new LiveEnv(envFile, {}) });
  pushes = 0;
  config.onChange(["permissions"], () => void pushes++);
  store = new Store(":memory:");
  store.upsertClot("graphite");
  store.createSession({ id: "s1", clot: "graphite", seed: null });
  rules = new PermissionRules(() => config.current.permissions);
  edits = new PermissionEdits({ config, store });
  said = [];
  const kind = permissionKind({ edits });
  asks = new Asks({ store, conv: new FakeConversation(), now: () => 1000, kick: () => undefined, after: () => () => undefined, emit: () => undefined, timeoutMs: () => 600_000, kinds: [kind] });
  tools = new ClotPermissions({ rules, edits, ask: (clot, payload, o) => asks.open(kind, clot, payload, { ...o, max: 5 }), say: async (_clot, text) => void said.push(text) });
});
afterEach(() => config.close());

describe("permission_add", () => {
  it("applies at once, live, and posts it with its undo", async () => {
    expect(await add("Composio(LINEAR_DELETE_*)")).toContain("in force now");
    expect(list()).toEqual([{ rule: "Composio(LINEAR_DELETE_*)", action: "deny" }]);
    expect(pushes).toBe(1);
    expect(said).toEqual(["Permission rule added for all Clots: deny `Composio(LINEAR_DELETE_*)`\n`/permissions undo` takes it back."]);
    expect(open()).toEqual([]);
    expect(await edits.undo("graphite")).toMatchObject({ ok: true });
    expect(list()).toEqual([]);
    expect(await edits.undo("graphite")).toEqual({ ok: false, error: "There is no permission change to undo." });
  });

  it("writes this Clot's name for its own rule, and marks a note as the Clot's words", async () => {
    await add("WebSearch", "ask", "this", "keeps\ncosts down", ctx({ kind: "worker", worker: { id: "w1", title: "t" } }));
    expect(list()).toEqual([{ rule: "WebSearch", action: "ask", clot: "graphite", note: "Note from graphite: keeps costs down" }]);
    expect(said[0]).toContain("for graphite");
  });

  it("refuses a rule that does not parse, with the parser's reason", async () => {
    expect(await add("Mcp(x)")).toBe("Refused: Mcp takes a server and a tool, such as Mcp(elevenlabs:*).");
    expect(list()).toEqual([]);
  });

  it("takes no new rule about a claude.ai connector, from a Clot or the page, and keeps one there is", async () => {
    const gone = "claude.ai connectors are no longer supported, so a rule about one would cover nothing.";
    expect(await add("mcp__claude_ai_Slack__*")).toBe(`Refused: ${gone}`);
    const before = [{ rule: "mcp__claude_ai_Gmail__*", action: "deny" as const }];
    await config.save({ permissions: before });
    expect(await edits.setAll([...before, { rule: "mcp__claude_ai_Slack__*", action: "deny" }], edits.version())).toEqual({ ok: false, error: gone });
    expect(await edits.setAll([{ ...before[0]!, action: "ask" }], edits.version())).toMatchObject({ ok: true });
    expect(list()).toEqual([{ rule: "mcp__claude_ai_Gmail__*", action: "ask" }]);
  });

  it("says a rule is already in force, and takes another action as a change", async () => {
    await add("WebSearch", "ask");
    expect(await add("WebSearch", "ask")).toContain("already in force");
    await add("WebSearch", "deny");
    expect(list()).toEqual([{ rule: "WebSearch", action: "deny" }]);
    expect(await add("WebSearch", "ask")).toContain("Put to the user");
    expect(list()).toEqual([{ rule: "WebSearch", action: "deny" }]);
  });
});

describe("loosening", () => {
  beforeEach(async () => {
    await add("Composio(LINEAR_DELETE_*)", "deny", "all", "because");
    said.length = 0;
  });

  it("puts a deny made an ask to the user, changing nothing until a yes, which applies live", async () => {
    await tools.change(ctx(), { rule: "Composio(LINEAR_DELETE_*)", scope: "all", action: "ask" });
    expect(list()[0]!.action).toBe("deny");
    expect(view()).toMatchObject({ heading: "Allow graphite to change a permission rule?", previous: "deny: Composio(LINEAR_DELETE_*)", body: "ask: Composio(LINEAR_DELETE_*)", rows: [{ label: "Applies to", value: "All Clots" }, { label: "Note", value: "Note from graphite: because" }] });
    pushes = 0;
    await answer("allow");
    expect(list()).toEqual([{ rule: "Composio(LINEAR_DELETE_*)", action: "ask", note: "Note from graphite: because" }]);
    expect(pushes).toBe(1);
  });

  it("puts every removal to the user, and keeps the rule on a no", async () => {
    await tools.remove(ctx(), { rule: "Composio(LINEAR_DELETE_*)", scope: "all" });
    expect(view()).toMatchObject({ previous: "deny: Composio(LINEAR_DELETE_*)", body: "" });
    await answer("block");
    expect(list()).toHaveLength(1);
  });

  it("writes nothing when the rule changed meanwhile, and says so", async () => {
    await tools.remove(ctx(), { rule: "Composio(LINEAR_DELETE_*)", scope: "all" });
    await config.save({ permissions: [{ rule: "Composio(LINEAR_DELETE_*)", action: "ask" }] });
    expect(await answer("allow")).toMatchObject({ outcome: "The rule changed meanwhile; nothing was changed." });
    expect(list()).toEqual([{ rule: "Composio(LINEAR_DELETE_*)", action: "ask" }]);
  });

  it("refuses to change or remove a rule that is not there", async () => {
    expect(await tools.change(ctx(), { rule: "WebSearch", scope: "all", action: "deny" })).toContain("there is no rule WebSearch for all Clots");
    expect(await tools.remove(ctx(), { rule: "Composio(LINEAR_DELETE_*)", scope: "this" })).toContain("there is no rule");
  });

  it("leaves the user's typed message to the Clot when it is about nothing it asked", async () => {
    await tools.remove(ctx(), { rule: "Composio(LINEAR_DELETE_*)", scope: "all" });
    expect(await asks.onUserMessage("graphite", "never mind")).toBe(true);
    expect(list()).toHaveLength(1);
  });
});

describe("in a turn an outsider's text started", () => {
  const outsider = ctx({ kind: "event", outsider: true });

  it("tightens the Clot's own rules at once, and puts a shared rule to the user", async () => {
    await add("WebSearch", "deny", "this", undefined, outsider);
    expect(list()).toEqual([{ rule: "WebSearch", action: "deny", clot: "graphite" }]);
    await add("Clots(*)", "deny", "all", undefined, outsider);
    expect(list()).toHaveLength(1);
    expect(view()).toMatchObject({ previous: "", body: "deny: Clots(*)", warning: "From an outsider's report." });
    await answer("allow");
    expect(list()).toContainEqual({ rule: "Clots(*)", action: "deny" });
  });

  it("does the same for a worker started from one, and for a shared ask made a deny", async () => {
    await add("WebSearch", "ask");
    await tools.change(ctx({ kind: "event", outsider: true, worker: { id: "w1", title: "t" } }), { rule: "WebSearch", scope: "all", action: "deny" });
    expect(list()).toEqual([{ rule: "WebSearch", action: "ask" }]);
    expect(view().warning).toBe("From an outsider's report.");
  });
});

describe("/permissions", () => {
  it("lists the shared rules, then the Clot's own", async () => {
    await add("WebSearch", "deny", "all", "no searching");
    await add("Bash(npm publish:*)", "ask", "this");
    await config.save({ permissions: [...list(), { rule: "Browser(x.test)", action: "ask", clot: "shop" }] });
    expect(tools.list("graphite")).toBe("Permission rules for graphite\n\nAll Clots:\n- deny `WebSearch` (Note from graphite: no searching)\n\ngraphite only:\n- ask `Bash(npm publish:*)`");
  });

  it("undoes only a change that still stands", async () => {
    await add("WebSearch", "ask");
    await config.save({ permissions: [{ rule: "WebSearch", action: "deny" }] });
    expect(await edits.undo("graphite")).toEqual({ ok: false, error: "That rule has changed since; nothing was undone." });
    expect(list()).toEqual([{ rule: "WebSearch", action: "deny" }]);
  });
});

describe("the user's own edit of the whole list", () => {
  it("applies either way at once, keeping the entries the page was not shown", async () => {
    await config.save({ permissions: [{ rule: "Bash(", action: "deny" }, { rule: "WebSearch", action: "deny" }] });
    const done = await edits.setAll([{ rule: "WebSearch", action: "ask" }], edits.version());
    expect(done).toMatchObject({ ok: true });
    expect(list()).toEqual([{ rule: "WebSearch", action: "ask" }, { rule: "Bash(", action: "deny" }]);
  });

  it("refuses a save against a list that has changed", async () => {
    const version = edits.version();
    await add("WebSearch");
    expect(await edits.setAll([], version)).toEqual({ ok: false, conflict: true, error: "The rules changed meanwhile. Reload to see them." });
    expect(list()).toHaveLength(1);
  });
});

describe("the offer of new defaults", () => {
  it("adds them all on a yes, and none on a no", async () => {
    const payload: PermissionPayload = { op: "defaults", rules: [{ id: "a", rule: "Bash(cargo *yank*)", note: "Publishing a package" }, { id: "b", rule: "Delete(**)", note: "Deleting" }], outsider: false };
    const kind = permissionKind({ edits });
    await asks.open(kind, "graphite", payload, { summary: "new default permission rules", dedupe: "defaults", max: 1 });
    expect(view()).toMatchObject({ heading: "New default rules", previous: "", body: "ask: Bash(cargo *yank*)\nask: Delete(**)" });
    // A message the user types goes to the Clot, not into this card.
    expect(await asks.onUserMessage("graphite", "hello")).toBe(false);
    await answer("allow");
    expect(list()).toEqual([{ rule: "Bash(cargo *yank*)", action: "ask", note: "Publishing a package" }, { rule: "Delete(**)", action: "ask", note: "Deleting" }]);
    await config.save({ permissions: [] });
    await asks.open(kind, "graphite", payload, { summary: "new default permission rules", dedupe: "defaults", max: 1 });
    await answer("block");
    expect(list()).toEqual([]);
  });
});

describe("the permission tools of a turn", () => {
  it("are there for a main session and a worker when the daemon has rules", async () => {
    const deps = { permissions: tools, senders: {} } as unknown as ToolDeps;
    const shared = makeSharedTools(deps, ctx({ kind: "event" }));
    expect(await shared.permissionList!()).toContain("Permission rules for graphite");
    await shared.permissionAdd!({ rule: "WebSearch", action: "deny", scope: "this" });
    expect(list()).toHaveLength(1);
    expect(await shared.permissionRemove!({ rule: "WebSearch", scope: "this" })).toContain("Put to the user");
    expect(await shared.permissionChange!({ rule: "WebSearch", scope: "this", action: "ask" })).toContain("Put to the user");
  });

  it("carry the turn's outsider mark: a shared rule added there only opens a marked card", async () => {
    const shared = makeSharedTools({ permissions: tools, senders: {} } as unknown as ToolDeps, ctx({ kind: "event", outsider: true }));
    expect(await shared.permissionAdd!({ rule: "Clots(*)", action: "deny", scope: "all" })).toContain("Put to the user");
    expect(view()).toMatchObject({ previous: "", body: "deny: Clots(*)", warning: "From an outsider's report." });
    await answer("block");
    expect(list()).toEqual([]);
    expect(pushes).toBe(0);
    expect(said).toEqual([]);
  });
});

describe("a rule the file holds that cannot be applied", () => {
  it("is told once, and again only when it changes", async () => {
    const state = { getState: (k: string) => store.getState(k), setState: (k: string, v: string) => store.setState(k, v) };
    const told: string[] = [];
    const tell = async (text: string) => void told.push(text);
    await config.save({ permissions: [{ rule: "Bash(", action: "deny" }] });
    await announceSkippedRules(state, rules.skipped(), tell);
    await announceSkippedRules(state, rules.skipped(), tell);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^The permission rule Bash\( is not applied: /);
  });
});

describe("a rule the file holds twice", () => {
  it("is changed as the page shows it: by its deny", async () => {
    fs.writeFileSync(file, JSON.stringify({ ...base, permissions: [{ rule: "WebSearch", action: "ask" }, { rule: "WebSearch", action: "deny" }] }));
    config.close();
    config = new ConfigStore({ file, envFile: path.join(dir, ".env"), env: new LiveEnv(path.join(dir, ".env"), {}) });
    edits = new PermissionEdits({ config, store });
    expect(await edits.swap(undefined, "WebSearch", "deny", undefined)).toMatchObject({ ok: true });
    expect(list()).toEqual([]);
  });

  it("is not undone once its note has changed", async () => {
    await add("WebSearch", "ask");
    await config.save({ permissions: [{ rule: "WebSearch", action: "ask", note: "mine" }] });
    expect(await edits.undo("graphite")).toEqual({ ok: false, error: "That rule has changed since; nothing was undone." });
    expect(list()).toEqual([{ rule: "WebSearch", action: "ask", note: "mine" }]);
  });
});

describe("undoing a change that added a note", () => {
  it("takes the note away again", async () => {
    await config.save({ permissions: [{ rule: "WebSearch", action: "ask" }] });
    const done = await edits.swap(undefined, "WebSearch", "ask", { action: "deny", note: "Not now" });
    if (!done.ok) throw new Error(done.error);
    edits.keepUndo("graphite", { rule: "WebSearch", before: done.before, after: done.after });
    expect(await edits.undo("graphite")).toMatchObject({ ok: true });
    expect(list()).toEqual([{ rule: "WebSearch", action: "ask" }]);
  });
});
