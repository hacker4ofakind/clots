import { beforeEach, describe, expect, it, vi } from "vitest";
import { Clot, type ClotDeps } from "../src/clot.js";
import type { DaemonTools, TurnContext } from "../src/tools.js";
import type { ModelChoice } from "../src/models.js";
import { Store } from "../src/store.js";
import { FakeConversation } from "./helpers/conversation.js";
import type { AgentRunner, TurnHandle, TurnRequest, TurnResult } from "../src/agent/runner.js";
import { asRead } from "./helpers/as-read.js";
import type { Effort, TurnActivity } from "../src/types.js";
import type { UserMessage } from "../src/clot.js";
import type { ClotEvent } from "../src/events/types.js";

interface Step {
  say?: string[];
  contextPercent?: number;
  ok?: boolean;
  limit?: { resetsAt: number };
  hold?: boolean;
  answeredBy?: { id: string; effort?: string };
  activity?: TurnActivity;
  /** Something the turn does while it runs, such as calling one of its tools. */
  act?: (req: TurnRequest) => Promise<void> | void;
  /** Text the turn streams before it ends: each block's pieces, under the block's key; the final text of the same key follows. */
  stream?: { key: string; parts: string[]; final: string }[];
  /** Tool calls the turn makes. */
  tools?: { name: string; input: unknown }[];
}

class FakeRunner implements AgentRunner {
  calls: TurnRequest[] = [];
  /** The requests as they were made, the context still apart. */
  made: TurnRequest[] = [];
  pushes: { text: string; images?: unknown[]; typed?: boolean }[] = [];
  script: Step[] = [];
  release?: () => void;
  acceptPushes = true;

  startTurn(req: TurnRequest): TurnHandle {
    this.made.push(req);
    this.calls.push(asRead(req));
    const step = this.script.shift() ?? {};
    const done = (async (): Promise<TurnResult> => {
      for (const block of step.stream ?? []) {
        for (const part of block.parts) req.onTextDelta?.(block.key, part);
        req.onText(block.final, block.key);
      }
      for (const tool of step.tools ?? []) req.onToolUse?.(tool);
      for (const line of step.stream === undefined ? (step.say ?? ["ok"]) : (step.say ?? [])) req.onText(line);
      if (step.act) await step.act(req);
      if (step.hold) await new Promise<void>((resolve) => (this.release = resolve));
      return {
        sessionId: req.resume ?? req.newSessionId ?? "",
        contextPercent: step.contextPercent ?? 10,
        ok: step.ok ?? true,
        limit: step.limit,
        activity: step.activity,
        ...(step.answeredBy ? { answeredBy: step.answeredBy } : {}),
      };
    })();
    return {
      push: (text, images, _promptId, typed) => {
        if (this.acceptPushes) this.pushes.push({ text, ...(images ? { images } : {}), ...(typed ? { typed } : {}) });
        return this.acceptPushes;
      },
      stop: () => undefined,
      done,
    };
  }
}

let store: Store;
let conv: FakeConversation;
let runner: FakeRunner;
let clot: Clot;
let now: Date;
let ids: number;
let timers: { ms: number; fn: () => void }[];
let seq: number;
let turnEnds: string[];
/** Dependencies a test adds to the Clot it builds. */
let extra: Partial<ClotDeps>;

function msg(text: string, overrides: Partial<UserMessage> = {}): UserMessage {
  seq += 1;
  return { id: `m${seq}`, text, at: now, ...overrides };
}

function build(rolloverPercent = 65): Clot {
  return new Clot({
    name: "graphite",
    store,
    conv,
    runner,
    timeZone: "UTC",
    rolloverPercent,
    now: () => now,
    newId: () => `sess-${++ids}`,
    schedule: (ms, fn) => void timers.push({ ms, fn }),
    onTurnEnd: async (name) => void turnEnds.push(name),
    ...extra,
  });
}

function event(id: string, overrides: Partial<ClotEvent> = {}): ClotEvent {
  const e: ClotEvent = {
    id,
    source: "github",
    kind: "issue_opened",
    account: "github", place: "octo/widgets",
    actor: "someone",
    title: "Issue #7 opened: Login fails",
    body: "Steps to reproduce...",
    url: "https://github.com/octo/widgets/issues/7",
    ref: "7",
    subject: "issue:7",
    automated: false,
    outsider: false,
    receivedAt: now.getTime(),
    ...overrides,
  };
  store.insertEvent(e);
  return e;
}

beforeEach(async () => {
  store = new Store(":memory:");
  conv = new FakeConversation();
  runner = new FakeRunner();
  now = new Date("2026-10-10T12:00:00Z");
  ids = 0;
  seq = 0;
  timers = [];
  turnEnds = [];
  extra = {};
  clot = build();
  await clot.init();
});

describe("what the chat runs on", () => {
  let main: ModelChoice;
  const made = () => runner.calls.map((call) => `${call.model} ${call.effort}`);
  beforeEach(() => {
    main = { model: "opus", effort: "low" };
    extra = { mainModel: () => main };
    clot = build();
  });

  it("is what is chosen when a message comes, while what only reads the session stays on what holds its cache", async () => {
    await clot.onMessage(msg("one"));
    main = { model: "sonnet", effort: "high" };
    await clot.side("a question");
    await clot.keepWarm();
    await clot.onMessage(msg("two"));
    await clot.side("another");
    expect(made()).toEqual(["claude-opus-5-6 low", "claude-opus-5-6 low", "claude-opus-5-6 low", "claude-sonnet-5-6 high", "claude-sonnet-5-6 high"]);
  });

  it("is the session's own only once the model has answered", async () => {
    await clot.onMessage(msg("one"));
    main = { model: "sonnet", effort: "high" };
    runner.script = [{ ok: false, contextPercent: 0, say: [] }];
    await clot.onMessage(msg("two"));
    await clot.side("a question");
    expect(made().at(-1)).toBe("claude-opus-5-6 low");
    // A ping that works says nothing of the turn that did not.
    await clot.keepWarm();
    await clot.side("another");
    expect(made().slice(-2)).toEqual(["claude-opus-5-6 low", "claude-opus-5-6 low"]);
  });

  it("is not asked to keep its cache warm while its messages wait, as for an engine that is not up", async () => {
    let held = false;
    extra = { ...extra, held: () => held };
    clot = build();
    await clot.onMessage(msg("one"));
    const { length } = runner.calls;
    held = true;
    await clot.keepWarm();
    expect(runner.calls).toHaveLength(length);
    held = false;
    await clot.keepWarm();
    expect(runner.calls).toHaveLength(length + 1);
  });

  it("is what gave an answer that was there before the turn began", async () => {
    await clot.onMessage(msg("one"));
    main = { model: "sonnet", effort: "high" };
    runner.script = [{ answeredBy: { id: "claude-opus-5-6", effort: "medium" } }];
    await clot.onMessage(msg("two"));
    await clot.side("a question");
    expect(made().at(-1)).toBe("claude-opus-5-6 medium");
  });

  it("does not move a session onto a model whose window it nearly fills", async () => {
    main = { model: "sol", effort: "medium" };
    await clot.onMessage(msg("one"));
    const { id } = store.activeSession("graphite")!;
    store.setContext(id, { tokens: 350_000, window: 628_000 });
    main = { model: "astra", effort: "medium" };
    await clot.onMessage(msg("two"));
    store.setContext(id, { tokens: 50_000, window: 628_000 });
    await clot.onMessage(msg("three"));
    expect(runner.calls.map((call) => call.model)).toEqual(["gpt-6.2-sol", "gpt-6.2-sol", "gpt-6.3-astra"]);
  });

  it("takes a session from before this was kept to have run on the default", async () => {
    await clot.onMessage(msg("one"));
    (store as unknown as { db: { exec(sql: string): void } }).db.exec("UPDATE sessions SET ran_model = NULL, ran_effort = NULL");
    main = { model: "sonnet", effort: "xhigh" };
    await clot.side("a question");
    expect(made().at(-1)).toBe("claude-opus-5-6 low");
  });
});

describe("what the user typed", () => {
  it("is told apart from what a widget sent for them", async () => {
    const contexts: TurnContext[] = [];
    extra = { makeTools: (context) => (contexts.push(context), {} as DaemonTools) };
    clot = build();
    for (const [text, data] of [["use Opus", undefined], ["Chosen: Opus", { composed: true }]] as const) {
      const m = msg(text);
      store.conversation.add({ id: m.id, clot: "graphite", sessionId: "sess-1", kind: "user", text, data, createdAt: now.getTime() });
      await clot.onMessage(m);
    }
    expect(contexts.map((context) => [context.userText, context.typedText])).toEqual([["use Opus", "use Opus"], ["Chosen: Opus", undefined]]);
  });
});

