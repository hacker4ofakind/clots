import { beforeEach, describe, expect, it } from "vitest";
import type { ConnectorCall } from "../src/agent/runner.js";
import { Asks } from "../src/asks.js";
import { CONNECTOR_FILED, CONNECTOR_YES_MS, ConnectorCalls, connectorKind } from "../src/asks/connector.js";
import { Store } from "../src/store.js";
import { FakeConversation } from "./helpers/conversation.js";

let store: Store;
let asks: Asks;
let calls: ConnectorCalls;
let clock: number;
let told: { clot: string; id: string; text: string }[];
let workerThere: boolean;

const call = (args: Record<string, unknown> = { to: "a@b.c", subject: "Hi" }): ConnectorCall => ({ name: "mcp__claude_ai_Gmail__send_email", server: "claude.ai Gmail", tool: "send_email", args, description: "Sends an email." });
const open = () => store.openAsks("graphite").filter((a) => a.kind === "connector");

beforeEach(() => {
  store = new Store(":memory:");
  store.upsertClot("graphite");
  store.createSession({ id: "s1", clot: "graphite", seed: null });
  clock = Date.UTC(2026, 11, 7, 12);
  told = [];
  workerThere = true;
  calls = new ConnectorCalls({ store, ask: (clot, payload, o) => asks.open(kind, clot, payload, { ...o, max: 5 }), now: () => clock });
  const kind = connectorKind({ calls, tellWorker: async (clot, id, text) => (workerThere ? (told.push({ clot, id, text }), true) : false) });
  asks = new Asks({ store, conv: new FakeConversation(), now: () => clock, kick: () => undefined, after: () => () => undefined, emit: () => undefined, timeoutMs: () => 600_000, kinds: [kind] });
});

describe("connector calls that may change things", () => {
  it("puts the call to the user with every argument, once for the same call", async () => {
    const gate = calls.gate("graphite", { outsider: false });
    expect(await gate.ask(call())).toBe(CONNECTOR_FILED);
    expect(await gate.ask(call())).toContain("already with the user");
    expect(open()).toHaveLength(1);
    expect(open()[0]!.payload).toMatchObject({ server: "claude.ai Gmail", tool: "send_email", args: { to: "a@b.c", subject: "Hi" } });
    expect(gate.take(call())).toBe(false);
  });

  it("on a yes, lets exactly that call through once, and tells the main session to make it", async () => {
    const gate = calls.gate("graphite", { outsider: false });
    await gate.ask(call());
    await asks.answer(open()[0]!.id, { action: "allow" });
    expect(gate.take(call({ to: "other@b.c", subject: "Hi" }))).toBe(false);
    expect(gate.take(call())).toBe(true);
    expect(gate.take(call())).toBe(false);
    const row = store.nextPending("graphite");
    expect(row?.text).toContain("[From the daemon] The user allowed send_email on claude.ai Gmail");
    expect(row?.text).toContain('"to": "a@b.c"');
  });

  it("lets a yes lapse after a day", async () => {
    const gate = calls.gate("graphite", { outsider: false });
    await gate.ask(call());
    await asks.answer(open()[0]!.id, { action: "allow" });
    clock += CONNECTOR_YES_MS + 1;
    expect(gate.take(call())).toBe(false);
  });

  it("tells the worker that asked, and the main session only when the worker is gone", async () => {
    const gate = calls.gate("graphite", { outsider: true, worker: { id: "w1", title: "Fix the docs" } });
    await gate.ask(call());
    expect(open()[0]!.payload).toMatchObject({ outsider: true, worker: { id: "w1", title: "Fix the docs" } });
    await asks.answer(open()[0]!.id, { action: "allow" });
    expect(told).toEqual([{ clot: "graphite", id: "w1", text: expect.stringContaining("Make that call now, once") }]);
    expect(store.nextPending("graphite")).toBeUndefined();

    workerThere = false;
    await gate.ask(call({ to: "c@d.e" }));
    await asks.answer(open()[0]!.id, { action: "allow" });
    expect(store.nextPending("graphite")?.text).toContain('Worker "Fix the docs" asked for it and is gone');
  });

  it("keeps nothing on a no", async () => {
    const gate = calls.gate("graphite", { outsider: false });
    await gate.ask(call());
    await asks.answer(open()[0]!.id, { action: "block" });
    expect(gate.take(call())).toBe(false);
    expect(open()).toEqual([]);
  });
});
