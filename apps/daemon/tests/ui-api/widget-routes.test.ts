import type net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Asks, type AskKind } from "../../src/asks.js";
import { createChecker } from "../../src/claritee/check.js";
import { inlineLint } from "../../src/claritee/lint-pool.js";
import type { Clot, UserMessage } from "../../src/clot.js";
import type { Config } from "../../src/config.js";
import { ConversationService } from "../../src/conversation/conversation.js";
import { Store } from "../../src/store.js";
import { EventBus } from "../../src/ui-api/events.js";
import { registerClotRoutes } from "../../src/ui-api/routes/clots.js";
import { UiApi } from "../../src/ui-api/server.js";

let store: Store;
let conv: ConversationService;
let api: UiApi;
let events: { type: string; data: any }[];
let received: UserMessage[];
let call: (path: string, init?: RequestInit) => Promise<Response>;
let feedback: string[];
let messageId: string;

const kind: AskKind<{ what: string }> = {
  kind: "rule",
  answers: ["allow", "block"],
  view: (clot, p) => ({ heading: `Allow ${clot} about ${p.what}?`, shortHeading: p.what, rows: [] }),
  texts: { filed: "FILED", already: "ALREADY", full: () => "FULL", notAsked: () => "NO" },
  async onAnswer(_ask, _answer, io) {
    io.setBusy();
  },
  async onFeedback(_ask, text, io) {
    feedback.push(text);
    await io.close("feedback", null, null, undefined, "You answered in chat.");
  },
  async onDeadline(_ask, io) {
    await io.close("timed_out", null, "Blocked.");
  },
};

beforeEach(async () => {
  store = new Store(":memory:");
  store.upsertClot("graphite");
  store.createSession({ id: "s-graphite", clot: "graphite", seed: null });
  received = [];
  feedback = [];
  events = [];
  const bus = new EventBus("b");
  bus.subscribe((e) => events.push({ type: e.type, data: e.data }));
  let n = 0;
  conv = new ConversationService({ store, bus, now: () => 1000, newId: () => `id${(n += 1)}`, check: createChecker(inlineLint) });
  const asks = new Asks({ store, conv, now: () => 1000, kick: () => undefined, after: () => () => undefined, kinds: [kind], emit: (type, data) => void bus.emit(type, data), timeoutMs: () => 600_000 });
  const clots = new Map<string, Clot>([["graphite", { onMessage: async (m: UserMessage) => void received.push(m) } as unknown as Clot]]);
  api = new UiApi({ secret: () => "s", bus });
  registerClotRoutes(api, { store, conv, asks, config: () => ({ ui: { owner: "me@example.com" }, publicUrl: "", clots: [], sources: { email: [], composio: [] } }) as unknown as Config, clots: () => clots, names: () => ["graphite"], now: () => 1000 });
  const server = await api.listen(0);
  const port = (server.address() as net.AddressInfo).port;
  call = (path, init = {}) => fetch(`http://127.0.0.1:${port}/api/v1${path}`, { ...init, headers: { "x-clots-ui-secret": "s", "content-type": "application/json" } });
  messageId = await conv.post("graphite", "Here:\n```claritee\nInput name=Budget\nButton submit { Send }\n```\n```claritee\nButton primary ghost { Go }\n```", { widgets: true });
  asksOpen = asks;
});
let asksOpen: Asks;

afterEach(() => api.close());

const send = (body: Record<string, unknown>) => call("/clots/graphite/messages", { method: "POST", body: JSON.stringify(body) });
const submit = (id: string, block = 0, text = "From the widget:\nBudget: 500") => send({ id, text, widget: { messageId, block } });

