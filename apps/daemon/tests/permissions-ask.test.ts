import { beforeEach, describe, expect, it } from "vitest";
import { Asks } from "../src/asks.js";
import { CALL_YES_MS, mainTurnKey, RepeatCalls, toolKind, type ToolPayload, workerTurnKey } from "../src/asks/tool.js";
import { PermissionRules } from "../src/permissions/rules.js";
import { Store } from "../src/store.js";
import { FakeConversation } from "./helpers/conversation.js";

let store: Store;
let asks: Asks;
let calls: RepeatCalls;
let told: { id: string; text: string }[];
let denied: string | undefined;
let clock: number;

const rule = new PermissionRules(() => [{ rule: "Bash(npm *publish*)", action: "ask", note: "Publishing a package" }]).forClot("graphite").ask[0]!;
const publish = (over: Record<string, unknown> = {}) => ({ name: "Bash", args: { command: "npm publish --token=sekrit123", description: "Publish", ...over } });
const open = () => store.openAsks("graphite").filter((a) => a.kind === "tool");
const gate = (turn = "m1", outsider = false) => calls.gate("graphite", { outsider, turn: mainTurnKey(turn) });
const toldGate = () => gate(store.nextPending("graphite")?.id ?? "none");

beforeEach(() => {
  store = new Store(":memory:");
  store.upsertClot("graphite");
  store.createSession({ id: "s1", clot: "graphite", seed: null });
  told = [];
  denied = undefined;
  clock = 1000;
  calls = new RepeatCalls({ store, ask: (clot, payload, o) => asks.open(kind, clot, payload, { ...o, max: 5 }), mask: (value) => JSON.parse(JSON.stringify(value).replaceAll("sekrit123", "***")), now: () => clock });
  const kind = toolKind({ calls, denied: () => denied, tellWorker: async (_clot, id, text) => (told.push({ id, text }), 3) });
  asks = new Asks({ store, conv: new FakeConversation(), now: () => 1000, kick: () => undefined, after: () => () => undefined, emit: () => undefined, timeoutMs: () => 600_000, kinds: [kind] });
});

