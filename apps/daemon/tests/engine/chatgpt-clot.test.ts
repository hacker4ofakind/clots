import { beforeEach, describe, expect, it } from "vitest";
import { chatgptClot, forgetChatgptClot } from "../../src/engine/chatgpt-clot.js";
import { Store } from "../../src/store.js";

let store: Store;
beforeEach(() => void (store = new Store(":memory:")));

describe("the Clot on the ChatGPT plan", () => {
  it("is the one the old key named, unless its session is Claude Code's, until it is deleted", () => {
    const there = () => true;
    store.createSession({ id: "s", clot: "x", seed: null });
    store.markSessionStarted("s");
    expect(chatgptClot(store, "x", there)).toBeUndefined();
    store.engine.begin("s", "x");
    expect(chatgptClot(store, "x", there)).toBe("x");
    expect(chatgptClot(store, undefined, there)).toBe("x");
    forgetChatgptClot(store, "another");
    expect(chatgptClot(store, undefined, there)).toBe("x");
    forgetChatgptClot(store, "x");
    expect(chatgptClot(store, undefined, there)).toBeUndefined();
  });
});
