import { describe, expect, it } from "vitest";
import { chunkChanges, StoredSync, STORED_DEBOUNCE_MS } from "../lib/stored-sync";

type Change = { name: string; value: unknown; at: number };

function setup() {
  const sent: Change[][] = [];
  const now: Change[][] = [];
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  let clock = 1000;
  let fail = false;
  const sync = new StoredSync({
    send: async (changes) => {
      if (fail) throw new Error("offline");
      sent.push(changes);
    },
    sendNow: (changes) => void now.push(changes),
    schedule: (fn, ms) => timers.push({ fn, ms, live: true }) - 1,
    cancel: (h) => void (timers[h as number]!.live = false),
    now: () => (clock += 10),
  });
  const run = async () => {
    for (const t of timers.filter((x) => x.live)) {
      t.live = false;
      t.fn();
    }
    await Promise.resolve();
    await Promise.resolve();
  };
  return { sync, sent, now, timers, run, offline: (v: boolean) => (fail = v) };
}

/** A sync with a storage that outlives it (the browser's), and a `send` that stays on the way until the test lets it go. */
function withStorage(shared: { saved: Change[] }, clock = { t: 1000 }) {
  const sent: Change[][] = [];
  const now: Change[][] = [];
  const timers: { fn: () => void; live: boolean }[] = [];
  const held: (() => void)[] = [];
  let hold = false;
  const sync = new StoredSync({
    send: (changes) => {
      sent.push(changes);
      return hold ? new Promise<void>((resolve) => held.push(resolve)) : Promise.resolve();
    },
    sendNow: (changes) => void now.push(changes),
    schedule: (fn) => timers.push({ fn, live: true }) - 1,
    cancel: (h) => void (timers[h as number]!.live = false),
    now: () => (clock.t += 10),
    store: { load: () => structuredClone(shared.saved), save: (c) => void (shared.saved = structuredClone(c)) },
  });
  const run = async () => {
    for (const t of timers.filter((x) => x.live)) {
      t.live = false;
      t.fn();
    }
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { sync, sent, now, run, release: () => held.splice(0).forEach((f) => f()), hold: (v: boolean) => (hold = v), clock };
}

describe("StoredSync", () => {
  it("sends changes 500 ms after the first, together, the newest value of each variable", async () => {
    const { sync, sent, timers, run } = setup();
    sync.change("done", ["a"]);
    sync.change("done", ["a", "b"]);
    sync.change("note", "x");
    expect(timers.filter((t) => t.live)).toHaveLength(1);
    expect(timers[0]!.ms).toBe(STORED_DEBOUNCE_MS);
    await run();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.map((c) => [c.name, c.value])).toEqual([["done", ["a", "b"]], ["note", "x"]]);
    expect(sent[0]![0]!.at).toBeGreaterThan(1000);
    expect(sync.dirty).toBe(false);
  });

  it("sends at once, outliving the page, when the page is hidden, and cancels the timer", async () => {
    const { sync, sent, now, timers, run } = setup();
    sync.change("done", true);
    sync.flushNow();
    expect(now).toHaveLength(1);
    expect(now[0]![0]).toMatchObject({ name: "done", value: true });
    await run();
    expect(sent).toEqual([]);
    sync.flushNow();
    expect(now).toHaveLength(1);
    expect(timers.filter((t) => t.live)).toHaveLength(0);
  });

  it("keeps what could not be sent for the next try, and does not overwrite a newer change with the old one", async () => {
    const { sync, sent, run, offline } = setup();
    offline(true);
    sync.change("a", 1);
    sync.change("b", 1);
    await run();
    expect(sent).toEqual([]);
    expect(sync.dirty).toBe(true);
    offline(false);
    sync.change("a", 2);
    await run();
    await run();
    const all = sent.flat();
    expect(all.find((c) => c.name === "a")!.value).toBe(2);
    expect(all.find((c) => c.name === "b")!.value).toBe(1);
  });

  it("writes a change to storage at once and clears it when a request that carried it was answered", async () => {
    const shared = { saved: [] as Change[] };
    const { sync, run } = withStorage(shared);
    sync.change("done", true);
    expect(shared.saved.map((c) => [c.name, c.value])).toEqual([["done", true]]);
    await run();
    expect(shared.saved).toEqual([]);
  });

  it("a reload right after a change: the next page gets it back from storage, shows it and sends it again", async () => {
    const shared = { saved: [] as Change[] };
    const clock = { t: 1000 };
    const first = withStorage(shared, clock);
    first.sync.change("done", false);
    first.sync.flushNow();
    // The page goes away before the request is answered: storage still holds it.
    expect(shared.saved).toHaveLength(1);
    const second = withStorage({ saved: shared.saved }, clock);
    const recent = second.sync.recover();
    expect(recent.map((c) => [c.name, c.value])).toEqual([["done", false]]);
    await second.run();
    expect(second.sent.flat().map((c) => [c.name, c.value])).toEqual([["done", false]]);
    expect(second.sync.dirty).toBe(false);
  });

  it("an old change in storage is sent again but not shown over the daemon's values", async () => {
    const clock = { t: 1000 };
    const { sync, sent, run } = withStorage({ saved: [{ name: "done", value: true, at: 1 }] }, clock);
    clock.t = 1_000_000;
    expect(sync.recover()).toEqual([]);
    await run();
    expect(sent.flat()).toHaveLength(1);
  });

  it("a request still on the way when the page goes is sent again with keepalive", async () => {
    const shared = { saved: [] as Change[] };
    const { sync, sent, now, run, hold } = withStorage(shared);
    hold(true);
    sync.change("done", true);
    await run();
    expect(sent).toHaveLength(1);
    expect(now).toEqual([]);
    sync.flushNow();
    expect(now).toHaveLength(1);
    expect(now[0]!.map((c) => [c.name, c.value])).toEqual([["done", true]]);
  });

  it("a change made while a request is on the way is sent after it, in order, not stranded", async () => {
    const shared = { saved: [] as Change[] };
    const { sync, sent, run, release, hold } = withStorage(shared);
    hold(true);
    sync.change("done", true);
    await run();
    sync.change("done", false);
    await run();
    expect(sent).toHaveLength(1);
    hold(false);
    release();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await run();
    expect(sent.map((s) => s.map((c) => c.value))).toEqual([[true], [false]]);
    expect(sent[1]![0]!.at).toBeGreaterThan(sent[0]![0]!.at);
    expect(shared.saved).toEqual([]);
  });

  it("an answer for an older change does not remove the newer one from storage", async () => {
    const shared = { saved: [] as Change[] };
    const { sync, run, release, hold } = withStorage(shared);
    hold(true);
    sync.change("done", true);
    await run();
    sync.change("done", false);
    release();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(shared.saved.map((c) => c.value)).toEqual([false]);
  });
});

