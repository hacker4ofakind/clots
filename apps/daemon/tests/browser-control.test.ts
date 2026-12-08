import { beforeEach, describe, expect, it } from "vitest";
import { BrowserControl } from "../src/browser/control.js";
import type { Clock } from "../src/browser/manager.js";
import { GIVE_BACK_NOTE, USER_HAS_CONTROL } from "../src/browser/tools.js";

class FakeClock implements Clock {
  t = 0;
  private timers: { at: number; fn: () => void; id: number }[] = [];
  private n = 0;
  now() {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number) {
    const id = ++this.n;
    this.timers.push({ at: this.t + ms, fn, id });
    return id;
  }
  clearTimeout(h: unknown) {
    this.timers = this.timers.filter((x) => x.id !== h);
  }
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.t = next.at;
      next.fn();
    }
    this.t = end;
  }
}

const w1 = { kind: "worker", id: "w1", title: "One" } as const;
const w2 = { kind: "worker", id: "w2", title: "Two" } as const;
const main = { kind: "main" } as const;

let clock: FakeClock;
let resumed: { caller: string; text: string }[];
let held: Set<string>;
let rows: Map<string, string>;
let control: BrowserControl;
let shown: string[];

function build() {
  control = new BrowserControl({
    clock,
    manager: {
      hold: (_c, r) => void held.add(r),
      release: (_c, r) => void held.delete(r),
      notify: () => undefined,
      show: async (_c, id) => {
        shown.push(id);
        return true;
      },
      touch: () => undefined,
    },
    store: {
      getControl: (c) => rows.get(c),
      setControl: (c, s) => void (s === undefined ? rows.delete(c) : rows.set(c, s)),
      controlRows: () => [...rows].map(([clot, state]) => ({ clot, state })),
    },
    resume: (_c, caller, text) => void resumed.push({ caller: caller.kind === "main" ? "main" : caller.id, text }),
    log: () => undefined,
  });
}

beforeEach(() => {
  clock = new FakeClock();
  resumed = [];
  held = new Set();
  rows = new Map();
  shown = [];
  build();
});

describe("takeover", () => {
  it("refuses every action with the fixed string, and Give back resumes each refused caller exactly once", () => {
    control.socketOpened("a");
    expect(control.refuse("a", w1)).toBeUndefined();
    expect(control.takeover("a")).toEqual({ ok: true });
    expect(control.view("a")).toEqual({ mode: "user", via: "takeover" });
    expect(held.has("control")).toBe(true);
    expect(control.refuse("a", w1)).toBe(USER_HAS_CONTROL);
    expect(control.refuse("a", w1)).toBe(USER_HAS_CONTROL);
    expect(control.refuse("a", main)).toBe(USER_HAS_CONTROL);
    expect(control.giveBack("a")).toBe(true);
    expect(resumed.sort((x, y) => x.caller.localeCompare(y.caller))).toEqual([
      { caller: "main", text: GIVE_BACK_NOTE },
      { caller: "w1", text: GIVE_BACK_NOTE },
    ]);
    expect(control.view("a")).toEqual({ mode: "clot" });
    expect(held.has("control")).toBe(false);
    expect(control.giveBack("a")).toBe(false);
    expect(resumed).toHaveLength(2);
  });

  it("releases after 30 minutes without input; input restarts the window", () => {
    control.socketOpened("a");
    control.takeover("a");
    control.refuse("a", w1);
    clock.advance(29 * 60_000);
    control.input("a");
    clock.advance(29 * 60_000);
    expect(control.view("a").mode).toBe("user");
    clock.advance(61_000);
    expect(control.view("a")).toEqual({ mode: "clot" });
    expect(resumed).toEqual([{ caller: "w1", text: GIVE_BACK_NOTE }]);
  });

  it("releases 30 s after the last stream socket closes, but not after a reload within 30 s", () => {
    control.socketOpened("a");
    control.takeover("a");
    control.socketClosed("a");
    clock.advance(20_000);
    control.socketOpened("a");
    clock.advance(60_000);
    expect(control.view("a").mode).toBe("user");
    control.socketClosed("a");
    clock.advance(31_000);
    expect(control.view("a")).toEqual({ mode: "clot" });
  });

  it("holds the browser up while a stream socket is open, and lets go when the last closes", () => {
    control.socketOpened("a");
    control.socketOpened("a");
    expect(held.has("stream")).toBe(true);
    control.socketClosed("a");
    expect(held.has("stream")).toBe(true);
    control.socketClosed("a");
    expect(held.has("stream")).toBe(false);
  });

  it("releases at once when the user says the pane was closed", () => {
    control.socketOpened("a");
    control.takeover("a");
    control.paneClosed("a");
    expect(control.view("a")).toEqual({ mode: "clot" });
  });
});

