import { beforeEach, describe, expect, it } from "vitest";
import type { ClotEvent } from "../src/events/types.js";
import { handOver, reportHandoff, type HandOverPort, type HandOverRequest } from "../src/hand-over.js";
import type { Handoff } from "../src/pipeline.js";
import { Store } from "../src/store.js";

class Port implements HandOverPort {
  queued: { id: string; notice: string; handoff?: Handoff }[] = [];
  tasks: { id: string; from: string; text: string; byRequest: boolean; outsider: boolean }[] = [];
  replies: { from: string; text: string; parent: string | null; outsider: boolean }[] = [];
  isBusy() {
    return false;
  }
  async queueEvent(event: ClotEvent, notice: string, _kick?: boolean, handoff?: Handoff) {
    this.queued.push({ id: event.id, notice, handoff });
  }
  async queueTask(task: { id: string; from: string; text: string; byRequest: boolean; outsider: boolean }) {
    this.tasks.push({ id: task.id, from: task.from, text: task.text, byRequest: task.byRequest, outsider: task.outsider });
  }
  async queueReply(reply: { id: string; from: string; text: string; parent: string | null; outsider: boolean }) {
    this.replies.push({ from: reply.from, text: reply.text, parent: reply.parent, outsider: reply.outsider });
  }
}

let store: Store;
let shop: Port;
let noted: { clot: string; text: string; data: Record<string, unknown> }[];
const deps = () => ({ store, clots: new Map<string, HandOverPort>([["graphite", new Port()], ["shop", shop]]), note: async (clot: string, text: string, data: Record<string, unknown>) => void noted.push({ clot, text, data }) });
const request = (more: Partial<HandOverRequest> = {}): HandOverRequest => ({ from: "graphite", to: "shop", task: "Look into the refund.", byRequest: true, outsider: false, ...more });

beforeEach(() => {
  store = new Store(":memory:");
  shop = new Port();
  noted = [];
  store.insertEvent({ id: "e-1", source: "email", account: "gmail", kind: "email", place: "me@gmail.com", actor: "jane@x.com", title: "Refund for order 7", body: "", url: "", ref: "<1@x>", subject: "thread:<1@x>", automated: false, outsider: false, receivedAt: 0 });
  store.setEventClot("e-1", "graphite");
  store.recordTriage("e-1", "Jane asks for a refund. Looking into it.", false, true);
});

