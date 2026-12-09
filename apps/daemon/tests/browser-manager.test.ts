import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { type BrowserHost, BrowserManager, type Clock, type Conn, type Tab } from "../src/browser/manager.js";
import { BrowserStore } from "../src/browser/store.js";

/** A clock the tests move by hand. Timers due within an advance run in order, with the promises they start settled in between. */
class FakeClock implements Clock {
  t = 1_000_000;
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
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.t = Math.max(this.t, next.at);
      next.fn();
      await settle();
    }
    this.t = end;
    await settle();
  }
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

class FakeConn implements Conn {
  private tabList: Tab[] = [];
  private h!: Parameters<Conn["on"]>[0];
  private n = 0;
  fronted: string[] = [];
  closed: string[] = [];
  disconnected = false;
  constructor(initial: string[] = ["t0"]) {
    for (const id of initial) this.tabList.push(this.make(id));
  }
  private make(id: string): Tab {
    const tab: Tab = {
      id,
      page: { fake: id } as never,
      url: "about:blank",
      title: "",
      front: async () => void this.fronted.push(id),
      close: async () => {
        this.closed.push(id);
        this.tabList = this.tabList.filter((t) => t.id !== id);
        this.h.closed(id);
      },
    };
    return tab;
  }
  tabs() {
    return [...this.tabList];
  }
  async newTab() {
    const tab = this.make(`n${++this.n}`);
    this.tabList.push(tab);
    this.h.page(tab, undefined);
    return tab;
  }
  popup(openerId: string) {
    const tab = this.make(`p${++this.n}`);
    this.tabList.push(tab);
    this.h.page(tab, openerId);
    return tab;
  }
  userTab() {
    const tab = this.make(`u${++this.n}`);
    this.tabList.push(tab);
    this.h.page(tab, undefined);
    return tab;
  }
  on(h: Parameters<Conn["on"]>[0]) {
    this.h = h;
  }
  async disconnect() {
    this.disconnected = true;
  }
  /** `pagesFirst`: like Playwright, every page closes before the disconnect is reported. */
  crash(pagesFirst = false) {
    if (pagesFirst) for (const t of [...this.tabList]) this.h.closed(t.id);
    this.h.disconnected();
  }
}

class FakeHost implements BrowserHost {
  running = new Set<string>();
  starts: string[] = [];
  fail: string | undefined;
  async start(clot: string) {
    this.starts.push(clot);
    if (this.fail !== undefined) throw new Error(this.fail);
    this.running.add(clot);
    return { cdp: 1000, vnc: 2000 };
  }
  async stop(clot: string) {
    this.running.delete(clot);
  }
  async status(clot: string) {
    return this.running.has(clot) ? ("running" as const) : ("stopped" as const);
  }
}

let clock: FakeClock;
let host: FakeHost;
let store: BrowserStore;
let conns: Map<string, FakeConn>;
let initialTabs: string[];
let max: number;
let control: Record<string, "clot" | "user">;
let manager: BrowserManager;
const hostOf = (clot: string) => (clot.startsWith("other") ? "other" : "local");
let lastClot = "";

function build() {
  manager = new BrowserManager({
    host: {
      start: (clot) => {
        lastClot = clot;
        return host.start(clot);
      },
      stop: (c) => host.stop(c),
      status: (c) => host.status(c),
    },
    connect: async () => {
      const c = new FakeConn(initialTabs);
      conns.set(lastClot, c);
      return c;
    },
    store,
    clock,
    maxBrowsers: () => max,
    hostOf,
    control: (clot) => (control[clot] === "user" ? { mode: "user", via: "takeover" } : { mode: "clot" }),
    log: () => undefined,
  });
}

beforeEach(() => {
  clock = new FakeClock();
  host = new FakeHost();
  store = new BrowserStore(new Database(":memory:"), () => clock.now());
  conns = new Map();
  initialTabs = ["t0"];
  max = 3;
  control = {};
  build();
});

const main = { kind: "main" } as const;
const worker = (id: string, title = `Worker ${id}`) => ({ kind: "worker", id, title }) as const;