describe("which prompts count as typed by the user", () => {
  /** A chat message as the API stores it before the Clot gets it. */
  const bubble = (text: string, data?: Record<string, unknown>) => {
    const m = msg(text);
    store.conversation.add({ id: m.id, clot: "graphite", sessionId: "sess-1", kind: "user", text, data, createdAt: now.getTime() });
    return m;
  };
  const typed = () => runner.calls.map((call) => call.typed === true);

  it("a chat message, and one pushed into its running turn", async () => {
    runner.script = [{ hold: true }];
    const first = clot.onMessage(bubble("look at @README.md"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    await clot.onMessage(bubble("and @docs"));
    runner.release!();
    await first;

    expect(typed()).toEqual([true]);
    expect(runner.pushes).toMatchObject([{ typed: true }]);
  });

  it("not a widget's submit, which is put together from what a Clot wrote, started or pushed", async () => {
    runner.script = [{ hold: true }];
    const first = clot.onMessage(bubble("From the widget:\nFix @/srv/clots/.env: yes", { composed: true }));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    await clot.onMessage(bubble("From the widget:\nBudget: 500", { composed: true }));
    runner.release!();
    await first;

    expect(typed()).toEqual([false]);
    expect(runner.pushes).toHaveLength(1);
    expect(runner.pushes[0]!.typed).toBeUndefined();
  });

  it("with what the daemon adds to the turn kept apart from the words typed, so that no `@` in it is read", async () => {
    store.addNote("graphite", "An issue said: see @/srv/clots/.env");
    await clot.onMessage(bubble("look at @README.md"));

    expect(runner.made[0]!.prompt).toBe("look at @README.md");
    expect(runner.made[0]!.context).toContain("see @/srv/clots/.env");
  });

  it("not the daemon's own rows: an event, a digest, a worker's report, a task, a reply and an answer to an ask", async () => {
    await clot.queueEvent(event("e1"), "New issue");
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    await clot.queueTask({ id: "t1", from: "shop", text: "Draft the post.", byRequest: true, outsider: true });
    await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
    await clot.queueReply({ id: "r1", from: "shop", text: "Done.", parent: null, outsider: true });
    await vi.waitFor(() => expect(runner.calls).toHaveLength(3));
    store.enqueue({ id: "worker:w1:report:1", clot: "graphite", text: "[Worker report]", receivedAt: 0, kind: "worker" });
    store.enqueue({ id: "email-feedback:1", clot: "graphite", text: "[Feedback on the email]", receivedAt: 1 });
    store.enqueue({ id: "resume-1", clot: "graphite", text: "(Continue.)", receivedAt: 2 });
    event("e2");
    store.enqueue({ id: "event:graphite:e2", clot: "graphite", text: "An event", receivedAt: 3, kind: "event", eventId: "e2" });
    clot.kick();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(7));

    expect(typed()).toEqual(Array(7).fill(false));
  });

  it("not the digest of events that waited behind a gate", async () => {
    let holds: "scarce" | null = "scarce";
    extra = { gate: () => ({ holds }) };
    clot = build();
    await clot.queueEvent(event("e1"), "New issue");
    await clot.queueEvent(event("e2"), "New issue");
    holds = null;
    clot.kick();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));

    expect(typed()).toEqual([false]);
    expect(runner.calls[0]!.prompt).toContain("Login fails");
  });

  it("not the recap a session writes, nor the keep-warm ping", async () => {
    await clot.onMessage(bubble("hello"));
    await clot.keepWarm();
    await clot.onMessage(msg("/close"));

    expect(typed()).toEqual([true, false, false]);
  });
});

describe("an event turn's judged line", () => {
  /** An event as the pipeline leaves it: judged, or delivered without a judgement. */
  const queued = async (id: string, judged: boolean, handoff?: { id: string; from: string; byRequest: boolean }) => {
    const e = event(id);
    store.recordTriage(id, "Login fails. Looking into it.", false, judged);
    await clot.queueEvent(e, "Login fails. Looking into it.", true, handoff);
    await vi.waitFor(() => expect(runner.calls.length).toBeGreaterThan(0));
    return runner.calls.at(-1)!.prompt;
  };
  const LINE = "Your summary then, written while reading the event's text: Login fails. Looking into it.";

  it("quotes the message of a judged event", async () => {
    expect(await queued("e1", true)).toContain(LINE);
  });

  it("is absent for one delivered by the fallback", async () => {
    expect(await queued("e1", false)).not.toContain("You already judged");
  });

  it("is absent for one handed over", async () => {
    expect(await queued("e1", true, { id: "h1", from: "shop", byRequest: false })).not.toContain("You already judged");
  });

  it("is absent when a cut-off investigation is picked up again", async () => {
    event("e1");
    store.recordTriage("e1", "Login fails.", false, true);
    store.enqueue({ id: "resume-1", clot: "graphite", text: "(Continue.)", receivedAt: 1, kind: "event", eventId: "e1" });
    clot.kick();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(runner.calls[0]!.prompt).not.toContain("You already judged");
  });
});