describe("splitting changes into requests", () => {
  it("keeps each request within 50 changes and the byte limit, and puts a lone oversized change in a request of its own", () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ name: `v${i}`, value: i, at: 1 }));
    expect(chunkChanges(many).map((c) => c.length)).toEqual([50, 50, 20]);
    const big = [{ name: "a", value: "x".repeat(40_000), at: 1 }, { name: "b", value: "y".repeat(40_000), at: 1 }, { name: "c", value: "z".repeat(70_000), at: 1 }];
    expect(chunkChanges(big).map((c) => c.map((x) => x.name))).toEqual([["a"], ["b"], ["c"]]);
    expect(chunkChanges([])).toEqual([]);
  });
});

describe("leaving the page with a lot unsent", () => {
  it("sends one request that fits the browser's limit and keeps the rest to go the usual way", async () => {
    const { sync, sent, now, run } = setup();
    for (let i = 0; i < 120; i++) sync.change(`v${i}`, i);
    sync.flushNow();
    expect(now.map((c) => c.length)).toEqual([50]);
    await run();
    expect(sent.flat().length).toBe(70);
    expect(sync.dirty).toBe(false);
  });

  it("counts bytes, not characters, and drops what it held for a board taken down", () => {
    const wide = Array.from({ length: 3 }, (_, i) => ({ name: `w${i}`, value: "é".repeat(12_000), at: 1 }));
    expect(chunkChanges(wide).map((c) => c.length)).toEqual([2, 1]);
    const { sync, sent, now, run } = setup();
    sync.change("a", 1);
    sync.discard();
    sync.flushNow();
    void run();
    expect(sent.length + now.length).toBe(0);
  });
});
