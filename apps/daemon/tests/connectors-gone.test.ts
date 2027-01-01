import { beforeEach, describe, expect, it, vi } from "vitest";
import { Asks } from "../src/asks.js";
import { connectorsGone } from "../src/connectors-gone.js";
import { Store } from "../src/store.js";
import { FakeConversation } from "./helpers/conversation.js";

let store: Store;
let asks: Asks;
let conv: FakeConversation;
let notes: [string, string][];
const settle = (post = async (clot: string, text: string) => void notes.push([clot, text])) => connectorsGone({ store, asks, first: () => "home", post });
/** As the version before filed it: no kind of this name exists any more. */
const old = (over: { state?: "busy" } = {}) => {
  const id = store.createAsk({ kind: "connector", clot: "home", payload: { name: "mcp__claude_ai_Gmail__send_email", args: {}, outsider: false }, summary: "send_email on claude.ai Gmail", openedAt: 1, deadline: 10_000, dedupe: "x", outsider: false, persistent: false });
  if (over.state) store.moveAsk(id, "open", "busy");
  return id;
};

beforeEach(() => {
  store = new Store(":memory:");
  store.upsertClot("home");
  conv = new FakeConversation();
  notes = [];
  asks = new Asks({ store, conv, now: () => 1000, kick: () => undefined, after: () => () => undefined, emit: () => undefined, timeoutMs: () => 600_000, kinds: [] });
});

describe("an install from before the connectors went", () => {
  it.each([undefined, "busy" as const])("withdraws an open question about a connector's call once, and tells the Clot not to ask again (%s)", async (state) => {
    const id = old({ state });
    await settle();
    await asks.sweep(true);
    const line = "Withdrawn: send_email on claude.ai Gmail. claude.ai connectors are no longer supported. Connect the service in Settings › Integrations.";
    expect(conv.postsFor("home")).toEqual([line]);
    expect(store.conversation.askOutcome(id)).toMatchObject({ outcome: line, result: "withdrawn" });
    expect(store.notes("home").map((n) => n.text).join("\n")).toContain("Do not ask again.");
    await settle();
    await asks.sweep(true);
    expect(conv.postsFor("home")).toEqual([line]);
  });

  it("says once in the first Clot's chat that the connectors are not read any more, where they were", async () => {
    await settle();
    expect(notes).toEqual([]);
    store.setState("sweep-last-start", "5");
    store.setState("sweep-record", "seen");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await settle(async () => Promise.reject(new Error("busy")));
    await settle();
    await settle();
    expect(notes).toEqual([["home", "Clots no longer reads your claude.ai connectors. To keep watching those services, connect them in Settings › Integrations."]]);
    expect(store.getState("sweep-record")).toBeUndefined();
  });
});
