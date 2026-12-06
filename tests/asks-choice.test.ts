import { beforeEach, describe, expect, it } from "vitest";
import { Asks } from "../src/asks.js";
import { askChoice, choiceKind, type ChoiceKind, type ChoiceRequest } from "../src/asks/choice.js";
import { Store } from "../src/store.js";
import { makeTools, type ToolDeps } from "../src/tools.js";
import { FakeConversation } from "./helpers/conversation.js";

const MINUTE = 60_000;
const START = Date.parse("2026-10-29T09:00:00Z");

let store: Store;
let conv: FakeConversation;
let kicked: string[];
let clock: number;
let timers: { at: number; fn: () => void; cancelled: boolean }[];
let kind: ChoiceKind;
let asks: Asks;
let timeoutMinutes: number;

const build = () => {
  kind = choiceKind();
  asks = new Asks({
    store,
    conv,
    now: () => clock,
    kick: (clot) => void kicked.push(clot),
    after: (ms, fn) => {
      const timer = { at: clock + ms, fn, cancelled: false };
      timers.push(timer);
      return () => void (timer.cancelled = true);
    },
    kinds: [kind],
    emit: () => undefined,
    timeoutMs: () => timeoutMinutes * MINUTE,
  });
};

/** Moves the clock on and runs the timers that came due. */
async function advance(ms: number): Promise<void> {
  clock += ms;
  for (const timer of timers.filter((t) => !t.cancelled && t.at <= clock)) {
    timer.cancelled = true;
    timer.fn();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const radio = (question = "How to fix the login bug?") => ({
  question,
  options: [{ punchline: "Retry the token refresh.", description: "The refresh fails once on a cold start; a retry covers it." }, { punchline: "Log the user out and back in." }],
});
const checks = { question: "Which checks?", multiSelect: true, options: [{ punchline: "Unit tests.", pick: true }, { punchline: "Typecheck.", pick: true }, { punchline: "End-to-end tests." }] };

const open = (req: Partial<ChoiceRequest> & { outsider?: boolean } = {}, signal?: AbortSignal) =>
  askChoice(asks, kind, "graphite", { questions: req.questions ?? [radio()], ...(req.wait ? { wait: true } : {}) }, req.outsider ?? false, signal);
const choices = () => store.openAsks().filter((row) => row.kind === "choice");
const pending = () => {
  const row = store.nextPending("graphite");
  if (row) store.setInboxStatus(row.id, "done");
  return row;
};

beforeEach(() => {
  store = new Store(":memory:");
  conv = new FakeConversation();
  kicked = [];
  clock = START;
  timers = [];
  timeoutMinutes = 10;
  store.upsertClot("graphite");
  store.createSession({ id: "s1", clot: "graphite", seed: null });
  build();
});

describe("ask_choice", () => {
  it("opens with the deadline from the ask timeout, and tells the Clot not to wait", async () => {
    const result = await open();
    expect(result).toContain("Do not wait for the answer");
    const [row] = choices();
    expect(row.deadline).toBe(START + 10 * MINUTE);
    expect(asks.snapshot(row)!.view).toMatchObject({
      heading: "How to fix the login bug?",
      pickLabel: "graphite's pick",
      questions: [{ question: "How to fix the login bug?", multiSelect: false, picks: [0], options: [{ punchline: "Retry the token refresh.", description: expect.stringContaining("cold start") }, { punchline: "Log the user out and back in." }] }],
    });
  });

  it("takes a radio question's first option as the pick, and a checkbox question's marked ones", async () => {
    await open({ questions: [radio(), checks] });
    expect(asks.snapshot(choices()[0]!)!.view.questions!.map((q) => q.picks)).toEqual([[0], [0, 1]]);
    expect(choices()[0]!.summary).toBe("Choice: How to fix the login bug? (and 1 more)");
  });

  it("names the Clot as the user sees it in its pick", async () => {
    store.upsertClot("home");
    store.createSession({ id: "s2", clot: "home", seed: null });
    await askChoice(asks, kind, "home", { questions: [radio()] }, false);
    expect(asks.snapshot(choices()[0]!)!.view.pickLabel).toBe("Home's pick");
  });

  it("refuses questions that break the limits, saying how to fix them", async () => {
    const opt = (n: number) => Array.from({ length: n }, (_, i) => ({ punchline: `Option ${i + 1}.` }));
    expect(await open({ questions: [{ question: "a?", options: opt(4) }] })).toBe("Not asked: question 1 has 4 options; a radio question takes 2 to 3.");
    expect(await open({ questions: [{ question: "a?", multiSelect: true, options: opt(5) }] })).toBe("Not asked: question 1 has 5 options; a checkbox question takes 2 to 4.");
    expect(await open({ questions: [{ question: "a?", options: [{ punchline: "x", pick: true }, { punchline: "y" }] }] })).toContain("its pick is its first option");
    expect(await open({ questions: Array.from({ length: 5 }, (_, i) => radio(`${i}?`)) })).toBe("Not asked: give 1 to 4 questions.");
    expect(choices()).toEqual([]);
  });

  it("hands the answers over as the user's message, numbered as the Clot gave them", async () => {
    await open({ questions: [radio(), checks] });
    expect(await asks.answer(choices()[0]!.id, { action: "pick", picks: [[1], [0, 2]] })).toMatchObject({ status: "answered", result: "approved" });
    expect(pending()).toMatchObject({ kind: "message", text: '[The user answered your choice:\n"How to fix the login bug?": 2. Log the user out and back in.\n"Which checks?": 1. Unit tests.; 3. End-to-end tests.]' });
    expect(conv.postsFor("graphite")).toEqual(["You picked: How to fix the login bug? Log the user out and back in. Which checks? Unit tests. End-to-end tests."]);
    expect(kicked).toEqual(["graphite"]);
  });

  it("says a single question's pick plainly, and none when no box is ticked", async () => {
    await open({ questions: [checks] });
    await asks.answer(choices()[0]!.id, { action: "pick", picks: [[]] });
    expect(conv.postsFor("graphite")).toEqual(["You picked: None."]);
    expect(pending()!.text).toContain('"Which checks?": none of the options');
  });

  it("refuses picks that do not fit the questions, and keeps the choice open", async () => {
    await open({ questions: [radio(), checks] });
    const id = choices()[0]!.id;
    for (const picks of [[[0]], [[0, 1], []], [[2], []], [[0], [1, 1]], [[], []]]) expect(await asks.answer(id, { action: "pick", picks })).toMatchObject({ status: "invalid" });
    expect(await asks.answer(id, { action: "allow" })).toMatchObject({ status: "invalid" });
    expect(choices()).toHaveLength(1);
  });

  it("hands any text typed in the chat over with the questions, as the user's own words", async () => {
    await open({ questions: [radio("Which one?")] });
    expect(await asks.onUserMessage("graphite", "go with 1 but add a test")).toBe(true);
    expect(pending()!.text).toBe('[The user answered your choice in their own words:\n"Which one?" (1. Retry the token refresh. 2. Log the user out and back in.; your pick: 1)]\ngo with 1 but add a test');
    expect(choices()).toEqual([]);
    expect(store.conversation.askOutcome(1)?.result).toBe("feedback");
  });

  it("carries an outsider's taint into the answer's turn", async () => {
    await open({ outsider: true });
    await asks.answer(choices()[0]!.id, { action: "pick", picks: [[0]] });
    expect(pending()).toMatchObject({ outsider: true });
  });

  it("with no answer by the deadline, goes with the Clot's picks: a choice row, not a block", async () => {
    await open();
    const id = choices()[0]!.id;
    await advance(10 * MINUTE - 1);
    expect(choices()).toHaveLength(1);
    await advance(1);
    expect(choices()).toEqual([]);
    expect(conv.postsFor("graphite")).toEqual(["No answer within 10 minutes: going with graphite's pick: Retry the token refresh."]);
    expect(pending()).toMatchObject({
      id: expect.stringMatching(new RegExp(`^choice:${id}@[0-9]+$`)),
      kind: "choice",
      text: '[The user did not answer your choice within 10 minutes and appears to be busy. Go with your picks:\n"How to fix the login bug?": 1. Retry the token refresh.\nTell the user in one line what you took, and that a reply in this chat switches it. Carry on with the picks; do not start a second worker for the same work.]',
    });
    expect(store.conversation.askOutcome(id)?.result).toBe("timed_out");
  });

  it("reads a choice an earlier version stored, with its pick first", async () => {
    const id = store.createAsk({ kind: "choice", clot: "graphite", payload: { question: "Old?", options: ["A", "B"], pick: 2, outsider: false }, summary: "Choice: Old?", openedAt: START, deadline: START + MINUTE, dedupe: "Old?", outsider: false });
    expect(asks.snapshot(store.askById(id)!)!.view.questions).toEqual([{ question: "Old?", multiSelect: false, options: [{ punchline: "B" }, { punchline: "A" }], picks: [0] }]);
    await asks.answer(id, { action: "pick", picks: [[1]] });
    expect(pending()!.text).toContain('"Old?": 2. A');
  });

  it("makes exactly one turn when the answer and the timer race", async () => {
    await open();
    const id = choices()[0]!.id;
    clock += 10 * MINUTE;
    const due = timers.find((t) => !t.cancelled && t.at <= clock)!;
    due.cancelled = true;
    await Promise.all([asks.answer(id, { action: "pick", picks: [[1]] }), Promise.resolve(due.fn())]);
    await tick();
    expect(pending()).toBeDefined();
    expect(pending()).toBeUndefined();
  });

  it("after a restart, fires at once when the deadline has passed, and at the deadline when it has not", async () => {
    await open();
    await open({ questions: [radio("Later one?")] });
    const later = choices()[1]!;
    store.closeAsk(later.id, "graphite", null);
    const laterId = store.createAsk({ ...later, deadline: START + 20 * MINUTE });
    clock = START + 15 * MINUTE;
    timers = [];
    build();
    asks.startTimers();
    await advance(0);
    expect(pending()).toMatchObject({ kind: "choice" });
    expect(pending()).toBeUndefined();
    await advance(5 * MINUTE);
    expect(pending()).toMatchObject({ id: expect.stringMatching(new RegExp(`^choice:${laterId}@[0-9]+$`)) });
  });

  it("is fired by the hourly sweep when its timer was lost", async () => {
    await open();
    timers = [];
    clock += 11 * MINUTE;
    await asks.sweep(false);
    expect(pending()).toMatchObject({ kind: "choice" });
  });

  it("reads the timeout when it opens, so a changed setting applies to the next ask", async () => {
    timeoutMinutes = 20;
    await open();
    expect(choices()[0]!.deadline).toBe(START + 20 * MINUTE);
  });

  it("refuses a fourth open choice with the exact text", async () => {
    for (const question of ["a?", "b?", "c?"]) await open({ questions: [radio(question)] });
    expect(await open({ questions: [radio("d?")] })).toBe("Not asked: 3 choices already wait for the user. Decide this one yourself, or put it in your reply.");
  });

  it("is refused in the turn that carries out a timed-out choice", async () => {
    const deps = { asks: { rule: async () => "", choice: async () => "ASKED" } } as unknown as ToolDeps;
    const req = { questions: [radio()] };
    expect(await makeTools(deps, { clot: "graphite", kind: "worker", outsider: false, fromTimeout: true }).askChoice(req)).toContain("Go on with your pick");
    expect(await makeTools(deps, { clot: "graphite", kind: "chat", outsider: false }).askChoice(req)).toBe("ASKED");
  });
});

describe("ask_choice with wait", () => {
  it("holds the call until the user answers, and gives the answer as its result: no message, no note", async () => {
    const call = open({ wait: true });
    await tick();
    const [row] = choices();
    expect(row).toBeDefined();
    await asks.answer(row!.id, { action: "pick", picks: [[1]] });
    expect(await call).toBe('The user answered:\n"How to fix the login bug?": 2. Log the user out and back in.');
    expect(pending()).toBeUndefined();
    expect(store.notes("graphite")).toEqual([]);
    expect(kicked).toEqual([]);
    expect(conv.postsFor("graphite")).toEqual(["You picked: Log the user out and back in."]);
  });

  it("at the deadline, tells the waiting call to go with the picks", async () => {
    const call = open({ wait: true });
    await tick();
    const id = choices()[0]!.id;
    await advance(10 * MINUTE);
    expect(await call).toBe('The user did not answer within 10 minutes and appears to be busy. Go with your picks:\n"How to fix the login bug?": 1. Retry the token refresh.\nTell the user in one line what you took, and that a reply in this chat switches it.');
    expect(pending()).toBeUndefined();
    expect(store.conversation.askOutcome(id)?.result).toBe("timed_out");
  });

  it("gives text typed in the chat to the waiting call", async () => {
    const call = open({ wait: true });
    await tick();
    expect(await asks.onUserMessage("graphite", "neither, ask me tomorrow")).toBe(true);
    expect(await call).toBe("The user answered in their own words instead of picking:\nneither, ask me tomorrow");
    expect(pending()).toBeUndefined();
  });

  it("stops waiting when the call is stopped, and the answer then comes as a message", async () => {
    const stop = new AbortController();
    const call = open({ wait: true }, stop.signal);
    await tick();
    stop.abort();
    expect(await call).toContain("Stopped while waiting");
    await asks.answer(choices()[0]!.id, { action: "pick", picks: [[0]] });
    expect(pending()).toMatchObject({ kind: "message", text: expect.stringContaining("1. Retry the token refresh.") });
  });

  it("after a restart, with no call waiting, hands the answer over as a message", async () => {
    void open({ wait: true });
    await tick();
    build();
    await asks.answer(choices()[0]!.id, { action: "pick", picks: [[0]] });
    expect(pending()).toMatchObject({ kind: "message" });
  });

  it("does not wait on a choice that was not asked", async () => {
    for (const question of ["a?", "b?", "c?"]) await open({ questions: [radio(question)] });
    expect(await open({ questions: [radio("d?")], wait: true })).toContain("Not asked");
    expect(await open({ questions: [radio("a?")], wait: true })).toBe("This choice is already with the user.");
  });
});