describe("the first tab", () => {
  it("is the page Chromium opened with, owned by the main session", async () => {
    const a = await manager.acquire("a", main);
    expect(a.tabId).toBe("t0");
    expect(manager.state("a").tabs).toEqual([expect.objectContaining({ id: "t0", owner: "main", ownerLabel: "Main" })]);
    expect(manager.state("a").status).toBe("running");
  });

  it("a page with no known opener belongs to whoever owns the shown tab", async () => {
    await manager.acquire("a", main);
    const user = conns.get("a")!.userTab();
    expect(manager.tabOwner("a", user.id)).toBe("main");
  });
});

describe("maxBrowsers", () => {
  it("makes a fourth Clot's start wait until one stops, and leaves another host alone", async () => {
    for (const c of ["a", "b", "c"]) await manager.start(c);
    const rows: string[] = [];
    let done = false;
    const waiting = manager.start("d", (t) => rows.push(t)).then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    expect(manager.state("d")).toMatchObject({ status: "waiting", waitingFor: 3 });
    expect(rows).toContain("Waiting for a browser (3 running)");
    await manager.start("other1");
    expect(manager.state("other1").status).toBe("running");
    await manager.stop("b");
    await waiting;
    expect(done).toBe(true);
    expect(rows).toContain("Starting the browser");
    expect(manager.state("d").status).toBe("running");
  });

  it("lets waiting starts in when the limit goes up, before any browser stops", async () => {
    max = 1;
    await manager.start("a");
    const second = manager.start("b");
    await settle();
    expect(manager.state("b").status).toBe("waiting");
    max = 2;
    manager.limitChanged();
    await second;
    expect(manager.state("b").status).toBe("running");
  });

  it("applies a reloaded limit to the next start", async () => {
    max = 1;
    await manager.start("a");
    const second = manager.start("b");
    await settle();
    expect(manager.state("b").status).toBe("waiting");
    max = 2;
    await manager.stop("a");
    await second;
    expect(manager.state("b").status).toBe("running");
  });

  it("gives up a wait after ten minutes with the waiting message", async () => {
    max = 1;
    await manager.start("a");
    manager.hold("a", "stream");
    const waiting = manager.start("b").catch((e: Error) => e.message);
    await settle();
    await clock.advance(10 * 60_000 + 1);
    expect(await waiting).toBe("Waiting for a browser (1 running)");
    expect(manager.state("b").status).toBe("stopped");
  });
});

describe("the idle stop", () => {
  it("stops after ten minutes with no call, and a call restarts the window", async () => {
    await manager.acquire("a", main);
    await clock.advance(9 * 60_000);
    manager.touch("a");
    await clock.advance(9 * 60_000);
    expect(manager.status("a")).toBe("running");
    await clock.advance(61_000);
    expect(manager.status("a")).toBe("stopped");
    expect(host.running.has("a")).toBe(false);
    expect(store.running("a")).toBe(false);
  });

  it("does not stop while a stream is open or the user has control", async () => {
    await manager.acquire("a", main);
    manager.hold("a", "stream");
    await clock.advance(25 * 60_000);
    expect(manager.status("a")).toBe("running");
    manager.release("a", "stream");
    control.a = "user";
    await clock.advance(25 * 60_000);
    expect(manager.status("a")).toBe("running");
    control.a = "clot";
    await clock.advance(11 * 60_000);
    expect(manager.status("a")).toBe("stopped");
  });

  it("does not stop under a running tool call", async () => {
    let release!: () => void;
    const held = manager.use("a", main, () => new Promise<void>((r) => (release = r)));
    await settle();
    await clock.advance(25 * 60_000);
    expect(manager.status("a")).toBe("running");
    release();
    await held;
    await clock.advance(11 * 60_000);
    expect(manager.status("a")).toBe("stopped");
  });
});