describe("handOver", () => {
  it("hands a task to another Clot, with a note in the giver's chat that shows what was sent", async () => {
    expect(await handOver(deps(), request({ outsider: true }))).toContain("Handed to shop");
    expect(shop.tasks).toEqual([{ id: expect.any(String), from: "graphite", text: "Look into the refund.", byRequest: true, outsider: true }]);
    expect(store.getHandoff(shop.tasks[0]!.id)).toEqual({ id: shop.tasks[0]!.id, giver: "graphite", receiver: "shop", byRequest: true, parent: null });
    expect(noted).toEqual([{ clot: "graphite", text: "Look into the refund.", data: { handoff: { from: "graphite", to: "shop", side: "to", kind: "task" } } }]);
  });

  it("moves an event with the task: the event is the other Clot's, which is told who gave it", async () => {
    expect(await handOver(deps(), request({ event: "e-1", byRequest: false }))).toContain("Handed to shop");
    expect(store.getEvent("e-1")!.clot).toBe("shop");
    expect(shop.queued).toEqual([{ id: "e-1", notice: "Look into the refund.", handoff: { id: expect.any(String), from: "graphite", byRequest: false } }]);
    expect(store.getHandoff(shop.queued[0]!.handoff!.id)).toMatchObject({ giver: "graphite", receiver: "shop" });
    expect(shop.tasks).toEqual([]);
    expect(noted.map((n) => n.clot)).toEqual(["graphite"]);
    // Outside a turn the user's message started, it is marked as handed over once.
    expect(store.getState("handed-over:e-1")).toBe("graphite");
  });

  it("does not mark an event the user asked to move", async () => {
    await handOver(deps(), request({ event: "e-1" }));
    expect(store.getState("handed-over:e-1")).toBeUndefined();
  });

  it("takes the event out of the first Clot's queue when it has not started there, and leaves one that has", async () => {
    store.enqueue({ id: "event:graphite:e-1", clot: "graphite", text: "e-1", receivedAt: 0, kind: "event", eventId: "e-1" });
    await handOver(deps(), request({ event: "e-1" }));
    expect(store.nextPending("graphite")).toBeUndefined();

    store.insertEvent({ ...store.getEvent("e-1")!, id: "e-2" });
    store.setEventClot("e-2", "graphite");
    store.enqueue({ id: "event:graphite:e-2", clot: "graphite", text: "e-2", receivedAt: 0, kind: "event", eventId: "e-2" });
    store.setInboxStatus("event:graphite:e-2", "running");
    await handOver(deps(), request({ event: "e-2" }));
    // A running entry is the turn's own: it is finished or picked up again as usual.
    expect(store.requeueRunning("graphite")).toBe(1);
  });

  it("refuses an unknown event, one that is not this Clot's, a Clot that does not exist, the same Clot and an empty task", async () => {
    expect(await handOver(deps(), request({ event: "nope" }))).toContain("no event");
    expect(await handOver(deps(), request({ from: "shop", to: "graphite", event: "e-1" }))).toContain("not routed to you");
    expect(await handOver(deps(), request({ to: "nobody" }))).toContain("no Clot named nobody");
    expect(await handOver(deps(), request({ to: "graphite" }))).toContain("Name another Clot");
    expect(await handOver(deps(), request({ task: "  " }))).toContain("what the other Clot is to do");
    expect(shop.queued).toEqual([]);
    expect(shop.tasks).toEqual([]);
    expect(noted).toEqual([]);
  });
});

describe("reportHandoff", () => {
  let graphite: Port;
  beforeEach(() => {
    graphite = new Port();
  });
  const reportDeps = () => ({ store, clots: new Map<string, HandOverPort>([["graphite", graphite], ["shop", shop]]), note: async (clot: string, text: string, data: Record<string, unknown>) => void noted.push({ clot, text, data }) });

  it("sends what the receiver wrote back to the giver, with a note in each chat, as often as it is called", async () => {
    await handOver(reportDeps(), request());
    const id = shop.tasks[0]!.id;
    noted.length = 0;
    await reportHandoff(reportDeps(), id, "A worker is on it.", false);
    await reportHandoff(reportDeps(), id, "Done: pull request #3.", true);
    expect(noted).toEqual([
      { clot: "shop", text: "A worker is on it.", data: { handoff: { from: "shop", to: "graphite", side: "to", kind: "report" } } },
      { clot: "shop", text: "Done: pull request #3.", data: { handoff: { from: "shop", to: "graphite", side: "to", kind: "report" } } },
    ]);
    expect(graphite.replies).toEqual([
      { from: "shop", text: "A worker is on it.", parent: null, outsider: false },
      { from: "shop", text: "Done: pull request #3.", parent: null, outsider: true },
    ]);
  });

  it("goes on to the Clot that handed the giver its own work, through the parent", async () => {
    store.createHandoff({ id: "h-0", giver: "shop", receiver: "graphite", byRequest: true, parent: null });
    await handOver(reportDeps(), request({ parent: "h-0" }));
    await reportHandoff(reportDeps(), shop.tasks[0]!.id, "Done.", false);
    expect(graphite.replies[0]).toMatchObject({ parent: "h-0" });
  });

  it("does nothing for a hand-over it does not know, or whose giver is gone", async () => {
    await reportHandoff(reportDeps(), "nope", "Done.", false);
    store.createHandoff({ id: "h-gone", giver: "deleted", receiver: "shop", byRequest: false, parent: null });
    await reportHandoff(reportDeps(), "h-gone", "Done.", false);
    expect(noted).toEqual([]);
    expect(graphite.replies).toEqual([]);
  });
});
