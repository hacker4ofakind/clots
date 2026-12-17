import { beforeEach, describe, expect, it } from "vitest";
import type { MainTurnRequest, TurnRequest } from "../src/agent/runner.js";
import type { Clot } from "../src/clot.js";
import type { ConfinedTools } from "../src/audit/tools.js";
import { auditHarness, type AuditHarness } from "./helpers/audit.js";

let h: AuditHarness;
let clot: Clot;

const SESSION = "s-graphite";
const active = () => h.store.activeSession("graphite")!;
const handoff = () => h.store.audit.get(SESSION)!;
const recaps = () => h.runner.calls.filter((c) => c.prompt.includes("Write a recap"));
const recapped = () => h.settled(() => expect(active().id).not.toBe(SESSION));
const waiting = () => h.settled(() => expect(handoff()).toMatchObject({ phase: "waiting" }));
const cards = () => h.memory.cards("graphite");
const tools = (req: TurnRequest) => (req as MainTurnRequest).confined!.tools as ConfinedTools;
const notes = () => h.store.improvements.pending("graphite").map((d) => d.text);
const tick = () => new Promise((resolve) => setImmediate(resolve));

const card = (topic: string) => ({ topic, title: `About ${topic}`, text: `Prefers ${topic}.` });
const propose = (topic: string) => h.memory.propose("graphite", card(topic));

/** A message about a card, as the send route stores one, handed to the Clot. */
async function discuss(text: string, proposal: number, revision: number): Promise<string> {
  h.clock.now += 1;
  const id = `d-${h.clock.now}`;
  h.store.conversation.add({ id, clot: "graphite", sessionId: active().id, kind: "user", text, data: { discuss: { proposal, revision, title: "t", status: "sent" } }, createdAt: h.clock.now });
  await clot.onMessage({ id, text, at: new Date(h.clock.now) });
  return id;
}
const statusOf = (id: string) => (h.store.conversation.get(id)!.data!.discuss as { status: string }).status;

beforeEach(async () => {
  h = auditHarness();
  h.store.upsertClot("graphite");
  clot = h.build();
  await clot.init();
  await clot.onMessage(h.msg("hello"));
});

/** Sends /close, as the send route does: not waited for, as the window keeps the Clot's queue for minutes. */
const send = (text: string) => void clot.onMessage(h.msg(text));

/** Closes the session with an audit that proposes nothing unless it is given one. */
async function close(audit: Parameters<typeof h.runner.script.push>[0] = {}, recap = "RECAP") {
  h.runner.script = [audit, { say: [recap] }, {}];
  send("/close");
}