describe("tab ownership", () => {
  it("never gives a worker another owner's tab, and makes each worker its own", async () => {
    const m = await manager.acquire("a", main);
    const w1 = await manager.acquire("a", worker("w1"));
    const w2 = await manager.acquire("a", worker("w2"));
    expect(new Set([m.tabId, w1.tabId, w2.tabId]).size).toBe(3);
    expect(manager.switchTab("a", worker("w1"), w2.tabId)).toBe(false);
    expect(manager.switchTab("a", worker("w1"), m.tabId)).toBe(false);
    expect((await manager.acquire("a", worker("w1"))).tabId).toBe(w1.tabId);
    const labels = Object.fromEntries(manager.state("a").tabs.map((t) => [t.owner, t.ownerLabel]));
    expect(labels).toEqual({ main: "Main", w1: "Worker w1", w2: "Worker w2" });
  });

  it("gives a popup from a worker's tab to that worker", async () => {
    await manager.acquire("a", main);
    const w = await manager.acquire("a", worker("w1"));
    const popup = conns.get("a")!.popup(w.tabId);
    expect(manager.tabOwner("a", popup.id)).toBe("w1");
    expect(manager.state("a").tabs.find((t) => t.id === popup.id)?.ownerLabel).toBe("Worker w1");
  });

  it("caps a worker at five tabs: a sixth page closes at once", async () => {
    await manager.acquire("a", main);
    const w = await manager.acquire("a", worker("w1"));
    for (let i = 0; i < 4; i++) conns.get("a")!.popup(w.tabId);
    expect(manager.ownerTabs("a", "w1")).toHaveLength(5);
    const sixth = conns.get("a")!.popup(w.tabId);
    await settle();
    expect(conns.get("a")!.closed).toEqual([sixth.id]);
    expect(manager.ownerTabs("a", "w1")).toHaveLength(5);
  });

  it("closeOwner closes exactly that worker's tabs", async () => {
    await manager.acquire("a", main);
    const w1 = await manager.acquire("a", worker("w1"));
    const w2 = await manager.acquire("a", worker("w2"));
    const popup = conns.get("a")!.popup(w1.tabId);
    await manager.closeOwner("a", "w1");
    expect(conns.get("a")!.closed.sort()).toEqual([w1.tabId, popup.id].sort());
    expect(manager.ownerTabs("a", "w2")).toEqual([w2.tabId]);
    expect(manager.ownerTabs("a", "main")).toEqual(["t0"]);
  });

  it("moves the shown tab to the tab with the latest action when it closes, and workers' actions never move it", async () => {
    await manager.acquire("a", main);
    await manager.show("a", "t0");
    clock.t += 10;
    const w1 = await manager.acquire("a", worker("w1"));
    clock.t += 10;
    const w2 = await manager.acquire("a", worker("w2"));
    expect(manager.shownTab("a")).toBe("t0");
    clock.t += 10;
    await manager.acquire("a", worker("w1"));
    expect(manager.shownTab("a")).toBe("t0");
    await manager.show("a", w2.tabId);
    expect(manager.shownTab("a")).toBe(w2.tabId);
    await conns.get("a")!.tabs().find((t) => t.id === w2.tabId)!.close();
    expect(manager.shownTab("a")).toBe(w1.tabId);
  });

  it("puts the shown tab back in front when a new page appears", async () => {
    await manager.acquire("a", main);
    await manager.show("a", "t0");
    const conn = conns.get("a")!;
    conn.fronted.length = 0;
    await manager.acquire("a", worker("w1"));
    expect(conn.fronted.at(-1)).toBe("t0");
  });
});

