import { beforeEach, describe, expect, it, vi } from "vitest";
import { Asks, type AskKind } from "../src/asks.js";
import { promptIdOf, RewindRefusedError } from "../src/agent/rewind.js";
import type { AgentRunner, RewindResult, TurnHandle, TurnRequest, TurnResult } from "../src/agent/runner.js";
import { Clot, RewindError, type UserMessage } from "../src/clot.js";
import { ConversationService } from "../src/conversation/conversation.js";
import type { Router } from "../src/router.js";
import { Store } from "../src/store.js";
import { EventBus } from "../src/ui-api/events.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

interface Step {
  /** The turn waits here until it is stopped or released. */
  hold?: boolean;
  say?: string[];
  /** Something the turn does while it runs. */
  act?: () => Promise<void> | void;
}

class RewindRunner implements AgentRunner {
  calls: TurnRequest[] = [];
  pushes: { text: string; promptId?: string }[] = [];
  stops = 0;
  script: Step[] = [];
  release?: () => void;
  rewinds: { sessionId: string; promptId: string }[] = [];
  rewindResult: RewindResult | Error = { sessionId: "", cut: true };

  startTurn(req: TurnRequest): TurnHandle {
    this.calls.push(req);
    const step = this.script.shift() ?? {};
    let end!: (ok: boolean) => void;
    const ended = new Promise<boolean>((resolve) => (end = resolve));
    const done = (async (): Promise<TurnResult> => {
      for (const line of step.say ?? ["ok"]) req.onText(line);
      await step.act?.();
      let ok = true;
      if (step.hold) {
        this.release = () => end(true);
        ok = await ended;
      }
      return { sessionId: req.resume ?? req.newSessionId ?? "", contextPercent: 10, ok, responded: true };
    })();
    return {
      push: (text, _effort, _images, promptId) => {
        this.pushes.push({ text, promptId });
        return true;
      },
      stop: () => {
        this.stops += 1;
        end(false);
      },
      done,
    };
  }

  async rewindSession(sessionId: string, promptId: string): Promise<RewindResult> {
    this.rewinds.push({ sessionId, promptId });
    if (this.rewindResult instanceof Error) throw this.rewindResult;
    return { ...this.rewindResult, sessionId };
  }
}

const kind: AskKind<{ what: string }> = {
  kind: "rule",
  answers: ["allow", "edit", "block"],
  view: (clot, p) => ({ heading: `Allow ${clot} about ${p.what}?`, shortHeading: p.what, rows: [] }),
  texts: { filed: "FILED", already: "ALREADY", full: () => "FULL", notAsked: () => "NO" },
  async onAnswer(_ask, answer, io) {
    if (answer.action === "block") return void (await io.close("declined", null, "Declined."));
    if (answer.action === "edit") return void io.setBusy();
    await io.close("approved", null, "Done: it was carried out.");
  },
  async onDeadline(_ask, io) {
    await io.close("timed_out", null, "Blocked.");
  },
};

const router: Router = { decide: async () => ({ effort: "medium" }) } as unknown as Router;

let store: Store;
let conv: ConversationService;
let bus: EventBus;
let events: { type: string; data: any }[];
let runner: RewindRunner;
let clot: Clot;
let asks: Asks;
let stoppedWorkers: string[];
let clock: number;
let ids: number;

const NAME = "graphite";

function build(): Clot {
  return new Clot({
    name: NAME,
    store,
    conv,
    router,
    runner,
    timeZone: "UTC",
    rolloverPercent: 65,
    now: () => new Date(clock),
    newId: () => `sess-${++ids}`,
    schedule: () => undefined,
    workers: {
      stop: async (_clot, id) => {
        stoppedWorkers.push(id);
        return "";
      },
    },
    asks: { withdraw: (id, reason) => asks.withdraw(id, reason) },
  });
}