describe("the tool ask", () => {
  it("says which rule asks, and shows the call with its secrets masked", async () => {
    expect(await gate().askRule(publish(), rule)).toBe("Asked the user: Bash(npm *publish*) asks before this. If they allow it you are told; then make exactly the same call again in that turn.");
    const payload = open()[0]!.payload as ToolPayload;
    expect(JSON.stringify(payload)).not.toContain("sekrit123");
    const view = asks.snapshot(open()[0]!)!.view;
    expect(view.heading).toBe("Allow graphite to run Bash?");
    expect(view.rows).toEqual([
      { label: "Tool", value: "Bash" },
      { label: "Rule", value: "Bash(npm *publish*)" },
      { label: "Note", value: "Publishing a package" },
    ]);
    expect(view.body).toBe("npm publish --token=***");
    expect(view.warning).toBeUndefined();
  });

  it("names a rule it could not tell as a permission rule", async () => {
    expect(await gate().askRule(publish(), undefined)).toContain("Asked the user: a permission rule asks before this.");
  });

  it("asks once for the same command, whatever else the call says", async () => {
    await gate().askRule(publish(), rule);
    expect(await gate().askRule(publish({ description: "Again", timeout: 5 }), rule)).toContain("already with the user");
    expect(open()).toHaveLength(1);
  });

  it("on a yes lets exactly the unmasked command through once, in the turn that is told", async () => {
    await gate().askRule(publish(), rule);
    await asks.answer(open()[0]!.id, { action: "allow" });
    const row = store.nextPending("graphite")!;
    expect(row.text).toContain("[From the daemon] The user allowed Bash");
    expect(row.text).not.toContain("sekrit123");
    expect(toldGate().take({ name: "Bash", args: { command: "npm publish --token=other" } })).toBe(false);
    expect(toldGate().take(publish({ description: "Retry" }))).toBe(true);
    expect(toldGate().take(publish())).toBe(false);
  });

  it("keys a call that is not a shell line on its whole input", async () => {
    const call = { name: "mcp__clots__email_send", args: { to: "a@b.c" } };
    await gate().askRule(call, undefined);
    expect(asks.snapshot(open()[0]!)!.view.heading).toBe("Allow graphite to run email_send?");
    await asks.answer(open()[0]!.id, { action: "allow" });
    expect(toldGate().take({ ...call, args: { to: "other@b.c" } })).toBe(false);
    expect(toldGate().take(call)).toBe(true);
  });

  it("tells the worker that asked, showing its title and worktree", async () => {
    const workerGate = (turn: number) => calls.gate("graphite", { outsider: true, turn: workerTurnKey("w1", turn), worker: { id: "w1", title: "Release", worktree: "/workspace/worktrees/w1" } });
    await workerGate(2).askRule(publish(), rule);
    const view = asks.snapshot(open()[0]!)!.view;
    expect(view.rows).toContainEqual({ label: "Asked by", value: 'Worker "Release"' });
    expect(view.rows).toContainEqual({ label: "Worktree", value: "/workspace/worktrees/w1" });
    expect(view.warning).toBe("From an outsider's report.");
    await asks.answer(open()[0]!.id, { action: "allow" });
    expect(told).toEqual([{ id: "w1", text: expect.stringContaining("exactly the same call again") }]);
    expect(store.nextPending("graphite")).toBeUndefined();
    expect(workerGate(3).take(publish())).toBe(true);
  });

  it("refuses a yes to a call a deny rule added since now refuses, and says so", async () => {
    await gate().askRule(publish(), rule);
    const { id } = open()[0]!;
    denied = "Refused by the permission rule Bash(npm:*).";
    expect(await asks.answer(id, { action: "allow" })).toMatchObject({ status: "answered", result: "failed", outcome: expect.stringContaining("Refused by the permission rule Bash(npm:*).") });
    expect(toldGate().take(publish())).toBe(false);
    expect(store.nextPending("graphite")).toBeUndefined();
  });

  it("keeps nothing on a no", async () => {
    await gate().askRule(publish(), rule);
    await asks.answer(open()[0]!.id, { action: "block" });
    expect(toldGate().take(publish())).toBe(false);
  });
});

describe("a shell yes and its folder", () => {
  const worktree = "/workspace/worktrees/w1";
  const at = (cwd: string) => ({ ...publish(), cwd });
  const workerGate = (turn: number) => calls.gate("graphite", { outsider: false, turn: workerTurnKey("w1", turn), worker: { id: "w1", title: "Release", worktree } });

  it("is for the same command in the same folder only, and says which", async () => {
    await workerGate(2).askRule(at(`${worktree}/pkg`), rule);
    expect(asks.snapshot(open()[0]!)!.view.rows).toContainEqual({ label: "Folder", value: `${worktree}/pkg` });
    await asks.answer(open()[0]!.id, { action: "allow" });
    expect(told[0]!.text).toContain(`Run it from ${worktree}/pkg`);
    expect(workerGate(3).take(at(worktree))).toBe(false);
    expect(workerGate(3).take(at(`${worktree}/pkg`))).toBe(true);
  });

  it("does not hand the call over when the worker that asked is gone", async () => {
    const kind = toolKind({ calls, denied: () => undefined, tellWorker: async () => undefined });
    asks = new Asks({ store, conv: new FakeConversation(), now: () => 1000, kick: () => undefined, after: () => () => undefined, emit: () => undefined, timeoutMs: () => 600_000, kinds: [kind] });
    calls = new RepeatCalls({ store, ask: (clot, payload, o) => asks.open(kind, clot, payload, { ...o, max: 5 }), now: () => 1000 });
    await workerGate(2).askRule(at(worktree), rule);
    await asks.answer(open()[0]!.id, { action: "allow" });
    expect(open()).toEqual([]);
    expect(store.nextPending("graphite")?.text ?? "").not.toContain("yours to make");
    expect(toldGate().take(at(worktree))).toBe(false);
  });

  it("lets a yes lapse when its turn has not run for a day", async () => {
    await gate().askRule(publish(), rule);
    await asks.answer(open()[0]!.id, { action: "allow" });
    clock += CALL_YES_MS + 1;
    expect(toldGate().take(publish())).toBe(false);
  });
});
