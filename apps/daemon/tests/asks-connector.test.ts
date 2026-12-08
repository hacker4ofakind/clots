import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { ConnectorCall } from "../src/agent/runner.js";
import { Asks } from "../src/asks.js";
import { CONNECTOR_FILED, CONNECTOR_YES_MS, ConnectorCalls, connectorKind, mainTurnKey, workerTurnKey } from "../src/asks/connector.js";
import { stable } from "../src/mcp/calls.js";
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
const mainGate = (turn = "m1") => calls.gate("graphite", { outsider: false, turn: mainTurnKey(turn) });
/** The gate of the main session's turn that the row waiting for it starts, as the Clot makes it. */
const toldGate = () => mainGate(store.nextPending("graphite")?.id ?? "none");
/** Asks and allows. */
const allowed = async (args?: Record<string, unknown>) => {
  await mainGate().ask(call(args));
  const { id } = open()[0]!;
  await asks.answer(id, { action: "allow" });
};

beforeEach(() => {
  store = new Store(":memory:");
  store.upsertClot("graphite");
  store.createSession({ id: "s1", clot: "graphite", seed: null });
  clock = Date.UTC(2026, 11, 7, 12);
  told = [];
  workerThere = true;
  calls = new ConnectorCalls({ store, ask: (clot, payload, o) => asks.open(kind, clot, payload, { ...o, max: 5 }), now: () => clock });
  const kind = connectorKind({ calls, tellWorker: async (clot, id, text) => (workerThere ? (told.push({ clot, id, text }), 3) : undefined) });
  asks = new Asks({ store, conv: new FakeConversation(), now: () => clock, kick: () => undefined, after: () => () => undefined, emit: () => undefined, timeoutMs: () => 600_000, kinds: [kind] });
});

describe("connector calls that may change things", () => {
  it("puts the call to the user with every argument, once for the same call", async () => {
    const gate = mainGate();
    expect(await gate.ask(call())).toBe(CONNECTOR_FILED);
    expect(await gate.ask(call())).toContain("already with the user");
    expect(open()).toHaveLength(1);
    expect(open()[0]!.payload).toMatchObject({ server: "claude.ai Gmail", tool: "send_email", args: { to: "a@b.c", subject: "Hi" } });
    expect(gate.take(call())).toBe(false);
  });

  it("on a yes, tells the main session to make exactly that call, and lets it through once in that turn", async () => {
    await allowed();
    expect(toldGate().take(call({ to: "other@b.c", subject: "Hi" }))).toBe(false);
    expect(toldGate().take(call())).toBe(true);
    expect(toldGate().take(call())).toBe(false);
    const row = store.nextPending("graphite");
    expect(row?.id).toMatch(/^connector-yes:/);
    expect(row?.text).toContain("[From the daemon] The user allowed send_email on claude.ai Gmail");
    expect(row?.text).toContain("The yes ends with this turn");
    expect(row?.text).toContain('"to": "a@b.c"');
  });

  it("asks again for an identical call in any other turn, such as after the told turn failed without making it", async () => {
    await allowed();
    const later = mainGate("m2");
    expect(later.take(call())).toBe(false);
    expect(await later.ask(call())).toBe(CONNECTOR_FILED);
    expect(open()).toHaveLength(1);
    // The turn that was told still has its yes, whatever ran before it.
    expect(toldGate().take(call())).toBe(true);
  });

  it("lets a yes lapse when its turn has not run for a day", async () => {
    await allowed();
    clock += CONNECTOR_YES_MS + 1;
    expect(toldGate().take(call())).toBe(false);
  });

  it("does not take a yes kept without a turn", () => {
    store.setState(`connector-yes:graphite:${createHash("sha256").update(`${call().name}\n${stable(call().args)}`).digest("hex")}`, String(clock + 1000));
    expect(mainGate().take(call())).toBe(false);
  });

  it("tells the worker that asked, for its turn that reads it, and the main session only when the worker is gone", async () => {
    const gateOf = (turn: number) => calls.gate("graphite", { outsider: true, turn: workerTurnKey("w1", turn), worker: { id: "w1", title: "Fix the docs" } });
    await gateOf(2).ask(call());
    expect(open()[0]!.payload).toMatchObject({ outsider: true, worker: { id: "w1", title: "Fix the docs" } });
    await asks.answer(open()[0]!.id, { action: "allow" });
    expect(told).toEqual([{ clot: "graphite", id: "w1", text: expect.stringContaining("Make that call now, once") }]);
    expect(store.nextPending("graphite")).toBeUndefined();
    expect(mainGate().take(call())).toBe(false);
    expect(gateOf(4).take(call())).toBe(false);
    expect(gateOf(3).take(call())).toBe(true);

    workerThere = false;
    await gateOf(3).ask(call({ to: "c@d.e" }));
    await asks.answer(open()[0]!.id, { action: "allow" });
    expect(store.nextPending("graphite")?.text).toContain('Worker "Fix the docs" asked for it and is gone');
    expect(toldGate().take(call({ to: "c@d.e" }))).toBe(true);
  });

  it("keeps nothing on a no", async () => {
    const gate = mainGate();
    await gate.ask(call());
    await asks.answer(open()[0]!.id, { action: "block" });
    expect(toldGate().take(call())).toBe(false);
    expect(open()).toEqual([]);
  });
});