describe("tabs opened and closed by the user's hand", () => {
  it("opens a blank tab for the main session and shows it, and not while the browser is stopped", async () => {
    expect(await manager.openTab("a")).toBeUndefined();
    await manager.acquire("a", main);
    const id = await manager.openTab("a");
    expect(id).toBeDefined();
    expect(manager.state("a").shownTabId).toBe(id);
    expect(manager.state("a").tabs.filter((t) => t.owner === "main")).toHaveLength(2);
  });

  it("closes a main tab by the user's hand and keeps one tab open", async () => {
    const first = await manager.acquire("a", main);
    expect(await manager.closeTab("a", "nope", "user")).toBe(false);
    expect(await manager.closeTab("a", first.tabId, "user")).toBe(true);
    expect(manager.state("a").tabs).toHaveLength(1);
    expect(manager.state("a").tabs[0]).toMatchObject({ owner: "main" });
    expect(manager.state("a").tabs[0]!.id).not.toBe(first.tabId);
  });

  it("closes a worker's tab by the user's hand and tells that worker, once, at its next call", async () => {
    await manager.acquire("a", main);
    const w1 = await manager.acquire("a", worker("w1"));
    const popup = conns.get("a")!.popup(w1.tabId);
    const w2 = await manager.acquire("a", worker("w2"));
    expect(await manager.closeTab("a", popup.id, "user")).toBe(true);
    expect(manager.ownerTabs("a", "w1")).toEqual([w1.tabId]);
    // Another worker is told nothing; the owner is told, and only once.
    expect((await manager.acquire("a", worker("w2"))).userClosed).toEqual([]);
    expect((await manager.acquire("a", main)).userClosed).toEqual([]);
    expect((await manager.acquire("a", worker("w1"))).userClosed).toEqual([expect.objectContaining({ owner: "w1", ownerLabel: "Worker w1" })]);
    expect((await manager.acquire("a", worker("w1"))).userClosed).toEqual([]);
    expect(manager.ownerTabs("a", "w2")).toEqual([w2.tabId]);
  });

  it("gives the worker a fresh tab at its next call when the user closed its last one", async () => {
    await manager.acquire("a", main);
    const w = await manager.acquire("a", worker("w1"));
    expect(await manager.closeTab("a", w.tabId, "user")).toBe(true);
    expect(manager.ownerTabs("a", "w1")).toEqual([]);
    const next = await manager.acquire("a", worker("w1"));
    expect(next.tabId).not.toBe(w.tabId);
    expect(manager.ownerTabs("a", "w1")).toEqual([next.tabId]);
  });

  it("lets a caller close only its own tabs, and keeps one tab open when its last goes", async () => {
    const m = await manager.acquire("a", main);
    const w1 = await manager.acquire("a", worker("w1"));
    expect(await manager.closeTab("a", m.tabId, worker("w1"))).toBe(false);
    expect(await manager.closeTab("a", w1.tabId, main)).toBe(false);
    expect(await manager.closeTab("a", w1.tabId, worker("w1"))).toBe(true);
    expect(manager.ownerTabs("a", "w1")).toEqual([]);
    expect((await manager.acquire("a", worker("w1"))).userClosed).toEqual([]);
    // The main session's only tab goes too: a new one takes its place.
    await manager.closeOwner("a", "w1");
    expect(await manager.closeTab("a", m.tabId, main)).toBe(true);
    expect(manager.state("a").tabs).toHaveLength(1);
    expect(manager.state("a").tabs[0]!.id).not.toBe(m.tabId);
  });

  it("forgets what the user closed when the worker is closed", async () => {
    await manager.acquire("a", main);
    const w = await manager.acquire("a", worker("w1"));
    await manager.closeTab("a", w.tabId, "user");
    await manager.closeOwner("a", "w1");
    expect((await manager.acquire("a", worker("w1"))).userClosed).toEqual([]);
  });
});

describe("a crashed browser", () => {
  it("starts again at the next call and lists the caller's lost tabs", async () => {
    await manager.acquire("a", main);
    const w = await manager.acquire("a", worker("w1"));
    conns.get("a")!.tabs().find((t) => t.id === w.tabId)!.title = "The report";
    const events: string[] = [];
    manager.on("stopped", ({ clot }) => events.push(clot));
    conns.get("a")!.crash();
    expect(manager.status("a")).toBe("stopped");
    expect(events).toEqual(["a"]);
    const again = await manager.acquire("a", worker("w1"));
    expect(host.starts.filter((c) => c === "a")).toHaveLength(2);
    expect(again.lost).toEqual([expect.objectContaining({ title: "The report", owner: "w1" })]);
    expect((await manager.acquire("a", worker("w1"))).lost).toEqual([]);
  });

  it("lists the lost tabs when every page closes before the disconnect, as Playwright reports a crash", async () => {
    await manager.acquire("a", main);
    const w = await manager.acquire("a", worker("w1"));
    conns.get("a")!.tabs().find((t) => t.id === w.tabId)!.title = "The report";
    conns.get("a")!.crash(true);
    const again = await manager.acquire("a", worker("w1"));
    expect(again.lost).toEqual([expect.objectContaining({ title: "The report", owner: "w1" })]);
  });

  it("leaves the stored tabs matching the real ones across crashes and restarts", async () => {
    for (let round = 0; round < 3; round++) {
      initialTabs = [`t${round}`];
      await manager.acquire("a", main);
      await manager.acquire("a", worker("w1"));
      conns.get("a")!.crash(true);
      expect(store.tabs("a")).toEqual([]);
      await manager.stop("a");
      await manager.acquire("a", main);
      const live = conns.get("a")!.tabs().map((t) => t.id).sort();
      expect(store.tabs("a").map((t) => t.tabId).sort()).toEqual(live);
      expect(store.tabs("a").filter((t) => t.owner === "main")).toHaveLength(1);
      await manager.stop("a");
    }
  });

  it("does not count a tab the manager closed itself", async () => {
    await manager.acquire("a", main);
    await manager.acquire("a", worker("w1"));
    await manager.closeOwner("a", "w1");
    conns.get("a")!.crash(true);
    const again = await manager.acquire("a", main);
    expect(again.lost.map((l) => l.owner)).toEqual(["main"]);
    expect((await manager.acquire("a", worker("w1"))).lost).toEqual([]);
  });
});