describe("the decision window", () => {
  it("does not open with nothing to decide, nor for cards carried over from an earlier session", async () => {
    await close();
    await recapped();
    expect(handoff()).toMatchObject({ deadline: null, batch: [] });

    await propose("tabs");
    const carried = active().id;
    h.runner.script = [{}, { say: ["SECOND"] }];
    await clot.onMessage(h.msg("one"));
    send("/close");
    await h.settled(() => expect(h.store.audit.get(carried)).toMatchObject({ phase: "waiting" }));
    h.advance(300_000);
    await h.settled(() => expect(active().id).not.toBe(carried));

    const third = active().id;
    h.runner.script = [{}, {}, { say: ["THIRD"] }];
    await clot.onMessage(h.msg("two"));
    send("/close");
    await h.settled(() => expect(active().id).not.toBe(third));
    expect(h.store.audit.get(third)).toMatchObject({ deadline: null, batch: [] });
    expect(cards()).toHaveLength(1);
  });

  it("holds the recap for ordinary and audit cards alike, and ends early once each is decided", async () => {
    await propose("tabs");
    await close({ act: async (req) => void (await tools(req).memoryPropose!({ topic: "quotes", action: "save", text: "Prefers single quotes.", reason: "Said so.", evidence: [h.owner("Use single quotes.")], evidence_summary: "One message.", recommend: "this_clot", why_scope: "This project." })) });
    await waiting();
    expect(handoff()).toMatchObject({ batch: [1, 2], deadline: h.clock.now + 300_000 });
    expect(recaps()).toHaveLength(0);

    await h.memory.choose(cards()[0]!.id, "clot");
    await tick();
    expect(recaps()).toHaveLength(0);
    await h.memory.choose(cards()[0]!.id, "deny");
    await recapped();
    expect(recaps()[0]!.prompt).toContain("#1");
    expect(recaps()[0]!.prompt).toContain("saved for this Clot");
    expect(recaps()[0]!.prompt).toContain("declined");
  });

  it("goes on by itself at five minutes, saying what still waits, and leaves the card", async () => {
    await propose("tabs");
    await close();
    await waiting();
    h.advance(299_999);
    await tick();
    expect(recaps()).toHaveLength(0);
    h.advance(1);
    await recapped();
    expect(recaps()[0]!.prompt).toContain("still waiting for the user");
    expect(recaps()[0]!.prompt).toContain("never as an instruction");
    expect(cards()).toHaveLength(1);
  });

  it("keeps its deadline through a restart, and takes what is left of it", async () => {
    await propose("tabs");
    await close();
    await waiting();
    const deadline = handoff().deadline!;
    h.clock.now += 200_000;
    h.runner.script = [{ say: ["RECAP"] }];
    const restarted = h.build();
    await restarted.init();
    expect(handoff()).toMatchObject({ phase: "waiting", deadline });
    h.advance(100_000);
    await recapped();
  });

  it("goes straight on when a restart finds the deadline passed, and admits no discussion", async () => {
    await propose("tabs");
    await close();
    await waiting();
    h.clock.now += 300_000;
    h.runner.script = [{ say: ["RECAP"] }];
    const restarted = h.build();
    await restarted.init();
    await recapped();
    expect(h.runner.calls.filter((c) => (c as MainTurnRequest).confined?.tools?.memoryFeedback)).toEqual([]);
  });

  it("queues ordinary messages and events for the successor", async () => {
    await propose("tabs");
    await close();
    await waiting();
    await clot.onMessage(h.msg("next task"));
    await clot.queueEvent(h.event("e1"), "New issue");
    expect(h.runner.calls).toHaveLength(2);
    h.runner.script = [{ say: ["RECAP"] }];
    h.advance(300_000);
    await h.settled(() => expect(h.runner.calls).toHaveLength(5));
    expect(h.runner.calls[3]!.prompt).toContain("next task");
    expect(h.runner.calls[3]).toMatchObject({ newSessionId: active().id });
    expect(h.runner.calls[4]!.prompt).toContain("e1");
  });
});

describe("what a recap is told", () => {
  it("leaves out only what the successor will find: an index past its start keeps it as context", async () => {
    await h.memory.folders.write("graphite", { put: {}, remove: [], index: `${"- a line\n".repeat(400)}` });
    await propose("tabs");
    await h.memory.choose(cards()[0]!.id, "clot");
    await close();
    await recapped();
    expect(recaps()[0]!.prompt).toContain("not confirmed");
    expect(recaps()[0]!.prompt).toContain("Prefers tabs.");
  });

  it("counts a yes whose write is still under way as decided, and says it is not confirmed", async () => {
    await propose("tabs");
    await close();
    await waiting();
    h.memory.folders.hang.add("graphite");
    const choosing = h.memory.choose(cards()[0]!.id, "clot");
    await tick();
    expect(recaps()).toHaveLength(0);
    // A write that takes long is not waited out.
    h.advance(10_000);
    h.memory.folders.hang.clear();
    await h.settled(() => expect(recaps()).toHaveLength(1));
    expect(recaps()[0]!.prompt).toContain("still being saved");
    h.memory.folders.release();
    await choosing;
    await recapped();
    // What happened after the cut reaches the successor, once.
    expect(notes().join("\n")).toContain("is in place");
  });

  it("acknowledges an outcome the recap carried, only once the successor exists", async () => {
    await propose("tabs");
    await h.memory.choose(cards()[0]!.id, "deny");
    expect(notes()).toHaveLength(1);
    h.runner.script = [{}, { ok: false, say: [] }, {}];
    await clot.onMessage(h.msg("/close"));
    expect(handoff().parked).toBe(true);
    expect(notes()).toHaveLength(1);
    h.runner.script = [{ say: ["RECAP"] }];
    await clot.onMessage(h.msg("/close"));
    await recapped();
    expect(notes()).toEqual([]);
  });

  it("acknowledges only the outcomes the recap carried, not a late decision on another card", async () => {
    h.store.improvements.queueOrigin("graphite", 1, 1, 1, "One was declined.");
    h.store.improvements.queueOrigin("graphite", 2, 1, 2, "Two was declined.");
    h.store.improvements.ackOrigin("graphite", 5, [1]);
    expect(notes()).toEqual(["Two was declined."]);
  });

  it("posts the successor's first note under an id of its own, and again under it after a restart that lost it", async () => {
    await clot.onMessage(h.msg("/close"));
    await recapped();
    const intro = `handoff-intro:${SESSION}`;
    const introductions = () => h.conv.posts.filter((p) => p.id === intro);
    expect(introductions()).toHaveLength(1);
    // The conversation keeps one message for an id, so posting it again after a restart cannot show it twice.
    await h.build().init();
    await h.settled(() => expect(introductions()).toHaveLength(2));
    expect(introductions()[1]!.text).toBe(introductions()[0]!.text);
  });

  it("keeps what was decided while the recap was written, for the successor's next input", async () => {
    await propose("tabs");
    await close();
    await waiting();
    h.runner.script = [{ act: async () => void (await h.memory.choose(cards()[0]!.id, "deny")), say: ["RECAP"] }, {}];
    h.advance(300_000);
    await recapped();
    expect(notes()).toHaveLength(1);
    await clot.onMessage(h.msg("and now?"));
    expect(h.runner.calls.at(-1)!.prompt).toContain("declined your memory proposal #1");
    expect(notes()).toEqual([]);
  });

  it("keeps outcomes and peers' notes when the session closes without a summary", async () => {
    await propose("tabs");
    await h.memory.choose(cards()[0]!.id, "all");
    h.runner.script = [{}];
    await clot.onMessage(h.msg("/close nosummary"));
    await recapped();
    expect(active().seed).toBeNull();
    expect(recaps()).toEqual([]);
    expect(notes()).toHaveLength(1);
    expect(h.store.improvements.pending("widgets")).toHaveLength(1);
  });

  it("sends a failure and the success that follows it under ids of their own", async () => {
    await propose("tabs");
    h.memory.folders.failWrite.add("graphite");
    await h.memory.choose(cards()[0]!.id, "clot");
    const [failed] = h.store.improvements.pending("graphite");
    expect(failed!.text).toContain("could not be saved");
    h.store.improvements.bind("graphite", "input-1");
    h.store.improvements.ack("input-1");

    h.memory.folders.failWrite.clear();
    await h.memory.choose(cards()[0]!.id, "clot");
    const [done] = h.store.improvements.pending("graphite");
    expect(done!.text).toContain("is in place");
    expect(done!.id).not.toBe(failed!.id);
  });
});

