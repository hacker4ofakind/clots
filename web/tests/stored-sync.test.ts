import { describe, expect, it } from "vitest";
import { StoredSync, STORED_DEBOUNCE_MS } from "../lib/stored-sync";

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
});