describe("a launcher failure", () => {
  it("returns the launcher's message, backs off briefly, then tries again", async () => {
    host.fail = "the browser did not start within 30 seconds\n--- chromium.log\nboom";
    await expect(manager.acquire("a", main)).rejects.toThrow(/did not start within 30 seconds[\s\S]*boom/);
    expect(manager.status("a")).toBe("stopped");
    expect(manager.running("a")).toBe(0);
    await expect(manager.acquire("a", main)).rejects.toThrow(/trying again in/);
    expect(host.starts).toHaveLength(1);
    host.fail = undefined;
    await clock.advance(5_001);
    await manager.acquire("a", main);
    expect(manager.status("a")).toBe("running");
  });
});

describe("a daemon restart", () => {
  it("keeps stored tabs that still exist with their owners, drops the missing ones and closes unknown pages", async () => {
    store.putTab({ clot: "a", tabId: "t1", owner: "w1", ownerLabel: "Worker w1", openedAt: 1, lastActionAt: 5 });
    store.putTab({ clot: "a", tabId: "gone", owner: "w2", ownerLabel: "Worker w2", openedAt: 2, lastActionAt: 6 });
    store.putTab({ clot: "a", tabId: "t0", owner: "main", ownerLabel: "Main", openedAt: 0, lastActionAt: 1 });
    initialTabs = ["t0", "t1", "stranger"];
    host.running.add("a");
    await manager.adopt(["a"]);
    expect(manager.running("a")).toBe(1);
    await manager.start("a");
    expect(manager.state("a").tabs.map((t) => [t.id, t.owner])).toEqual([
      ["t0", "main"],
      ["t1", "w1"],
    ]);
    expect(conns.get("a")!.closed).toEqual(["stranger"]);
    expect(store.hasTab("a", "gone")).toBe(false);
    expect(manager.shownTab("a")).toBe("t1");
  });

  it("keeps one page as the main session's when none is known", async () => {
    initialTabs = ["x", "y"];
    host.running.add("a");
    await manager.adopt(["a"]);
    await manager.start("a");
    expect(manager.state("a").tabs).toEqual([expect.objectContaining({ id: "x", owner: "main" })]);
    expect(conns.get("a")!.closed).toEqual(["y"]);
  });

  it("clears the stored tabs of a browser that is no longer running", async () => {
    store.putTab({ clot: "a", tabId: "t0", owner: "main", ownerLabel: "Main", openedAt: 0, lastActionAt: 1 });
    await manager.adopt(["a"]);
    expect(store.tabs("a")).toEqual([]);
    expect(store.running("a")).toBe(false);
  });
});

describe("state events", () => {
  it("are coalesced over 100 ms", async () => {
    const states: number[] = [];
    manager.on("state", (s) => states.push(s.tabs.length));
    await manager.acquire("a", main);
    await manager.acquire("a", worker("w1"));
    await clock.advance(99);
    expect(states).toEqual([]);
    await clock.advance(2);
    expect(states).toEqual([2]);
  });
});