/** The way the web route sends a message: stored in the chat, then handed to the Clot. */
async function send(id: string, text: string, images: Buffer[] = []): Promise<void> {
  clock += 10;
  conv.addUser(NAME, { id, text, at: clock, images: images.map((data) => ({ mediaType: "image/png", data })) });
  await clot.onMessage({ id, text, at: new Date(clock), images: images.length } satisfies UserMessage);
}

const chat = () => store.conversation.fromSeq(NAME, 0).map((r) => `${r.kind}:${r.id}`);
const ids_ = () => store.conversation.fromSeq(NAME, 0).map((r) => r.id);

beforeEach(async () => {
  store = new Store(":memory:");
  bus = new EventBus("b");
  events = [];
  bus.subscribe((e) => events.push({ type: e.type, data: e.data }));
  clock = 1_000_000;
  ids = 0;
  let n = 0;
  conv = new ConversationService({ store, bus, now: () => clock, newId: () => `c${(n += 1)}` });
  asks = new Asks({ store, conv, now: () => clock, kick: () => undefined, after: () => () => undefined, kinds: [kind], emit: (type, data) => void bus.emit(type, data), timeoutMs: () => 600_000 });
  runner = new RewindRunner();
  stoppedWorkers = [];
  clot = build();
  await clot.init();
});