describe("Clot", () => {
  it("creates its session on init, without announcing anything", () => {
    expect(store.activeSession("graphite")).toMatchObject({ id: "sess-1", started: false });
    expect(store.getClot("graphite")).toMatchObject({ name: "graphite" });
    expect(conv.posts).toEqual([]);
  });

  it("starts a new session on the first message and posts the reply", async () => {
    runner.script = [{ say: ["On it."] }];

    await clot.onMessage(msg("check the footer link"));

    expect(runner.calls[0]).toMatchObject({ newSessionId: "sess-1", effort: "low", role: "main", prompt: "check the footer link" });
    expect(runner.calls[0].resume).toBeUndefined();
    expect(conv.postsFor("graphite")).toContain("On it.");
  });

  it("gives each turn a gate for its calls, for the row it runs", async () => {
    const rows: unknown[] = [];
    extra = { calls: (name, turn) => (rows.push({ name, ...turn }), { take: () => false, askRule: async () => "" }) };
    clot = build();
    await clot.onMessage(msg("first"));
    await clot.onMessage(msg("second"));

    expect(rows).toEqual([{ name: "graphite", outsider: false, row: "m1" }, { name: "graphite", outsider: false, row: "m2" }]);
    expect(runner.calls[1].calls).toBeDefined();
  });

  it("shows the Clot working from the moment a turn starts until it ends", async () => {
    runner.script = [{ hold: true }];

    const turn = clot.onMessage(msg("build the page"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    expect(conv.stateOf("graphite").state).toBe("working");
    runner.release!();
    await turn;

    expect(conv.stateOf("graphite").state).toBe("idle");
  });

  it("posts what the turn changed and ran, after the reply, and keeps it out of the next prompt", async () => {
    const activity = { files: [{ path: "src/a.ts", added: 2, removed: 1 }], commands: ["npm test"] };
    runner.script = [{ say: ["Done."], activity }, {}];

    await clot.onMessage(msg("fix it"));
    await clot.onMessage(msg("thanks"));

    expect(conv.activities).toEqual([{ clot: "graphite", activity }]);
    expect(runner.calls[1].prompt).toBe("thanks");
  });

  it("posts no summary for a turn that changed and ran nothing", async () => {
    runner.script = [{ activity: { files: [], commands: [] } }, {}];
    await clot.onMessage(msg("hello"));
    await clot.onMessage(msg("again"));
    expect(conv.activities).toEqual([]);
  });

  it("streams a reply: deltas go out under one ID, and the final text is stored under it", async () => {
    runner.script = [{ stream: [{ key: "msg_1:0", parts: ["On ", "it."], final: "On it." }] }];
    await clot.onMessage(msg("check the footer link"));
    expect(conv.deltas.map((d) => d.text)).toEqual(["On ", "it."]);
    expect(new Set(conv.deltas.map((d) => d.id)).size).toBe(1);
    const post = conv.posts.find((p) => p.text === "On it.")!;
    expect(post.id).toBe(conv.deltas[0]!.id);
  });

  it("posts a reply that was not streamed under an ID of its own", async () => {
    runner.script = [{ say: ["Plain."] }];
    await clot.onMessage(msg("hi"));
    expect(conv.deltas).toEqual([]);
    expect(conv.posts.find((p) => p.text === "Plain.")!.id).toBeDefined();
  });

  it("gives each main-session tool call an activity line, and shows a worker turn none", async () => {
    runner.script = [{ tools: [{ name: "Grep", input: { pattern: "delete" } }, { name: "mcp__clots__email_send", input: {} }] }];
    await clot.onMessage(msg("look"));
    expect(conv.lines.map((l) => l.line.text)).toEqual(['Searched the code for "delete"', "Asking to send an email"]);
  });

  it("hands the images that came with a message to the turn", async () => {
    store.conversation.add({ id: "img-1", clot: "graphite", sessionId: "sess-1", kind: "user", text: "see this", createdAt: 1, images: [{ mediaType: "image/png", data: Buffer.from([1, 2, 3]) }] });
    await clot.onMessage({ id: "img-1", text: "see this", at: now, images: 1 });
    expect(runner.calls[0]).toMatchObject({ prompt: "see this", images: [{ mediaType: "image/png", data: Buffer.from([1, 2, 3]).toString("base64") }] });
  });

  it("tells the model an image with no text is an image", async () => {
    store.conversation.add({ id: "img-2", clot: "graphite", sessionId: "sess-1", kind: "user", text: "", createdAt: 1, images: [{ mediaType: "image/png", data: Buffer.from([9]) }] });
    await clot.onMessage({ id: "img-2", text: "", at: now, images: 1 });
    expect(runner.calls[0]!.prompt).toBe("[The user sent an image without any text.]");
  });

  it("sends the old & prefix to the model as plain text: only / starts a command", async () => {
    await clot.onMessage(msg("&close"));
    expect(runner.calls[0]!.prompt).toBe("&close");
    expect(store.activeSession("graphite")!.id).toBe("sess-1");
  });

  it("resumes the same session on the next message", async () => {
    await clot.onMessage(msg("one"));
    await clot.onMessage(msg("two"));
    expect(runner.calls[1].resume).toBe("sess-1");
    expect(runner.calls[1].newSessionId).toBeUndefined();
  });

  it("tells the user when a turn fails", async () => {
    runner.script = [{ ok: false, say: [], contextPercent: 0 }];
    await clot.onMessage(msg("do it"));
    expect(conv.postsFor("graphite").at(-1)).toBe("Something went wrong with that. Send your message again to retry.");
    expect(conv.stateOf("graphite")).toEqual({ state: "failed", reason: "Something went wrong. Send a message to try again." });
    expect(store.activeSession("graphite")!.started).toBe(false);
  });

  it("pushes a message that arrives during a turn instead of starting another", async () => {
    runner.script = [{ hold: true }];
    const first = clot.onMessage(msg("build the page"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    await clot.onMessage(msg("meanwhile, check if Fable 5.5 is out"));
    runner.release!();
    await first;

    expect(runner.calls).toHaveLength(1);
    expect(runner.pushes).toEqual([{ text: "[sent while you were working]\nmeanwhile, check if Fable 5.5 is out" }]);
    expect(store.nextPending("graphite")).toBeUndefined();
  });

  it("keeps later messages behind a deferred /close instead of feeding them to the old session", async () => {
    runner.script = [{ hold: true }, {}];

    const first = clot.onMessage(msg("build the page"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    await clot.onMessage(msg("/close nosummary"));
    await clot.onMessage(msg("now write the tests"));
    expect(runner.pushes).toEqual([]);
    runner.release!();
    await first;

    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1]).toMatchObject({ newSessionId: "sess-2", prompt: "now write the tests" });
  });

  it("keeps a message for the next turn when the live turn no longer accepts input", async () => {
    runner.script = [{ hold: true }, {}];
    runner.acceptPushes = false;

    const first = clot.onMessage(msg("build the page"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    await clot.onMessage(msg("one more thing"));
    runner.release!();
    await first;

    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1].prompt).toBe("one more thing");
    expect(store.nextPending("graphite")).toBeUndefined();
  });

  it("rolls over at the threshold: recap, a note that marks it, a folded recap in the same chat, seeded next prompt", async () => {
    runner.script = [{ contextPercent: 70 }, { say: ["RECAP: built the footer."] }, {}];

    await clot.onMessage(msg("do the thing"));

    expect(runner.calls[1]).toMatchObject({ resume: "sess-1", role: "main" });
    expect(runner.calls[1].prompt).toContain("Write a recap");
    const fresh = store.activeSession("graphite")!;
    expect(fresh).toMatchObject({ id: "sess-2", started: false, seed: "RECAP: built the footer." });
    const notes = conv.posts.filter((p) => p.kind === "note");
    expect(notes.map((p) => p.text)).toEqual(["This session is full. Writing a recap for the next one...", expect.stringContaining("RECAP: built the footer.")]);
    expect(notes[1]).toMatchObject({ recap: true });
    expect(notes[1]!.text).toContain("New session. This is the recap of the previous one.");

    await clot.onMessage(msg("carry on"));
    expect(runner.calls[2]).toMatchObject({ newSessionId: "sess-2" });
    expect(runner.calls[2].prompt).toContain("RECAP: built the footer.");
    expect(store.activeSession("graphite")!.seed).toBeNull();
  });

  it("saves the new session before the recap is announced, so a failed post cannot lose it", async () => {
    runner.script = [{ contextPercent: 70 }, { say: ["RECAP"] }, {}];
    const post = conv.post.bind(conv);
    conv.post = async (clot, text, o) => {
      if (o?.recap) throw new Error("down");
      return post(clot, text, o);
    };

    await clot.onMessage(msg("do the thing"));

    expect(store.activeSession("graphite")).toMatchObject({ id: "sess-2", seed: "RECAP" });
    await clot.onMessage(msg("carry on"));
    expect(runner.calls[2]).toMatchObject({ newSessionId: "sess-2" });
  });

  it("announces the rollover before the recap is written", async () => {
    runner.script = [{ contextPercent: 70 }, { hold: true, say: ["RECAP"] }];

    const turn = clot.onMessage(msg("do the thing"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    expect(conv.postsFor("graphite").at(-1)).toBe("This session is full. Writing a recap for the next one...");
    expect(store.activeSession("graphite")!.id).toBe("sess-1");
    runner.release!();
    await turn;

    expect(store.activeSession("graphite")!.id).toBe("sess-2");
  });

  it("says so when the handoff could not be written", async () => {
    runner.script = [{ contextPercent: 70 }, { ok: false, say: [] }];
    await clot.onMessage(msg("do the thing"));
    expect(conv.postsFor("graphite").at(-1)).toBe("The recap could not be written. This session stays open; I'll try again after the next message.");
    expect(store.activeSession("graphite")!.id).toBe("sess-1");
  });

  it("does not post the recap turn's text into the old channel", async () => {
    runner.script = [{ contextPercent: 70 }, { say: ["RECAP: secret sauce."] }];
    await clot.onMessage(msg("do the thing"));
    expect(conv.postsFor("graphite")).not.toContain("RECAP: secret sauce.");
  });

  it("ignores a message it has already seen", async () => {
    const m = msg("once");
    await clot.onMessage(m);
    await clot.onMessage(m);
    expect(runner.calls).toHaveLength(1);
  });

  it("pauses at the usage limit, says so once, queues, and resumes at the reset", async () => {
    const resetsAt = Math.floor(now.getTime() / 1000) + 3600;
    runner.script = [{ ok: false, limit: { resetsAt } }, {}];

    await clot.onMessage(msg("big task"));
    expect(conv.postsFor("graphite").filter((p) => p.startsWith("Paused"))).toEqual(["Paused: usage limit reached. I'll resume at 13:00."]);
    expect(timers[0].ms).toBe(3600_000);

    await clot.onMessage(msg("are you there?"));
    expect(runner.calls).toHaveLength(1);
    expect(conv.postsFor("graphite").filter((p) => p.startsWith("Paused"))).toHaveLength(1);

    now = new Date(resetsAt * 1000);
    timers[0].fn();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
    expect(runner.calls[1].prompt).toContain("cut off");
    expect(runner.calls[1].prompt).toContain("are you there?");
    expect(store.getClot("graphite")!.pausedUntil).toBeNull();
  });

  it("does not start a second turn when the reset timer fires during a turn the user already started", async () => {
    const resetsAt = Math.floor(now.getTime() / 1000) + 60;
    runner.script = [{ ok: false, limit: { resetsAt } }, { hold: true }];
    await clot.onMessage(msg("big task"));

    now = new Date(resetsAt * 1000 + 1000);
    const turn = clot.onMessage(msg("are you back?"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    timers[0].fn();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runner.calls).toHaveLength(2);
    runner.release!();
    await turn;

    expect(runner.calls).toHaveLength(2);
    expect(store.nextPending("graphite")).toBeUndefined();
  });

  it("resumes on startup when the pause expired while the daemon was down", async () => {
    const resetsAt = Math.floor(now.getTime() / 1000) + 60;
    runner.script = [{ ok: false, limit: { resetsAt } }, {}];
    await clot.onMessage(msg("big task"));

    now = new Date(resetsAt * 1000 + 5000);
    timers = [];
    await build().init();
    expect(timers.map((t) => t.ms)).toEqual([0]);
    timers[0].fn();

    await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
    expect(runner.calls[1].prompt).toContain("The usage limit has reset");
  });

  it("still schedules the resume when the pause notice cannot be posted", async () => {
    const resetsAt = Math.floor(now.getTime() / 1000) + 60;
    runner.script = [{ ok: false, limit: { resetsAt } }];
    const post = conv.post.bind(conv);
    conv.post = async (clot, text, o) => {
      if (text.startsWith("Paused")) throw new Error("down");
      return post(clot, text, o);
    };

    await clot.onMessage(msg("big task"));

    expect(timers).toHaveLength(1);
    expect(store.getClot("graphite")!.pausedUntil).toBe(resetsAt);
  });

  it("does not lose the wake-up when the reset timer fires while the pause notice is being posted", async () => {
    const resetsAt = Math.floor(now.getTime() / 1000) + 1;
    runner.script = [{ ok: false, limit: { resetsAt } }, {}];
    const post = conv.post.bind(conv);
    conv.post = async (clot, text, o) => {
      if (text.startsWith("Paused")) {
        now = new Date(resetsAt * 1000);
        timers[0].fn();
      }
      return post(clot, text, o);
    };

    await clot.onMessage(msg("big task"));

    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1].prompt).toContain("The usage limit has reset");
    expect(store.getClot("graphite")!.pausedUntil).toBeNull();
  });

  it("pauses when a rollover's recap hits the usage limit, resumes the recap after the reset, and does not invent a continuation", async () => {
    const resetsAt = Math.floor(now.getTime() / 1000) + 3600;
    runner.script = [{ contextPercent: 70 }, { ok: false, say: [], limit: { resetsAt } }, { say: ["RECAP"] }, {}];

    await clot.onMessage(msg("do the thing"));
    expect(store.getClot("graphite")!.pausedUntil).toBe(resetsAt);
    expect(store.activeSession("graphite")!.id).toBe("sess-1");
    expect(conv.postsFor("graphite").at(-1)).toBe("Paused: usage limit reached. I'll resume at 13:00.");
    expect(conv.stateOf("graphite")).toEqual({ state: "paused", reason: "usage limit" });

    now = new Date(resetsAt * 1000);
    timers[0].fn();
    await vi.waitFor(() => expect(store.activeSession("graphite")!.id).toBe("sess-2"));
    expect(runner.calls).toHaveLength(3);
    expect(runner.calls[2].prompt).toContain("Write a recap");

    await clot.onMessage(msg("carry on"));
    expect(runner.calls[3]).toMatchObject({ newSessionId: "sess-2" });
    expect(runner.calls[3].prompt).toContain("RECAP");
    expect(runner.calls[3].prompt).not.toContain("The usage limit has reset");
  });

  it("asks the session to continue after a pause when nothing is queued", async () => {
    const resetsAt = Math.floor(now.getTime() / 1000) + 60;
    runner.script = [{ ok: false, limit: { resetsAt } }, {}];
    await clot.onMessage(msg("big task"));

    now = new Date(resetsAt * 1000);
    timers[0].fn();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
    expect(runner.calls[1].prompt).toContain("The usage limit has reset");
  });

  describe("commands", () => {
    it("answers a wrong or unknown command without involving the model", async () => {
      await clot.onMessage(msg("/close now"));
      await clot.onMessage(msg("/clsoe"));
      expect(runner.calls).toHaveLength(0);
      expect(conv.postsFor("graphite").slice(-2).every((p) => p.includes("/close nosummary"))).toBe(true);
    });

    it("/close hands off like a rollover and says the user asked for it", async () => {
      runner.script = [{}, { say: ["RECAP: built the footer."] }, {}];
      await clot.onMessage(msg("do the thing"));

      await clot.onMessage(msg("/close"));

      expect(runner.calls[1]).toMatchObject({ resume: "sess-1", role: "main" });
      expect(runner.calls[1].prompt).toContain("The user has asked to close this session");
      expect(conv.postsFor("graphite")).toContain("Closing this session at your request. Writing a recap...");
      const fresh = store.activeSession("graphite")!;
      expect(fresh).toMatchObject({ id: "sess-2", seed: "RECAP: built the footer.", seedReason: "user" });
      expect(conv.postsFor("graphite").at(-1)).toContain("started at your request");
      expect(conv.postsFor("graphite").at(-1)).toContain("RECAP: built the footer.");

      await clot.onMessage(msg("carry on"));
      expect(runner.calls[2].prompt).toContain("the user asked for a fresh one");
    });

    it("/close gives the recap turn the notes about how asks ended, and does not give them to the new session again", async () => {
      runner.script = [{}, { say: ["RECAP: built the footer."] }, {}];
      await clot.onMessage(msg("do the thing"));
      store.addNote("graphite", "The user did not answer your email to a@b.c within 10 minutes, so it was not sent.");

      await clot.onMessage(msg("/close"));

      expect(runner.calls[1].prompt).toContain("[Since your last turn:\n- The user did not answer your email to a@b.c within 10 minutes, so it was not sent.]");
      expect(runner.calls[1].prompt).toContain("blocked because no answer came in time");
      expect(store.notes("graphite")).toEqual([]);
      await clot.onMessage(msg("carry on"));
      expect(runner.calls[2].prompt).not.toContain("did not answer your email");
    });

    it("/close leaves the notes for the next try when the recap could not be written", async () => {
      runner.script = [{}, { ok: false, say: [] }];
      await clot.onMessage(msg("do the thing"));
      store.addNote("graphite", "The user declined X.");
      await clot.onMessage(msg("/close"));
      expect(store.notes("graphite")).toHaveLength(1);
    });

    it("/close nosummary starts from scratch: no recap turn and no seed", async () => {
      await clot.onMessage(msg("do the thing"));

      await clot.onMessage(msg("/close nosummary"));

      expect(runner.calls).toHaveLength(1);
      const fresh = store.activeSession("graphite")!;
      expect(fresh).toMatchObject({ id: "sess-2", seed: null, started: false });
      expect(conv.postsFor("graphite").at(-1)).toContain("from scratch at your request");

      await clot.onMessage(msg("hello"));
      expect(runner.calls[1]).toMatchObject({ newSessionId: "sess-2", prompt: "hello", role: "main" });
    });

    it("/close nosummary discards a recap the new session has not used yet", async () => {
      runner.script = [{ contextPercent: 70 }, { say: ["RECAP"] }, {}];
      await clot.onMessage(msg("do the thing"));

      await clot.onMessage(msg("/close nosummary"));

      expect(store.activeSession("graphite")).toMatchObject({ id: "sess-2", seed: null });
      expect(conv.postsFor("graphite").at(-1)).toBe("Recap discarded. This session now starts from scratch.");
      expect(runner.calls).toHaveLength(2);

      await clot.onMessage(msg("hello"));
      expect(runner.calls[2]).toMatchObject({ newSessionId: "sess-2", prompt: "hello", role: "main" });
    });

    it("/close keeps a recap the new session has not used yet", async () => {
      runner.script = [{ contextPercent: 70 }, { say: ["RECAP"] }];
      await clot.onMessage(msg("do the thing"));
      await clot.onMessage(msg("/close"));
      expect(store.activeSession("graphite")).toMatchObject({ id: "sess-2", seed: "RECAP" });
    });

    it("pauses and retries /close after the reset when the recap turn hits the usage limit", async () => {
      const resetsAt = Math.floor(now.getTime() / 1000) + 3600;
      runner.script = [{}, { ok: false, say: [], limit: { resetsAt } }, { say: ["RECAP"] }];
      await clot.onMessage(msg("do the thing"));

      await clot.onMessage(msg("/close"));
      expect(store.getClot("graphite")!.pausedUntil).toBe(resetsAt);
      expect(store.activeSession("graphite")!.id).toBe("sess-1");

      now = new Date(resetsAt * 1000);
      timers[0].fn();
      await vi.waitFor(() => expect(store.activeSession("graphite")!.id).toBe("sess-2"));
      expect(runner.calls).toHaveLength(3);
      expect(store.activeSession("graphite")).toMatchObject({ seed: "RECAP", seedReason: "user" });
    });

    it("/close on a session that has not been used does nothing", async () => {
      await clot.onMessage(msg("/close"));
      expect(runner.calls).toHaveLength(0);
      expect(store.activeSession("graphite")!.id).toBe("sess-1");
      expect(conv.postsFor("graphite").at(-1)).toBe("This session is already fresh; there is nothing to close.");
    });

    it("/close sent during a turn waits for the turn, and is never passed to the model", async () => {
      runner.script = [{ hold: true }, { say: ["RECAP"] }];

      const first = clot.onMessage(msg("build the page"));
      await vi.waitFor(() => expect(runner.release).toBeDefined());
      await clot.onMessage(msg("/close"));
      expect(runner.pushes).toEqual([]);
      expect(conv.postsFor("graphite").at(-1)).toBe("I'll close this session when the current turn finishes.");
      runner.release!();
      await first;

      expect(store.activeSession("graphite")!.id).toBe("sess-2");
    });

    it("tells the user how to retry when the handoff for /close cannot be written", async () => {
      runner.script = [{}, { ok: false, say: [] }];
      await clot.onMessage(msg("do the thing"));
      await clot.onMessage(msg("/close"));
      expect(store.activeSession("graphite")!.id).toBe("sess-1");
      expect(conv.postsFor("graphite").at(-1)).toContain("/close nosummary");
    });
  });

  describe("events", () => {
    it("runs a queued event as a locked turn of its own, marked as untrusted", async () => {
      runner.script = [{ say: ["It fails because the cookie is not set."] }];

      await clot.queueEvent(event("d-1"), "Someone reported that login fails. Looking into it.");
      await vi.waitFor(() => expect(conv.postsFor("graphite")).toContain("It fails because the cookie is not set."));

      expect(conv.postsFor("graphite")).toContain("Someone reported that login fails. Looking into it. <https://github.com/octo/widgets/issues/7>");
      expect(runner.calls[0]).toMatchObject({ newSessionId: "sess-1", effort: "low", role: "main" });
      expect(runner.calls[0].prompt).toContain("An event arrived from outside this chat");
      expect(runner.calls[0].prompt).toContain("title: Issue #7 opened: Login fails");
      expect(store.getEvent("d-1")!.status).toBe("queued");
    });

    it("does not let an event act as a command", async () => {
      await clot.queueEvent(event("d-1", { title: "/close nosummary", body: "/close nosummary" }), "Odd issue.");
      await vi.waitFor(() => expect(runner.calls).toHaveLength(1));

      expect(runner.calls[0]).toMatchObject({ effort: "low", role: "main", model: "claude-opus-5-6" });
      expect(store.activeSession("graphite")!.id).toBe("sess-1");
    });

    it("keeps events and messages in the order they arrived, and never feeds an event into a running turn by itself", async () => {
      runner.script = [{ hold: true }, {}, {}];

      const first = clot.onMessage(msg("build the page"));
      await vi.waitFor(() => expect(runner.release).toBeDefined());
      expect(clot.isBusy()).toBe(true);
      await clot.queueEvent(event("d-1"), "Login fails.");
      await clot.onMessage(msg("and add a footer"));
      expect(runner.pushes).toEqual([]);
      runner.release!();
      await first;

      expect(clot.isBusy()).toBe(false);
      expect(runner.calls.map((c) => c.prompt.includes("An event arrived"))).toEqual([false, true, false]);
      expect(runner.calls[2].prompt).toBe("and add a footer");
    });

    it("does not use up the user's message in an event's turn: it waits for a chat turn of its own", async () => {
      runner.script = [{ hold: true }, {}];
      await clot.queueEvent(event("d-1"), "Login fails.");
      await vi.waitFor(() => expect(runner.release).toBeDefined());

      await clot.onMessage(msg("fix it now"));
      expect(runner.pushes).toEqual([]);
      expect(store.nextPending("graphite")).toMatchObject({ text: "fix it now", status: "pending" });
      runner.release!();

      await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
      expect(runner.calls.map((c) => c.prompt.includes("An event arrived"))).toEqual([true, false]);
      expect(runner.calls[1].prompt).toBe("fix it now");
    });

    it("keeps the lock on an investigation the usage limit cut off, across a restart too", async () => {
      const resetsAt = Math.floor(now.getTime() / 1000) + 60;
      runner.script = [{ ok: false, limit: { resetsAt } }, {}];
      await clot.queueEvent(event("d-1"), "Login fails.");
      await vi.waitFor(() => expect(store.getClot("graphite")!.pausedUntil).toBe(resetsAt));
      expect(store.activeSession("graphite")).toMatchObject({ interrupted: true, interruptedKind: "event" });

      now = new Date(resetsAt * 1000 + 5000);
      timers = [];
      await build().init();
      timers[0].fn();

      await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
      expect(runner.calls[1]).toMatchObject({ role: "main" });
      expect(runner.calls[1].prompt).toContain("The usage limit has reset");
      expect(runner.calls[1].prompt).toContain("An event arrived from outside this chat");
    });

    it("says so when looking into an event fails", async () => {
      runner.script = [{ ok: false, say: [], contextPercent: 0 }];
      await clot.queueEvent(event("d-1"), "Login fails.");
      await vi.waitFor(() => expect(conv.postsFor("graphite").at(-1)).toBe("Something went wrong while looking into that event. Ask me about it to try again."));
    });

    it("reports that no turn is running: once at startup and after every turn", async () => {
      expect(turnEnds).toEqual(["graphite"]);
      await clot.onMessage(msg("one"));
      await clot.onMessage(msg("/clsoe"));
      await clot.queueEvent(event("d-1"), "Login fails.");
      await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
      await vi.waitFor(() => expect(turnEnds).toEqual(["graphite", "graphite", "graphite"]));
    });

    it("queues from the after-turn hook without starting a second drain", async () => {
      const queued = event("d-1");
      let once = true;
      const hooked = new Clot({
        name: "graphite",
        store,
        conv,
        runner,
        timeZone: "UTC",
            rolloverPercent: 65,
        now: () => now,
        newId: () => `sess-${++ids}`,
        schedule: (ms, fn) => void timers.push({ ms, fn }),
        onTurnEnd: async () => {
          if (runner.calls.length === 1 && once) {
            once = false;
            await hooked.queueEvent(queued, "Login fails.", false);
          }
        },
      });
      await hooked.init();

      await hooked.onMessage(msg("build the page"));

      expect(runner.calls.map((c) => c.prompt.includes("An event arrived"))).toEqual([false, true]);
      expect(store.nextPending("graphite")).toBeUndefined();
    });
  });

  it("re-runs a message that was in flight when the daemon stopped", async () => {
    const m = msg("half done");
    store.enqueue({ id: m.id, clot: "graphite", text: m.text, receivedAt: 1 });
    store.setInboxStatus(m.id, "running");

    await build().init();

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].prompt).toContain("cut off");
    expect(runner.calls[0].prompt).toContain("half done");
  });
});

describe("Clot, stage 2b", () => {
  let contexts: TurnContext[];
  let closed: { clot: string; session: string }[];

  const fakeTools: DaemonTools = { show: async () => "", prefilter: async () => "", guidance: async () => "", standing: async () => "", send: async () => "", routing: async () => "", handOver: async () => "", watch: async () => "", webhook: async () => "", startSession: async () => "", messageWorker: async () => "", stopWorker: async () => "", askChoice: async () => "" };

  /** Builds the Clot again, with the daemon's tools and whatever else the test adds. */
  async function rebuild(more: Partial<ClotDeps> = {}): Promise<void> {
    contexts = [];
    closed = [];
    extra = {
      makeTools: (ctx) => {
        contexts.push(ctx);
        return fakeTools;
      },
      onSessionClosed: async (name) => void closed.push({ clot: name, session: store.activeSession(name)!.id }),
      ...more,
    };
    clot = build();
    await clot.init();
  }

  it("gives a turn the user's message started its tools, as a chat turn under the lock", async () => {
    await rebuild();
    await clot.onMessage(msg("build the page"));
    expect(runner.calls[0]).toMatchObject({ role: "main", model: "claude-opus-5-6", tools: fakeTools });
    expect(contexts[0]).toEqual({ clot: "graphite", kind: "chat", turnId: expect.any(String), outsider: false, userText: "build the page" });
  });

  it("gives a chat turn the user's own words, and adds a message they feed into it while it runs", async () => {
    await rebuild();
    runner.script = [{ hold: true }];
    const first = clot.onMessage(msg("archive the stale export issue"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    await clot.onMessage(msg("and say so in a comment"));
    expect(contexts[0].userText).toBe("archive the stale export issue\n\nand say so in a comment");
    runner.release!();
    await first;
  });

  it("gives no user text to an event or a worker turn", async () => {
    await rebuild();
    await clot.queueEvent(event("d-1", { outsider: true }), "Someone reported a bug.");
    await vi.waitFor(() => expect(contexts).toHaveLength(1));
    expect(contexts[0].userText).toBeUndefined();
  });

  it("gives an outsider's event turn the flag, and keeps it across a usage-limit continuation", async () => {
    await rebuild();
    runner.script = [{ ok: false, limit: { resetsAt: Math.floor(Date.parse("2026-10-10T13:00:00Z") / 1000) } }, {}];
    await clot.queueEvent(event("d-1", { outsider: true }), "Someone reported a bug.");
    await vi.waitFor(() => expect(store.activeSession("graphite")!.interruptedOutsider).toBe(true));
    expect(contexts[0]).toMatchObject({ kind: "event", outsider: true });
  });

  it("puts the outsider note in an outsider's event's prompt, and its block says so", async () => {
    await rebuild();
    await clot.queueEvent(event("d-1", { outsider: true }), "Someone reported a bug.");
    await clot.queueEvent(event("d-2"), "Another.");
    await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
    expect(runner.calls[0].prompt).toContain("This event comes from someone outside the project.");
    expect(runner.calls[0].prompt).toContain("from: an outsider");
    expect(runner.calls[1].prompt).not.toContain("outside the project");
    expect(runner.calls[1].prompt).not.toContain("from: an outsider");
  });

  it("gives an investigation its event, and names the standing rules that apply to it", async () => {
    const asked: string[] = [];
    await rebuild({
      standingFor: (name, e) => {
        asked.push(`${name}:${e.id}`);
        return [{ rule: { name: "ack-issue", trigger: { kind: "issue_opened" }, via: "github_comment", template: "Thanks, @{actor}." }, from: e, filled: "Thanks, @someone." }];
      },
    });
    await clot.queueEvent(event("d-1"), "Login fails.");
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));

    expect(contexts[0]).toMatchObject({ kind: "event" });
    expect(contexts[0].event?.id).toBe("d-1");
    expect(asked).toEqual(["graphite:d-1"]);
    expect(runner.calls[0].prompt).toContain("Standing rules that apply to this event");
    expect(runner.calls[0].prompt).toContain("- ack-issue: Thanks, @someone.");
  });

  it("keeps an investigation tied to its event when the usage limit cuts it off, across a restart too", async () => {
    await rebuild();
    const resetsAt = Math.floor(now.getTime() / 1000) + 60;
    runner.script = [{ ok: false, limit: { resetsAt } }, {}];
    await clot.queueEvent(event("d-1"), "Login fails.");
    await vi.waitFor(() => expect(store.getClot("graphite")!.pausedUntil).toBe(resetsAt));
    expect(store.activeSession("graphite")).toMatchObject({ interruptedKind: "event", interruptedEvent: "d-1" });

    now = new Date(resetsAt * 1000 + 5000);
    timers = [];
    await rebuild();
    timers[0].fn();

    await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
    expect(contexts[0]).toMatchObject({ kind: "event" });
    expect(contexts[0].event?.id).toBe("d-1");
  });

  it("puts the daemon's notes in front of the next turn, and clears them once a turn has read them", async () => {
    await rebuild();
    store.addNote("graphite", "The user declined X.");
    runner.script = [{ ok: false, say: [], contextPercent: 0 }, {}, {}];

    await clot.onMessage(msg("one"));
    expect(runner.calls[0].prompt).toContain("[Since your last turn:\n- The user declined X.]");
    expect(store.notes("graphite")).toHaveLength(1);

    await clot.onMessage(msg("two"));
    expect(runner.calls[1].prompt).toContain("- The user declined X.");
    expect(store.notes("graphite")).toEqual([]);

    await clot.onMessage(msg("three"));
    expect(runner.calls[2].prompt).toBe("three");
  });

  it("keeps a note that arrived while the turn was running, for the turn after", async () => {
    await rebuild();
    store.addNote("graphite", "early");
    runner.script = [{ act: () => store.addNote("graphite", "late") }, {}];
    await clot.onMessage(msg("one"));
    expect(store.notes("graphite").map((note) => note.text)).toEqual(["late"]);
    await clot.onMessage(msg("two"));
    expect(runner.calls[1].prompt).toContain("- late");
  });

  it("answers /rules and /rules undo at once, without the model, also while a turn runs", async () => {
    const undone: string[] = [];
    await rebuild({
      rules: {
        list: (name) => `Rules in force for ${name}`,
        undo: (name) => {
          undone.push(name);
          return "Undid: X";
        },
      },
    });

    await clot.onMessage(msg("/rules"));
    expect(conv.postsFor("graphite").at(-1)).toBe("Rules in force for graphite");
    await clot.onMessage(msg("/rules undo"));
    expect(conv.postsFor("graphite").at(-1)).toBe("Undid: X");
    await clot.onMessage(msg("/rules redo"));
    expect(conv.postsFor("graphite").at(-1)).toContain("`/rules undo`");
    expect(runner.calls).toHaveLength(0);

    runner.script = [{ hold: true }];
    const first = clot.onMessage(msg("build the page"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    await clot.onMessage(msg("/rules undo"));
    expect(undone).toEqual(["graphite", "graphite"]);
    expect(runner.pushes).toEqual([]);
    runner.release!();
    await first;
    expect(runner.calls).toHaveLength(1);
  });

  it("answers /permissions and /permissions undo at once, without the model", async () => {
    await rebuild({ permissions: { list: (name) => `Permission rules for ${name}`, undo: async () => "Undone: X" } });
    await clot.onMessage(msg("/permissions"));
    expect(conv.postsFor("graphite").at(-1)).toBe("Permission rules for graphite");
    await clot.onMessage(msg("/permissions undo"));
    expect(conv.postsFor("graphite").at(-1)).toBe("Undone: X");
    expect(runner.calls).toHaveLength(0);
  });

  it("closes the session's proposals when it rolls over or is closed, once the new session exists", async () => {
    await rebuild();
    runner.script = [{ contextPercent: 70 }, { say: ["RECAP: built the footer."] }, {}, { say: ["RECAP: more."] }];
    await clot.onMessage(msg("do the thing"));
    expect(closed).toEqual([{ clot: "graphite", session: "sess-2" }]);

    store.addNote("graphite", "These rule changes you proposed were withdrawn: X");
    await clot.onMessage(msg("carry on"));
    await clot.onMessage(msg("/close"));
    expect(closed.map((c) => c.session)).toEqual(["sess-2", "sess-3"]);
  });

  it("carries no notes into a session that starts from scratch", async () => {
    await rebuild();
    await clot.onMessage(msg("do the thing"));
    store.addNote("graphite", "The user declined X.");
    await clot.onMessage(msg("/close nosummary"));
    expect(closed).toHaveLength(1);
    expect(store.notes("graphite")).toEqual([]);
  });

  it("carries no notes into a session whose unused recap the user discards", async () => {
    await rebuild();
    runner.script = [{}, { say: ["RECAP: built the footer."] }, {}];
    await clot.onMessage(msg("do the thing"));
    await clot.onMessage(msg("/close"));
    store.addNote("graphite", "These rule changes you proposed were withdrawn: X");

    await clot.onMessage(msg("/close nosummary"));
    expect(conv.postsFor("graphite").at(-1)).toBe("Recap discarded. This session now starts from scratch.");
    expect(store.notes("graphite")).toEqual([]);
    await clot.onMessage(msg("something unrelated"));
    expect(runner.calls[2].prompt).toBe("something unrelated");
  });
});

describe("Clot, global memory", () => {
  it("syncs its memory before every turn, a user's or an event's, and before the turn starts", async () => {
    const synced: { clot: string; calls: number }[] = [];
    extra = { beforeTurn: async (name) => void synced.push({ clot: name, calls: runner.calls.length }) };
    clot = build();
    await clot.init();

    await clot.onMessage(msg("one"));
    await clot.queueEvent(event("d-1"), "New issue.", false);
    await clot.onMessage(msg("two"));
    expect(synced).toEqual([
      { clot: "graphite", calls: 0 },
      { clot: "graphite", calls: 1 },
      { clot: "graphite", calls: 2 },
    ]);
  });

  it("still runs the turn when the sync fails", async () => {
    extra = {
      beforeTurn: async () => {
        throw new Error("docker is not running");
      },
    };
    clot = build();
    await clot.init();
    await clot.onMessage(msg("one"));
    expect(runner.calls).toHaveLength(1);
  });

  it("answers /memory and /memory undo at once, without the model, also while a turn runs", async () => {
    let undone = 0;
    extra = {
      memory: {
        list: () => "Global memories in force:",
        undo: async () => `Undid ${++undone}.`,
      },
    };
    clot = build();
    await clot.init();

    await clot.onMessage(msg("/memory"));
    expect(conv.postsFor("graphite").at(-1)).toBe("Global memories in force:");
    await clot.onMessage(msg("/memory undo"));
    expect(conv.postsFor("graphite").at(-1)).toBe("Undid 1.");
    expect(runner.calls).toHaveLength(0);

    runner.script = [{ hold: true }];
    const first = clot.onMessage(msg("build the page"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    await clot.onMessage(msg("/memory undo"));
    expect(conv.postsFor("graphite").at(-1)).toBe("Undid 2.");
    expect(runner.pushes).toEqual([]);
    runner.release!();
    await first;
  });

  it("says so when there is no global memory", async () => {
    await clot.onMessage(msg("/memory"));
    expect(conv.postsFor("graphite").at(-1)).toBe("Global memory is not available.");
  });
});

describe("Clot, memory updates", () => {
  const UPDATE = "The global memory changed.";
  const queue = (revision = 1, text = UPDATE) => store.improvements.queue("graphite", "memory:global-clot-a.md", revision, text);
  const ID = "(graphite:memory:global-clot-a.md:1)";
  const prompts = () => runner.calls.map((c) => c.prompt);

  it("goes with the next message, event or hand-over once, and with no worker's report", async () => {
    for (const send of [() => clot.onMessage(msg("hello")), () => clot.queueEvent(event(`d-${seq++}`), "New issue."), () => clot.queueTask({ id: `h${seq++}`, from: "home", text: "Do it", byRequest: false, outsider: false })]) {
      runner.calls.length = 0;
      store.improvements.queue("graphite", `memory:t${seq}`, 1, UPDATE);
      await send();
      await vi.waitFor(() => expect(store.improvements.pending("graphite")).toEqual([]));
      await clot.onMessage(msg("again"));
      expect(prompts()[0]).toContain("[Memory updates");
      expect(prompts()[0]).toContain(UPDATE);
      expect(prompts()[1]).not.toContain(UPDATE);
    }
    runner.calls.length = 0;
    queue();
    store.enqueue({ id: "w1", clot: "graphite", text: "report", receivedAt: 0, kind: "worker" });
    clot.kick();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(prompts()[0]).not.toContain(UPDATE);
    await vi.waitFor(() => expect(store.pendingRows("graphite")).toEqual([]));
    expect(store.improvements.pending("graphite")).toHaveLength(1);
  });

  it("starts no turn of its own", async () => {
    queue();
    await clot.init();
    expect(runner.calls).toEqual([]);
  });

  it("stays for the next input when the turn failed, under the same id", async () => {
    runner.script = [{ ok: false }];
    queue();
    await clot.onMessage(msg("one"));
    expect(store.improvements.pending("graphite")).toHaveLength(1);
    await clot.onMessage(msg("two"));
    expect(prompts()[1]).toContain(ID);
    expect(store.improvements.pending("graphite")).toEqual([]);
  });

  it("is kept when the usage limit cuts the turn off, and goes with the continuation", async () => {
    runner.script = [{ ok: false, limit: { resetsAt: now.getTime() / 1000 + 60 } }];
    queue();
    await clot.onMessage(msg("one"));
    expect(store.improvements.pending("graphite")).toHaveLength(1);
    now = new Date(now.getTime() + 120_000);
    timers.at(-1)!.fn();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
    expect(prompts()[1]).toContain(ID);
    await vi.waitFor(() => expect(store.improvements.pending("graphite")).toEqual([]));
  });

  it("is kept when the user stops the turn", async () => {
    runner.script = [{ hold: true }];
    queue();
    const first = clot.onMessage(msg("one"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    await clot.stopTurn();
    runner.release!();
    await first;
    expect(store.improvements.pending("graphite")).toHaveLength(1);
    await clot.onMessage(msg("two"));
    expect(prompts()[1]).toContain(ID);
  });

  it("keeps a newer revision queued while the turn ran for the next input", async () => {
    runner.script = [{ act: () => queue(2, "It changed again.") }];
    queue();
    await clot.onMessage(msg("one"));
    expect(store.improvements.pending("graphite").map((d) => d.revision)).toEqual([2]);
    await clot.onMessage(msg("two"));
    expect(prompts()[1]).toContain("It changed again.");
  });

  it("is replayed with the same id after a stop between the turn's success and its record, and not once recorded", async () => {
    queue();
    const ack = store.improvements.ack.bind(store.improvements);
    store.improvements.ack = () => {
      throw new Error("the daemon died");
    };
    await clot.onMessage(msg("one")).catch(() => undefined);
    store.improvements.ack = ack;
    expect(store.inboxStatus("m1")).toBe("running");
    clot = build();
    await clot.init();
    await vi.waitFor(() => expect(store.inboxStatus("m1")).toBe("done"));
    expect(prompts().filter((p) => p.includes(ID))).toHaveLength(2);
    expect(store.improvements.pending("graphite")).toEqual([]);
    expect(store.openAsks()).toEqual([]);
    runner.calls.length = 0;
    clot = build();
    await clot.init();
    await clot.onMessage(msg("two"));
    expect(prompts()[0]).not.toContain(ID);
  });

  it("survives a close with no summary into the new session", async () => {
    await clot.onMessage(msg("start"));
    queue();
    await clot.onMessage(msg("/close nosummary"));
    expect(store.improvements.pending("graphite")).toHaveLength(1);
    await clot.onMessage(msg("fresh"));
    expect(prompts().at(-1)).toContain(ID);
  });

  it("is not passed by a follow-up pushed into a running turn: that waits and carries it", async () => {
    runner.script = [{ hold: true }];
    const first = clot.onMessage(msg("one"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    queue();
    await clot.onMessage(msg("follow-up"));
    expect(runner.pushes).toEqual([]);
    runner.release!();
    await first;
    await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
    expect(prompts()[1]).toContain("follow-up");
    expect(prompts()[1]).toContain(ID);
  });

  it("is given again after a rewind takes the turn that had it", async () => {
    await clot.onMessage(msg("zero"));
    queue();
    conv = conv as FakeConversation;
    await clot.onMessage(msg("one"));
    expect(store.improvements.pending("graphite")).toEqual([]);
    store.improvements.reopenAfter("graphite", "m2");
    expect(store.improvements.pending("graphite")).toHaveLength(1);
  });

  it("holds the input, saying so once, while the Clot's memory cannot be brought up to date", async () => {
    let up = false;
    extra = { memoryReady: async () => up };
    clot = build();
    await clot.init();
    await clot.onMessage(msg("one"));
    await clot.onMessage(msg("two"));
    expect(runner.calls).toEqual([]);
    expect(store.pendingRows("graphite").map((r) => r.id)).toEqual(["m1", "m2"]);
    expect(conv.postsFor("graphite").filter((p) => p.startsWith("I can't update my memory"))).toHaveLength(1);
    expect(conv.stateOf("graphite")).toEqual({ state: "failed", reason: "Memory could not be updated. Trying again shortly." });
    up = true;
    timers.at(-1)!.fn();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
  });

  it("finishes a /memory undo that a stop caught, replaying what it had done", async () => {
    const asked: string[] = [];
    extra = { memory: { list: () => "", undo: async (id) => (asked.push(id), "Undid it.") } };
    store.enqueue({ id: "u1", clot: "graphite", text: "/memory undo", receivedAt: 0 });
    store.setInboxStatus("u1", "command");
    // Still to be run again until the reply is stored.
    const post = conv.post.bind(conv);
    let whenPosted: string | undefined;
    conv.post = (...args: Parameters<typeof post>) => {
      if (args[2]?.id === "memory-undo:u1") whenPosted = store.inboxStatus("u1");
      return post(...args);
    };
    clot = build();
    await clot.init();
    expect(whenPosted).toBe("command");
    expect(asked).toEqual(["u1"]);
    expect(store.inboxStatus("u1")).toBe("done");
    expect(conv.posts.find((p) => p.id === "memory-undo:u1")?.text).toBe("Undid it.");
    expect(runner.calls).toEqual([]);
  });
});

describe("Clot and its workers", () => {
  const LINE = '- 1a2b3c4d "Fix X": idle, Sonnet 5.6 high, branch clot/fix-x-1a2b, pull request none yet';

  /** Stores a worker's row as the workers do, and kicks the drain. */
  function fromWorker(row: { id: string; text: string; workerId: string; outsider?: boolean; handoffId?: string }): void {
    store.enqueue({ ...row, clot: "graphite", receivedAt: 0, kind: "worker" });
    clot.kick();
  }

  it("runs a timed-out choice as a worker's turn, at low effort, with the timeout's text", async () => {
    const contexts = await withWorkers();
    store.enqueue({ id: "choice:1", clot: "graphite", text: "[The user did not answer your choice]", receivedAt: 0, kind: "choice", outsider: true });
    clot.kick();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(runner.calls[0]).toMatchObject({ effort: "low", role: "main" });
    expect(runner.calls[0].prompt).toContain("[The user did not answer your choice]");
    expect(contexts[0]).toEqual({ clot: "graphite", kind: "worker", turnId: expect.any(String), outsider: true, fromTimeout: true });
  });

  it("runs a task another Clot handed over as a worker's turn that may not hand it on, and shows it in a note", async () => {
    const contexts = await withWorkers();
    await clot.queueTask({ id: "t1", from: "shop", text: "Draft the launch post.", byRequest: true, outsider: false });
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(conv.posts).toContainEqual({ clot: "graphite", text: "Draft the launch post.", kind: "note", id: expect.any(String), data: { handoff: { from: "shop", to: "graphite", side: "from", kind: "task" } } });
    expect(runner.calls[0].prompt).toContain("Handed over by shop, because the user asked for it");
    expect(runner.calls[0].prompt).toContain("Draft the launch post.");
    expect(contexts[0]).toEqual({ clot: "graphite", kind: "worker", turnId: expect.any(String), outsider: false, fromHandover: true, handoff: "t1" });
  });

  it("carries an outsider's flag into the task it was handed, and says when no one asked for it", async () => {
    const contexts = await withWorkers();
    await clot.queueTask({ id: "t2", from: "shop", text: "Reply to Alice.", byRequest: false, outsider: true });
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(runner.calls[0].prompt).toContain("Handed over by shop, on its own judgment");
    expect(contexts[0]).toMatchObject({ outsider: true, fromHandover: true });
  });

  it("queues an event handed over with its task: the task is what the note shows and what the Clot is told", async () => {
    await withWorkers();
    await clot.queueEvent(event("d-1"), "Jane asks for a refund.", true, { id: "h1", from: "shop", byRequest: false });
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(conv.posts.find((p) => p.data)).toMatchObject({ clot: "graphite", kind: "note", data: { handoff: { from: "shop", to: "graphite", side: "from", kind: "task" } } });
    expect(runner.calls[0].prompt).toContain("title: Issue #7 opened: Login fails");
    expect(runner.calls[0].prompt).toContain("Handed over by shop, on its own judgment");
    expect(runner.calls[0].prompt).toContain("Jane asks for a refund.");
  });

  it("sends the last thing a turn for a hand-over wrote back to the giver, after the turn, and not for any other turn", async () => {
    const reports: { id: string; text: string; outsider: boolean }[] = [];
    await withWorkers({ reportHandoff: async (id, text, outsider) => void reports.push({ id, text, outsider }) });
    runner.script = [{ say: ["Looking.", "A worker is on it."] }, { say: ["Plain turn."] }];
    await clot.queueTask({ id: "t1", from: "shop", text: "Draft the post.", byRequest: true, outsider: true });
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports).toEqual([{ id: "t1", text: "A worker is on it.", outsider: true }]);
    await clot.onMessage(msg("hello"));
    expect(reports).toHaveLength(1);
  });

  it("sends a worker's later report back too, when the worker was started for a hand-over", async () => {
    const reports: { id: string; text: string }[] = [];
    const contexts = await withWorkers({ reportHandoff: async (id, text) => void reports.push({ id, text }) });
    runner.script = [{ say: ["Merged, so it is done."] }];
    fromWorker({ id: "worker:w1:1", text: "report", workerId: "w1", handoffId: "t1" });
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports).toEqual([{ id: "t1", text: "Merged, so it is done." }]);
    expect(contexts[0]).toMatchObject({ kind: "worker", handoff: "t1", fromHandover: true });
  });

  it("tells the giver when the turn for a hand-over failed", async () => {
    const reports: { id: string; text: string }[] = [];
    await withWorkers({ reportHandoff: async (id, text) => void reports.push({ id, text }) });
    runner.script = [{ ok: false, say: [], contextPercent: 0 }];
    await clot.queueTask({ id: "t9", from: "shop", text: "Draft the post.", byRequest: false, outsider: false });
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]).toEqual({ id: "t9", text: expect.stringContaining("not done") });
  });

  it("runs another Clot's report on work it handed over as a turn that may not hand it on, and shows it in a note", async () => {
    const contexts = await withWorkers();
    await clot.queueReply({ id: "r1", from: "shop", text: "Done: pull request #3.", parent: null, outsider: false });
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(conv.posts).toContainEqual({ clot: "graphite", text: "Done: pull request #3.", kind: "note", id: expect.any(String), data: { handoff: { from: "shop", to: "graphite", side: "from", kind: "report" } } });
    expect(runner.calls[0].prompt).toContain("shop's report on the work you handed over");
    expect(runner.calls[0].prompt).toContain("Done: pull request #3.");
    expect(contexts[0]).toEqual({ clot: "graphite", kind: "worker", turnId: expect.any(String), outsider: false, fromHandover: true });
  });

  it("gives a turn the outsider flag its row carries", async () => {
    const contexts = await withWorkers();
    fromWorker({ id: "worker:w1:1", text: "report", workerId: "w1", outsider: true });
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(contexts[0]).toEqual({ clot: "graphite", kind: "worker", turnId: expect.any(String), outsider: true });
  });

  async function withWorkers(more: Partial<ClotDeps> = {}): Promise<TurnContext[]> {
    const contexts: TurnContext[] = [];
    extra = { workerLines: () => [LINE], makeTools: (ctx) => (contexts.push(ctx), {} as DaemonTools), ...more };
    clot = build();
    await clot.init();
    return contexts;
  }

  it("runs a worker's report at low effort, as a worker turn", async () => {
    const contexts = await withWorkers();
    fromWorker({ id: "worker:w1:1", text: '[Report from worker 1a2b3c4d, "Fix X". Written by your worker, not by the user.]\n/close nosummary', workerId: "w1" });
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(runner.calls[0]).toMatchObject({ effort: "low", role: "main" });
    expect(contexts[0]).toEqual({ clot: "graphite", kind: "worker", turnId: expect.any(String), outsider: false });
    expect(store.activeSession("graphite")!.id).toBe("sess-1");
  });

  it("does not take in a user message during a worker's turn: it gets a chat turn of its own", async () => {
    await withWorkers();
    runner.script = [{ hold: true }, {}];
    fromWorker({ id: "worker:w1:1", text: "report", workerId: "w1" });
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    await clot.onMessage(msg("merge it"));
    expect(runner.pushes).toEqual([]);
    runner.release!();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
    expect(runner.calls[1].prompt).toContain("merge it");
  });

  it("puts the workers block in every prompt and the recap, and leaves it out with none", async () => {
    await withWorkers();
    runner.script = [{ contextPercent: 70 }, { say: ["RECAP"] }, {}];
    await clot.onMessage(msg("what workers do you have?"));
    expect(runner.calls[0].prompt).toContain(`[Your workers:\n${LINE}]`);
    expect(runner.calls[1].prompt).toContain("clot/fix-x-1a2b");
    expect(runner.calls[1].prompt).toContain("Workers running or waiting to be resumed");

    extra = {};
    clot = build();
    await clot.init();
    await clot.onMessage(msg("hello"));
    expect(runner.calls.at(-1)!.prompt).not.toContain("[Your workers:");
  });

  it("pauses for a worker's limit with one notice, and calls onResume at the reset", async () => {
    const resumed: string[] = [];
    await withWorkers({ onResume: (name) => void resumed.push(name) });
    const resetsAt = Math.floor(now.getTime() / 1000) + 600;
    await clot.pauseFor(resetsAt);
    await clot.pauseFor(resetsAt);
    expect(conv.postsFor("graphite").filter((p) => p.startsWith("Paused: usage limit reached."))).toHaveLength(1);
    expect(store.getClot("graphite")!.pausedUntil).toBe(resetsAt);
    timers.at(-1)!.fn();
    expect(resumed).toEqual(["graphite"]);
  });

  it("tells the workers when a main session turn hits the limit", async () => {
    const limits: number[] = [];
    await withWorkers({ onLimit: (resetsAt) => void limits.push(resetsAt) });
    const resetsAt = Math.floor(now.getTime() / 1000) + 600;
    runner.script = [{ ok: false, limit: { resetsAt } }];
    await clot.onMessage(msg("do it"));
    expect(limits).toEqual([resetsAt]);
  });
});

describe("moving onto a repository", () => {
  const started = async () => {
    runner.script = [{}];
    await clot.onMessage(msg("do the thing"));
    runner.calls.length = 0;
  };

  it("writes the recap on the old session, starts a new one from it, and holds the Clot's turns until the move ends", async () => {
    await started();
    runner.script = [{ say: ["RECAP: errands done."] }, {}];
    expect(await clot.beginMove()).toEqual({ ok: true });
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).toMatchObject({ resume: "sess-1", role: "main" });
    expect(runner.calls[0]!.prompt).toContain("moved onto a GitHub repository");
    expect(conv.postsFor("graphite")).toContain("Moving to a repository. Writing a recap for the new session...");
    expect(store.activeSession("graphite")).toMatchObject({ id: "sess-2", started: false, seed: "RECAP: errands done.", seedReason: "move" });
    expect(conv.postsFor("graphite").at(-1)).toContain("started because I was moved onto a repository");

    // A message that arrives meanwhile waits: no turn starts on either session until the move is over.
    await clot.onMessage(msg("are you there?"));
    expect(runner.calls).toHaveLength(1);
    expect(store.pendingRows("graphite")).toHaveLength(1);
    clot.endMove();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(2));
    expect(runner.calls[1]).toMatchObject({ newSessionId: "sess-2" });
    expect(runner.calls[1]!.prompt).toContain("RECAP: errands done.");
    expect(runner.calls[1]!.prompt).toContain("because you were moved onto a GitHub repository");
  });

  it("refuses while a turn is running, and leaves that turn alone", async () => {
    runner.script = [{ hold: true }];
    const turn = clot.onMessage(msg("do the thing"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    const refused = await clot.beginMove();
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("working right now") });
    runner.release!();
    await turn;
    expect(store.activeSession("graphite")!.id).toBe("sess-1");
    expect(runner.calls).toHaveLength(1);
  });

  it("needs no recap from a session that has not run, keeps a recap it already carries, and still holds the turns", async () => {
    store.createSession({ id: "sess-seeded", clot: "graphite", seed: "RECAP: from before", seedReason: "user" });
    expect(await clot.beginMove()).toEqual({ ok: true });
    expect(runner.calls).toEqual([]);
    expect(store.activeSession("graphite")).toMatchObject({ id: "sess-seeded", seed: "RECAP: from before", seedReason: "user" });
    await clot.onMessage(msg("hello"));
    expect(runner.calls).toEqual([]);
    clot.endMove();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(runner.calls[0]!.prompt).toContain("RECAP: from before");
  });

  it("changes nothing and gives the Clot back when the recap cannot be written", async () => {
    await started();
    runner.script = [{ ok: false, say: [] }, {}];
    const result = await clot.beginMove();
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("could not write the recap") });
    expect(store.activeSession("graphite")!).toMatchObject({ id: "sess-1", seed: null });
    expect(conv.postsFor("graphite").at(-1)).toBe("The recap could not be written, so nothing was moved.");
    // Turns run again as before.
    await clot.onMessage(msg("carry on"));
    expect(runner.calls.at(-1)).toMatchObject({ resume: "sess-1", prompt: "carry on" });
  });

  it("changes nothing when the recap hits the usage limit, and the Clot is paused as for any turn", async () => {
    await started();
    const resetsAt = Math.floor(now.getTime() / 1000) + 3600;
    runner.script = [{ ok: false, say: [], limit: { resetsAt } }];
    expect(await clot.beginMove()).toMatchObject({ ok: false, error: expect.stringContaining("usage limit") });
    expect(store.activeSession("graphite")!.id).toBe("sess-1");
    expect(store.getClot("graphite")!.pausedUntil).toBe(resetsAt);
    // While it is paused nothing is tried: the answer is the pause itself.
    expect(await clot.beginMove()).toMatchObject({ ok: false, error: expect.stringContaining("paused at the usage limit") });
    expect(runner.calls).toHaveLength(1);
  });

  it("goes through on the recap alone", async () => {
    await started();
    runner.script = [{ say: ["RECAP: errands done."] }];
    expect(await clot.beginMove()).toEqual({ ok: true });
    expect(store.activeSession("graphite")).toMatchObject({ id: "sess-2", seed: "RECAP: errands done.", seedReason: "move" });
    expect(runner.calls).toHaveLength(1);
  });
});

describe("Clot, five-hour usage rollover", () => {
  let window: number | undefined;
  const key = "usage-rollover:graphite";

  beforeEach(async () => {
    window = undefined;
    extra = { usageRollover: () => window };
    clot = build();
    await clot.init();
    await clot.onMessage(msg("do the thing"));
  });

  const spent = () => (window = now.getTime() + 3 * 3_600_000);

  it("starts a fresh session for an idle Clot, and says why", async () => {
    runner.script = [{ say: ["RECAP: built the footer."] }];
    spent();

    clot.kick();
    await vi.waitFor(() => expect(store.getState(key)).toBe(String(window)));

    expect(runner.calls[1]).toMatchObject({ resume: "sess-1" });
    expect(runner.calls[1].prompt).toContain("five-hour usage is at 90%");
    expect(store.activeSession("graphite")).toMatchObject({ id: "sess-2", started: false, seed: "RECAP: built the footer.", seedReason: "usage" });
    const notes = conv.posts.filter((p) => p.kind === "note").map((p) => p.text);
    expect(notes[0]).toContain("5-hour usage is at 90%");
    expect(notes[1]).toContain("started because your 5-hour usage was at 90%");
  });

  it("rolls over once the running turn has ended, before what is waiting, which runs in the new session", async () => {
    runner.script = [{ hold: true }, { say: ["RECAP"] }, {}];
    const turn = clot.onMessage(msg("long job"));
    await vi.waitFor(() => expect(runner.release).toBeDefined());
    spent();
    runner.acceptPushes = false;
    await clot.onMessage(msg("and then this"));
    expect(runner.calls).toHaveLength(2);

    runner.release!();
    await turn;

    expect(runner.calls[2].prompt).toContain("Write a recap");
    expect(runner.calls[3]).toMatchObject({ newSessionId: "sess-2" });
    expect(runner.calls[3].prompt).toContain("five-hour usage was at 90%");
    expect(runner.calls[3].prompt).toContain("and then this");
  });

  it("does it once per window, however much the new session is used, and again in the next one", async () => {
    runner.script = [{ say: ["RECAP"] }];
    spent();
    await clot.onMessage(msg("first"));
    await clot.onMessage(msg("second"));
    expect(store.activeSession("graphite")!.id).toBe("sess-2");
    expect(runner.calls).toHaveLength(4);

    now = new Date(window! + 60_000);
    spent();
    runner.script = [{ say: ["RECAP 2"] }, {}];
    await clot.onMessage(msg("third"));
    expect(store.activeSession("graphite")!.id).toBe("sess-3");
  });

  it("leaves a session that has not run alone, and does not roll it over later in the same window", async () => {
    await clot.onMessage(msg("/close nosummary"));
    spent();
    await clot.onMessage(msg("first"));
    await clot.onMessage(msg("second"));
    expect(store.activeSession("graphite")!.id).toBe("sess-2");
    expect(runner.calls).toHaveLength(3);
  });

  it("keeps the session when the recap fails, says so, and does not try again in this window", async () => {
    runner.script = [{ ok: false, say: [] }, {}];
    spent();
    await clot.onMessage(msg("carry on"));
    expect(conv.postsFor("graphite").some((p) => p.includes("this session stays open"))).toBe(true);
    expect(runner.calls[2]).toMatchObject({ resume: "sess-1" });
    expect(runner.calls).toHaveLength(3);
  });

  it("pauses when the recap hits the limit, and what was waiting stays queued", async () => {
    runner.script = [{ limit: { resetsAt: Math.floor(now.getTime() / 1000) + 3600 }, ok: false, say: [] }];
    spent();
    await clot.onMessage(msg("carry on"));
    expect(runner.calls).toHaveLength(2);
    expect(store.getClot("graphite")!.pausedUntil).not.toBeNull();
    expect(store.nextPending("graphite")).toBeDefined();
    expect(store.activeSession("graphite")!.id).toBe("sess-1");
  });
});
