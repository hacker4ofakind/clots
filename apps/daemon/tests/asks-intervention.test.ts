import { beforeEach, describe, expect, it } from "vitest";
import { Asks, type AskRow } from "../src/asks.js";
import { INTERVENTION_ALREADY, askIntervention, interventionKind, type InterventionPayload } from "../src/asks/intervention.js";
import { BrowserControl } from "../src/browser/control.js";
import type { Clock } from "../src/browser/manager.js";
import { ASKED_NOTE, GIVE_BACK_NOTE, USER_HAS_CONTROL } from "../src/browser/tools.js";
import { Store } from "../src/store.js";
import { FakeConversation } from "./helpers/conversation.js";

const clock: Clock = { now: () => 0, setTimeout: () => 0, clearTimeout: () => undefined };
const w1 = { kind: "worker", id: "w1-0000", title: "One" } as const;
const w2 = { kind: "worker", id: "w2-0000", title: "Two" } as const;
const main = { kind: "main" } as const;

let store: Store;
let conv: FakeConversation;
let asks: Asks;
let now = 1_000_000;
let control: BrowserControl;
let kind: ReturnType<typeof interventionKind>;
let resumed: { worker: string; text: string }[];
let released: string[];
let waiting: Set<string>;
let tab: { present: boolean; running: boolean | undefined };
let giveBackResumed: { caller: string; text: string }[];
let kicked: string[];

const open = (caller: typeof w1 | typeof w2 | typeof main = w1, instruction = "Tick the box and solve the captcha") =>
  askIntervention(
    { asks, kind, control, workers: { wait: (id) => void waiting.add(id), stopWaiting: (id) => void waiting.delete(id) }, hold: () => undefined, release: (_c, key) => void released.push(key) },
    { clot: "graphite", caller, instruction, tabId: "tab1", url: "https://accounts.example.com/login" },
  );
const rowsOf = () => store.openAsks().filter((r) => r.kind === "intervention") as AskRow<InterventionPayload>[];

beforeEach(() => {
  store = new Store(":memory:");
  conv = new FakeConversation();
  resumed = [];
  released = [];
  waiting = new Set();
  giveBackResumed = [];
  kicked = [];
  tab = { present: true, running: true };
  for (const name of ["graphite", "home"]) {
    store.upsertClot(name);
    store.createSession({ id: `s-${name}`, clot: name, seed: null });
  }
  control = new BrowserControl({
    clock,
    manager: { hold: () => undefined, release: () => undefined, notify: () => undefined, show: async () => true, touch: () => undefined },
    store: store.browser,
    resume: (_c, caller, text) => void giveBackResumed.push({ caller: caller.kind === "main" ? "main" : caller.id, text }),
    log: () => undefined,
  });
  kind = interventionKind({
    store: { hasTab: () => tab.present, running: () => tab.running },
    control,
    resume: (_clot, worker, text) => void resumed.push({ worker, text }),
    release: (_c, key) => void released.push(`kind:${key}`),
  });
  asks = new Asks({ store, conv, now: () => now, kick: (clot) => void kicked.push(clot), after: () => () => undefined, emit: () => undefined, timeoutMs: () => 10 * 60_000, kinds: [kind] });
});

describe("the intervention ask", () => {
  it("opens with the instruction and Open browser, tells the caller to end its turn, and gives no control yet", async () => {
    expect(await open()).toBe(ASKED_NOTE);
    const [row] = rowsOf();
    expect(row.payload).toMatchObject({ clot: "graphite", tabId: "tab1", instruction: "Tick the box and solve the captcha", caller: "w1-0000" });
    const view = asks.snapshot(row)!.view;
    expect(view).toMatchObject({ heading: "graphite needs you in the browser", body: "Tick the box and solve the captcha", bodyProse: true, openBrowser: true, rows: [{ label: "Site", value: "accounts.example.com" }] });
    expect(waiting.has("w1-0000")).toBe(true);
    expect(control.view("graphite")).toEqual({ mode: "clot" });
  });

  it("is one at a time: a second call is told one is open, and Take over is disabled", async () => {
    await open();
    expect(await open(w2)).toBe(INTERVENTION_ALREADY);
    expect(rowsOf()).toHaveLength(1);
    expect(control.takeover("graphite")).toMatchObject({ ok: false });
  });

  it("after Open browser, refuses the other workers; Done answers, resumes the caller once and the other worker too", async () => {
    await open();
    const [row] = rowsOf();
    await control.openBrowser("graphite", row.id);
    expect(control.refuse("graphite", w2)).toBe(USER_HAS_CONTROL);
    const r = await asks.answer(row.id, { action: "allow" });
    expect(r.status).toBe("answered");
    expect(rowsOf()).toHaveLength(0);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ worker: "w1-0000" });
    expect(resumed[0]!.text).toMatch(/done in the browser/i);
    expect(giveBackResumed).toEqual([{ caller: "w2-0000", text: GIVE_BACK_NOTE }]);
    expect(control.view("graphite")).toEqual({ mode: "clot" });
    expect(released).toContain("kind:intervention");
  });

  it("hands a main-session caller its outcome through its inbox, not the worker path", async () => {
    await open(main);
    const [row] = rowsOf();
    await control.openBrowser("graphite", row.id);
    await asks.answer(row.id, { action: "allow" });
    expect(resumed).toEqual([]);
    expect(kicked).toContain("graphite");
  });

  it("a deadline before Open browser blocks it and tells the caller the user was not available", async () => {
    await open();
    const [row] = rowsOf();
    now += 11 * 60_000;
    await kind.onDeadline(row, ioFor(row));
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.text).toMatch(/not available/);
    expect(rowsOf()).toHaveLength(0);
    expect(control.intervention("graphite")).toBeUndefined();
  });

  it("after Open browser the deadline no longer applies", async () => {
    await open();
    const [row] = rowsOf();
    await control.openBrowser("graphite", row.id);
    now += 60 * 60_000;
    await kind.onDeadline(row, ioFor(row));
    expect(rowsOf()).toHaveLength(1);
    expect(resumed).toEqual([]);
  });

  it("is withdrawn when the caller's tab is gone, and the caller is told", async () => {
    await open();
    tab.present = false;
    await asks.sweep(false);
    expect(rowsOf()).toHaveLength(0);
    expect(resumed).toHaveLength(1);
    expect(control.intervention("graphite")).toBeUndefined();
  });
});

/** The close the deadline path uses, as `Asks` builds it. */
function ioFor(row: AskRow<InterventionPayload>) {
  return (asks as unknown as { io(ask: AskRow<InterventionPayload>): Parameters<typeof kind.onDeadline>[1] }).io(row);
}