describe("intervention", () => {
  const open = () => control.openIntervention("a", { caller: w1, tabId: "t7", instruction: "Tick the box" });

  it("is one at a time, and Take over is refused while it is open", () => {
    expect(open()).toBe(true);
    expect(open()).toBe(false);
    expect(control.takeover("a")).toEqual({ ok: false, reason: expect.stringContaining("intervention") });
    expect(control.view("a")).toEqual({ mode: "clot" });
  });

  it("gives the user control only when Open browser is pressed, and shows the caller's tab", async () => {
    open();
    expect(control.refuse("a", w2)).toBeUndefined();
    expect(await control.openBrowser("a", 12)).toEqual({ ok: true, tabId: "t7" });
    expect(shown).toEqual(["t7"]);
    expect(control.view("a")).toEqual({ mode: "user", via: "intervention", instruction: "Tick the box", askId: "12" });
    expect(control.intervention("a")?.opened).toBe(true);
    expect(control.refuse("a", w2)).toBe(USER_HAS_CONTROL);
  });

  it("on Done resumes the other refused workers but not its own caller, whom the ask's close tells", async () => {
    open();
    await control.openBrowser("a", 12);
    control.refuse("a", w2);
    control.refuse("a", w1);
    control.interventionClosed("a", "done");
    expect(resumed).toEqual([{ caller: "w2", text: GIVE_BACK_NOTE }]);
    expect(control.view("a")).toEqual({ mode: "clot" });
    expect(control.intervention("a")).toBeUndefined();
    expect(control.takeover("a")).toEqual({ ok: true });
  });

  it("a withdrawn intervention that was never opened leaves control with the Clot", () => {
    open();
    control.interventionClosed("a", "withdrawn");
    expect(control.view("a")).toEqual({ mode: "clot" });
    expect(resumed).toEqual([]);
  });

  it("Give back does not end an intervention: only Done does", async () => {
    open();
    await control.openBrowser("a", 12);
    expect(control.giveBack("a")).toBe(false);
    expect(control.view("a").mode).toBe("user");
  });
});

describe("a daemon restart", () => {
  it("brings control and an open intervention back, with the refused callers still to resume", async () => {
    control.socketOpened("a");
    control.openIntervention("a", { caller: w1, tabId: "t7", instruction: "Tick the box" });
    await control.openBrowser("a", 12);
    control.refuse("a", w2);
    build();
    control.restore();
    expect(control.view("a")).toEqual({ mode: "user", via: "intervention", instruction: "Tick the box", askId: "12" });
    expect(control.intervention("a")?.opened).toBe(true);
    control.interventionClosed("a", "done");
    expect(resumed).toEqual([{ caller: "w2", text: GIVE_BACK_NOTE }]);
  });

  it("releases a restored takeover when no stream comes back within 30 s", () => {
    control.socketOpened("a");
    control.takeover("a");
    control.refuse("a", main);
    build();
    control.restore();
    expect(control.view("a").mode).toBe("user");
    clock.advance(31_000);
    expect(control.view("a")).toEqual({ mode: "clot" });
    expect(resumed).toEqual([{ caller: "main", text: GIVE_BACK_NOTE }]);
  });
});