describe("a message's widgets", () => {
  it("keep the exact values the browser sent, multi-line and empty ones included", async () => {
    const values = { "Note: a": "line one\nline two: x", Budget: "" };
    const res = await send({ id: "submit-exact", text: "From the widget:\nNote: a: line one\nline two: x\nBudget: (none)", widget: { messageId, block: 0, values } });
    expect(res.status).toBe(201);
    expect(store.conversation.blocksOf(messageId)[0]).toMatchObject({ submitted: values });
  });

  it("come with the message list, by fence, with what the checker made of each", async () => {
    const page = (await (await call("/clots/graphite/messages")).json()) as any;
    expect(page.messages[0].blocks).toMatchObject([{ index: 0, status: "ok" }, { index: 1, status: "retrying", errors: [{ rule: "variant-conflict" }] }]);
  });

  it("are submitted once: the values are stored, the Clot gets the message, and a second submit is refused", async () => {
    const first = await submit("submit-1");
    expect(first.status).toBe(201);
    expect(received).toMatchObject([{ id: "submit-1", text: "From the widget:\nBudget: 500" }]);
    expect(store.conversation.blocksOf(messageId)[0]).toMatchObject({ index: 0, submitted: { Budget: "500" } });
    expect(events.some((e) => e.type === "widget.status" && e.data.block.submitted?.Budget === "500")).toBe(true);
    const second = await submit("submit-2");
    expect(second.status).toBe(409);
    expect(received).toHaveLength(1);
    // The frozen values come back with the message on a reload.
    const page = (await (await call("/clots/graphite/messages")).json()) as any;
    expect(page.messages.find((m: any) => m.id === messageId).blocks[0].submitted).toEqual({ Budget: "500" });
  });

  it("mark a submit, a widget's or a Clapboard's, as composed and not typed", async () => {
    await submit("submit-1");
    await send({ id: "clapboard-1", text: "From the widget in the Clapboard \"Plan\":\nA: 1", clapboard: "plan" });
    await send({ id: "typed-one", text: "hello @README.md" });
    expect(["submit-1", "clapboard-1", "typed-one"].map((id) => store.conversation.get(id)!.data)).toEqual([{ composed: true }, { composed: true }, null]);
  });

  it("take a retry of the same send as the same send", async () => {
    expect((await submit("submit-1")).status).toBe(201);
    const again = await submit("submit-1");
    expect(again.status).toBe(200);
    expect(((await again.json()) as any).duplicate).toBe(true);
    expect(received).toHaveLength(1);
  });

  it("refuse a widget that does not exist, belongs to another Clot's chat, or is not shown", async () => {
    expect((await send({ id: "submit-x1", text: "From the widget:\nA: 1", widget: { messageId: "nope", block: 0 } })).status).toBe(404);
    expect((await submit("submit-x2", 5)).status).toBe(404);
    // Block 1 has errors: it was never shown, so it cannot be submitted.
    expect((await submit("submit-x3", 1)).status).toBe(409);
    expect(received).toHaveLength(0);
  });

  it("are never feedback to an open ask", async () => {
    await asksOpen.open(kind, "graphite", { what: "x" }, { summary: "s", dedupe: "x", max: 3 });
    expect((await submit("submit-1")).status).toBe(201);
    expect(feedback).toEqual([]);
    expect(received).toHaveLength(1);
    // An ordinary message still is.
    await send({ id: "typed-id-1", text: "please wait" });
    expect(feedback).toEqual(["please wait"]);
  });
});

describe("a widget part that failed to draw", () => {
  it("is told to the Clot in a note, once, and only for a reply of that chat", async () => {
    const report = (id: string, message = "`nothing` is not defined.") => call(`/clots/graphite/messages/${id}/widget-errors`, { method: "POST", body: JSON.stringify({ block: 0, message }) });
    expect((await report(messageId)).status).toBe(200);
    expect((await report(messageId)).status).toBe(200);
    expect(store.notes("graphite")).toHaveLength(1);
    expect(store.notes("graphite")[0].text).toContain("`nothing` is not defined.");
    expect((await report("nope")).status).toBe(404);
    expect((await report(messageId, "another failure")).status).toBe(200);
    expect(store.notes("graphite")).toHaveLength(2);
  });
});