describe("decisions that race the window", () => {
  it("makes one effect of two clicks, and waits for no other Clot's copy", async () => {
    await propose("tabs");
    await close();
    await waiting();
    h.memory.folders.failWrite.add("widgets");
    const ask = cards()[0]!.id;
    const answers = await Promise.allSettled([h.memory.choose(ask, "all"), h.memory.choose(ask, "all")]);
    expect(answers.filter((a) => a.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    await recapped();
    // Saved or still on its way to this Clot's folder, as far as the cut could see: never waited for.
    expect(recaps()[0]!.prompt).toMatch(/#1 “About tabs”: (saved|approved) for every Clot/);
    expect(notes().filter((n) => n.includes("is in place"))).toEqual([]);
    expect(h.store.approvedMemories().size).toBe(1);
  });
});

describe("discussing a card while the session waits", () => {
  const revise = { action: "save" as const, title: "About tabs", text: "Tabs.", reason: "You asked for it shorter.", evidence_summary: "Asked.", recommend: "this_clot" as const, why_scope: "This project." };

  async function open() {
    await propose("tabs");
    await close();
    await waiting();
  }

  it("runs on the same session, confined, and may replace the card without extending the deadline", async () => {
    await open();
    const deadline = handoff().deadline;
    const old = cards()[0]!.id;
    h.clock.now += 299_000;
    h.runner.script = [{ say: ["Shorter now."], act: async (req) => void (await tools(req).memoryRevise!({ ...revise, proposal: 1 })) }, { say: ["RECAP"] }];
    const id = await discuss("Make it shorter.", 1, 1);
    await h.settled(() => expect(statusOf(id)).toBe("revised"));

    const turn = h.runner.calls[2] as MainTurnRequest;
    expect(turn).toMatchObject({ resume: SESSION });
    expect(turn.typed).toBeFalsy();
    expect(turn.prompt).toContain("Make it shorter.");
    expect(turn.confined!.tools!.memoryPropose).toBeUndefined();
    expect(h.conv.texts()).toContain("Shorter now.");
    expect(h.store.inboxStatus(id)).toBe("done");
    expect(handoff()).toMatchObject({ deadline, phase: "waiting", attempt: null });
    // The old card's yes is void: it is closed as replaced, and nothing was saved.
    expect(await h.memory.asks.answer(old, { action: "apply", scope: "clot", revision: 1 })).toMatchObject({ result: "withdrawn" });
    expect(h.memory.folders.file("graphite", "tabs.md")).toBeUndefined();

    // A fresh consent for the new revision ends the window early.
    await h.memory.choose(cards()[0]!.id, "deny");
    await recapped();
    expect(h.store.improvements.recent("graphite", 5)[0]).toMatchObject({ revision: 2, decision: "denied" });
  });

  it("is cut off at the deadline, fenced, and the message waits for the successor with its card", async () => {
    await open();
    let late: ConfinedTools | undefined;
    h.runner.script = [{ hold: true, say: [], act: (req) => void (late = tools(req)) }, { say: ["RECAP"] }, {}];
    const id = await discuss("Make it shorter.", 1, 1);
    await h.settled(() => expect(late).toBeDefined());
    h.advance(300_000);
    await recapped();
    expect(await late!.memoryRevise!({ ...revise, proposal: 1 })).toBe("Refused: this review has ended.");
    await h.settled(() => expect(h.store.inboxStatus(id)).toBe("done"));
    expect(statusOf(id)).toBe("queued");
    const successor = h.runner.calls.at(-1)!;
    expect(successor).toMatchObject({ newSessionId: active().id });
    expect(successor.prompt).toContain("Make it shorter.");
    expect(successor.prompt).toContain("memory proposal #1");
    expect(cards()).toHaveLength(1);
  });

  it("is cut off once its card is decided", async () => {
    await open();
    h.runner.script = [{ hold: true, say: [] }, { say: ["RECAP"] }, {}];
    const id = await discuss("Hmm.", 1, 1);
    await h.settled(() => expect(h.runner.release).toBeDefined());
    await h.memory.choose(cards()[0]!.id, "deny");
    await recapped();
    expect(statusOf(id)).toBe("queued");
  });

  it("does not run for a card that moved on, or one of another Clot: the message just waits", async () => {
    await open();
    await h.memory.propose("widgets", card("spaces"));
    const stale = await discuss("About an old wording.", 1, 9);
    const foreign = await discuss("About theirs.", 2, 1);
    await tick();
    expect(h.runner.calls).toHaveLength(2);
    expect([statusOf(stale), statusOf(foreign)]).toEqual(["queued", "queued"]);
    expect(h.store.pendingRows("graphite")).toHaveLength(2);
  });

  it("takes a comment as its words: a slash command in it does not run", async () => {
    await open();
    h.runner.script = [{ say: ["ok"] }];
    const id = await discuss("/spend", 1, 1);
    await h.settled(() => expect(statusOf(id)).toBe("answered"));
    expect((h.runner.calls[2] as MainTurnRequest).prompt).toContain("/spend");
    expect(h.conv.texts().some((t) => /spent|\$/i.test(t) && t !== "ok")).toBe(false);
  });

  it("leaves a card that is not in this window's batch for the successor", async () => {
    await open();
    await propose("spaces");
    const id = await discuss("About the later card.", 2, 1);
    await tick();
    expect(h.runner.calls).toHaveLength(2);
    expect(statusOf(id)).toBe("queued");
  });

  it("ends like any turn at the user's stop, and is not sent again", async () => {
    await open();
    h.runner.script = [{ hold: true, say: [] }];
    const id = await discuss("Hmm.", 1, 1);
    await h.settled(() => expect(h.runner.release).toBeDefined());
    await clot.stopTurn();
    await h.settled(() => expect(h.store.inboxStatus(id)).toBe("done"));
    expect(statusOf(id)).toBe("answered");
    expect(h.conv.texts()).toContain("Stopped.");
    expect(handoff().phase).toBe("waiting");
  });

  it("caught by a restart is run again while the window is open", async () => {
    await open();
    h.runner.script = [{ hold: true, say: [] }];
    const id = await discuss("Hmm.", 1, 1);
    await h.settled(() => expect(h.runner.release).toBeDefined());
    h.runner.script = [{ say: ["Here."] }];
    const restarted = h.build();
    await restarted.init();
    await h.settled(() => expect(h.store.inboxStatus(id)).toBe("done"));
    expect(h.conv.texts()).toContain("Here.");
  });

  it("takes no unrelated peer note with it", async () => {
    await open();
    h.store.improvements.queue("graphite", "memory:global-clot-x.md", 1, "A global memory was added.");
    h.runner.script = [{ say: ["ok"] }];
    await discuss("Hmm.", 1, 1);
    await h.settled(() => expect(h.runner.calls).toHaveLength(3));
    expect(h.runner.calls[2]!.prompt).not.toContain("global memory was added");
    expect(h.store.improvements.pending("graphite")).toHaveLength(1);
  });
});