describe("Clot.rewind", () => {
  it("refuses an answer that was given to the setup chat, and removes nothing", async () => {
    conv.addUser(NAME, { id: "s1", text: "That's right", at: clock, data: { setup: true } });
    await expect(clot.rewind("s1")).rejects.toThrow("An answer given during setup can't be rewound.");
    await expect(clot.rewindPlan("s1")).rejects.toThrow(RewindError);
    expect(store.conversation.get("s1")).toBeDefined();
  });

  it("removes the message and everything after it, keeps what came before, and answers with the text and pictures", async () => {
    runner.script = [{ say: ["first reply"] }, { say: ["second reply"] }, { say: ["third reply"] }];
    await send("m1", "one");
    await send("m2", "two", [PNG]);
    await send("m3", "three");
    expect(ids_()).toContain("m3");
    const before = store.conversation.fromSeq(NAME, 0);
    const second = before.find((r) => r.id === "m2")!;

    const answer = await clot.rewind("m2");

    expect(answer).toEqual({ text: "two", images: [`data:image/png;base64,${PNG.toString("base64")}`] });
    const left = store.conversation.fromSeq(NAME, 0);
    expect(left.every((r) => r.seq < second.seq)).toBe(true);
    expect(left.map((r) => r.id)).toContain("m1");
    expect(left.map((r) => r.id)).not.toContain("m2");
    expect(left.map((r) => r.id)).not.toContain("m3");
    expect(store.conversation.imagesOf("m2")).toEqual([]);
    const removed = events.filter((e) => e.type === "message.removed");
    expect(removed).toHaveLength(1);
    expect(removed[0]!.data).toEqual({ clot: NAME, from: "m2" });
    // The session was cut before that message's prompt.
    expect(runner.rewinds).toEqual([{ sessionId: "sess-1", promptId: promptIdOf("m2") }]);
  });

  it("returns empty text and the pictures for a message that was only pictures", async () => {
    runner.script = [{}];
    await send("m1", "", [PNG]);
    expect(await clot.rewind("m1")).toEqual({ text: "", images: [`data:image/png;base64,${PNG.toString("base64")}`] });
  });

  it("stops the workers of the removed turns that are running, and only those", async () => {
    runner.script = [{ say: ["a"] }, { say: ["b"] }];
    const base = { clot: NAME, brief: "do", model: "sonnet" as const, effort: "high" as const, branch: null, base: null, worktree: "/w", urgent: false };
    await send("m1", "start A");
    store.createWorker({ ...base, id: "wA", title: "A", turnId: "tA" });
    store.setWorker("wA", { status: "running" });
    await conv.postWorkers(NAME, "tA");
    await send("m2", "start B");
    store.createWorker({ ...base, id: "wB", title: "B", turnId: "tB" });
    store.setWorker("wB", { status: "running" });
    store.createWorker({ ...base, id: "wB2", title: "B2", turnId: "tB" });
    store.setWorker("wB2", { status: "closed" });
    store.createWorker({ ...base, id: "wC", title: "C", turnId: null });
    store.setWorker("wC", { status: "running" });
    await conv.postWorkers(NAME, "tB");
    // B's report is waiting; A's is too.
    store.enqueue({ id: "rep-B", clot: NAME, text: "B done", receivedAt: clock, kind: "worker", workerId: "wB" });
    store.enqueue({ id: "rep-A", clot: NAME, text: "A done", receivedAt: clock, kind: "worker", workerId: "wA" });
    store.setInboxStatus("rep-B", "pending");

    await clot.rewind("m2");

    expect(stoppedWorkers).toEqual(["wB"]);
    expect(ids_()).toContain("workers:tA");
    expect(ids_()).not.toContain("workers:tB");
    // The one report that stays runs once the rewind is over; the stopped worker's never does.
    expect(store.inboxStatus("rep-B")).toBeUndefined();
    expect(store.inboxStatus("rep-A")).toBeDefined();
  });

  it("withdraws the open asks of the removed turns without telling the Clot, and does not withdraw one being carried out", async () => {
    runner.script = [{}, {}];
    await send("m1", "one");
    const earlier = await asks.open(kind, NAME, { what: "before" }, { summary: "Before", dedupe: "before", max: 5 });
    await send("m2", "two");
    const open = await asks.open(kind, NAME, { what: "open" }, { summary: "Open one", dedupe: "open", max: 5 });
    const busy = await asks.open(kind, NAME, { what: "busy" }, { summary: "Busy one", dedupe: "busy", max: 5 });
    await asks.answer(Number((busy as { id?: number }).id ?? store.openAsks(NAME).find((a) => a.summary === "Busy one")!.id), { action: "edit" } as never);
    expect(earlier).toBeDefined();
    expect(open).toBeDefined();
    const notesBefore = store.notes(NAME).length;

    const plan = await clot.rewindPlan("m2");
    expect(plan.irreversible).toEqual([{ kind: "ask", text: "Busy one (being carried out now)" }]);
    await clot.rewind("m2");

    const left = store.openAsks(NAME).map((a) => [a.summary, a.state]);
    expect(left).toContainEqual(["Before", "open"]);
    expect(left).toContainEqual(["Busy one", "busy"]);
    expect(left.map((a) => a[0])).not.toContain("Open one");
    expect(store.notes(NAME)).toHaveLength(notesBefore);
  });

  it("deletes the user's later pending messages, keeps pending events, rebuilds the routing tail and clears the interrupted state and its continuation", async () => {
    runner.script = [{ say: ["r1"] }, { say: ["r2"] }];
    await send("m1", "one");
    await send("m2", "two");
    store.setInterrupted("sess-1", true);
    store.enqueue({ id: "resume-77", clot: NAME, text: "carry on", receivedAt: clock });
    store.enqueue({ id: "m9", clot: NAME, text: "later", receivedAt: clock + 5 });
    conv.addUser(NAME, { id: "m9", text: "later", at: clock + 5 });
    store.insertEvent({ id: "e1", source: "github", kind: "issue_opened", account: "a", place: "o/r", actor: "x", title: "t", body: "b", url: "u", ref: "1", subject: "s", automated: false, outsider: false, receivedAt: clock } as never);
    store.enqueue({ id: "event:graphite:e1", clot: NAME, text: "an event", receivedAt: clock, kind: "event", eventId: "e1" });

    await clot.rewind("m2");

    expect(store.inboxStatus("m9")).toBeUndefined();
    expect(store.inboxStatus("resume-77")).toBeUndefined();
    expect(store.inboxStatus("m2")).toBeUndefined();
    expect(store.inboxStatus("event:graphite:e1")).toBeDefined();
    // (The pending event then runs, and adds to the tail after these.)
    expect(store.tail(NAME, 10).slice(0, 2)).toEqual([
      { role: "user", text: "one" },
      { role: "clot", text: "r1" },
    ]);
    expect(store.activeSession(NAME)).toMatchObject({ interrupted: false });
  });

  it("while a turn runs: stops it, starts nothing meanwhile, leaves no Stopped. note, and lets the drain go on afterwards", async () => {
    runner.script = [{ hold: true, say: ["working"] }, { say: ["after"] }];
    const first = send("m1", "write an essay");
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    // A later message is waiting behind the turn.
    await send("m2", "and then this");

    const answer = clot.rewind("m1");
    await expect(answer).resolves.toMatchObject({ text: "write an essay" });
    await first;

    expect(runner.stops).toBe(1);
    expect(store.conversation.fromSeq(NAME, 0)).toEqual([]);
    expect(store.pendingRows(NAME)).toEqual([]);
    expect(runner.calls).toHaveLength(1);
    expect(clot.isBusy()).toBe(false);

    await send("m3", "fresh start");
    expect(runner.calls).toHaveLength(2);
    expect(chat().some((c) => c.includes("Stopped."))).toBe(false);
    expect(store.conversation.fromSeq(NAME, 0).map((r) => r.text)).not.toContain("Stopped.");
  });

  it("keeps an interrupted flag when the stopped turn began before the message (a message pushed into it)", async () => {
    runner.script = [{ hold: true }];
    const first = send("m1", "long task");
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    await send("m2", "also this");
    expect(runner.pushes).toHaveLength(1);
    expect(runner.pushes[0]!.promptId).toBe(promptIdOf("m2"));

    await clot.rewind("m2");
    await first;

    expect(ids_()).toContain("m1");
    expect(ids_()).not.toContain("m2");
    expect(store.activeSession(NAME)).toMatchObject({ interrupted: true });
  });

  it("removes nothing, and answers with the error, when the session cannot be cut", async () => {
    runner.script = [{}, {}];
    await send("m1", "one");
    await send("m2", "two");
    runner.rewindResult = new RewindRefusedError("not the daemon's");
    const rows = chat();

    await expect(clot.rewind("m2")).rejects.toBeInstanceOf(RewindRefusedError);

    expect(chat()).toEqual(rows);
    expect(events.filter((e) => e.type === "message.removed")).toEqual([]);
    expect(store.getState(`rewinding:${NAME}`)).toBeUndefined();
    // Not held: the Clot answers the next message.
    runner.script = [{}];
    await send("m3", "three");
    expect(runner.calls).toHaveLength(3);
  });

  it("still deletes the rows and answers when something fails after the session was cut", async () => {
    runner.script = [{}, {}];
    await send("m1", "one");
    await send("m2", "two");
    const spy = vi.spyOn(store, "replaceTail").mockImplementation(() => {
      throw new Error("disk");
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(clot.rewind("m2")).resolves.toMatchObject({ text: "two" });

    expect(ids_()).not.toContain("m2");
    expect(log).toHaveBeenCalled();
    spy.mockRestore();
    log.mockRestore();
  });

  it("starts the session over under its ID when the message opened it", async () => {
    store.createSession({ id: "sess-9", clot: NAME, seed: "RECAP", seedReason: "user" });
    runner.script = [{}];
    await send("m1", "first of the new session");
    expect(store.activeSession(NAME)).toMatchObject({ started: true, seed: null });
    runner.rewindResult = { sessionId: "", cut: true, empty: true };

    await clot.rewind("m1");

    expect(store.activeSession(NAME)).toMatchObject({ id: "sess-9", started: false, seed: "RECAP" });
  });

  it("finishes a rewind that a restart interrupted after the marker was set", async () => {
    runner.script = [{}, {}];
    await send("m1", "one");
    await send("m2", "two");
    store.setState(`rewinding:${NAME}`, "m2");

    const again = build();
    await again.init();

    expect(ids_()).toContain("m1");
    expect(ids_()).not.toContain("m2");
    expect(store.getState(`rewinding:${NAME}`)).toBeUndefined();
    expect(runner.rewinds.at(-1)).toEqual({ sessionId: "sess-1", promptId: promptIdOf("m2") });
  });

  it("refuses an unknown message, another Clot's, one that is not the user's, and one from a closed session", async () => {
    runner.script = [{ say: ["reply"] }];
    await send("m1", "one");
    const reply = store.conversation.latest(NAME, "clot")!;
    store.upsertClot("other");
    store.createSession({ id: "o1", clot: "other", seed: null });
    conv.addUser("other", { id: "x1", text: "theirs", at: clock });

    await expect(clot.rewind("nope")).rejects.toMatchObject({ status: 404 });
    await expect(clot.rewind("x1")).rejects.toMatchObject({ status: 404 });
    await expect(clot.rewind(reply.id)).rejects.toMatchObject({ status: 404 });
    store.createSession({ id: "sess-2", clot: NAME, seed: null });
    const closed = clot.rewind("m1");
    await expect(closed).rejects.toBeInstanceOf(RewindError);
    await expect(closed).rejects.toMatchObject({ status: 409 });
    await expect(clot.rewindPlan("m1")).rejects.toMatchObject({ status: 409 });
  });

  it("answers a second concurrent rewind of the same message with 404", async () => {
    runner.script = [{}, {}];
    await send("m1", "one");
    await send("m2", "two");
    const results = await Promise.allSettled([clot.rewind("m2"), clot.rewind("m2")]);
    expect(results[0]!.status).toBe("fulfilled");
    expect(results[1]).toMatchObject({ status: "rejected", reason: { status: 404 } });
  });
});

describe("Clot.rewindPlan", () => {
  it("lists asks that were carried out after the message and the pull requests of the workers its turns started, and nothing else", async () => {
    runner.script = [{}, {}];
    await send("m1", "one");
    await send("m2", "two");
    const done = await asks.open(kind, NAME, { what: "sent" }, { summary: "Email to Ann", dedupe: "sent", max: 5 });
    const declined = await asks.open(kind, NAME, { what: "no" }, { summary: "Declined one", dedupe: "no", max: 5 });
    const withdrawn = await asks.open(kind, NAME, { what: "w" }, { summary: "Withdrawn one", dedupe: "w", max: 5 });
    const idOf = (summary: string) => store.openAsks(NAME).find((a) => a.summary === summary)!.id;
    expect(done && declined && withdrawn).toBeTruthy();
    await asks.answer(idOf("Email to Ann"), { action: "allow" } as never);
    await asks.answer(idOf("Declined one"), { action: "block" } as never);
    await asks.withdraw(idOf("Withdrawn one"), "changed");
    const base = { clot: NAME, brief: "do", model: "sonnet" as const, effort: "high" as const, branch: "b", base: "main", worktree: "/w", urgent: false };
    store.createWorker({ ...base, id: "wP", title: "Fix footer", turnId: "tP" });
    store.setWorker("wP", { status: "closed", prUrl: "https://github.com/o/r/pull/5", prNumber: 5 });
    store.createWorker({ ...base, id: "wN", title: "No PR", turnId: "tP" });
    await conv.postWorkers(NAME, "tP");

    const plan = await clot.rewindPlan("m2");

    expect(plan.irreversible.map((i) => i.kind)).toEqual(["ask", "pull-request"]);
    expect(plan.irreversible[0]!.text).toContain("Email to Ann");
    expect(plan.irreversible[1]!.text).toContain("https://github.com/o/r/pull/5");
    // From the earlier message, the same things are still after it.
    expect((await clot.rewindPlan("m1")).irreversible).toHaveLength(2);
  });

  it("is empty for a plain exchange", async () => {
    runner.script = [{ say: ["hi"] }];
    await send("m1", "hello");
    expect(await clot.rewindPlan("m1")).toEqual({ irreversible: [] });
  });
});
