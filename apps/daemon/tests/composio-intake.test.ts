import crypto from "node:crypto";
import fs from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { Composio } from "../src/composio/component.js";
import { composioHandler, type Mapper } from "../src/composio/intake.js";
import { Meter } from "../src/composio/meter.js";
import type { ComposioAccount } from "../src/config.js";
import type { ClotEvent } from "../src/events/types.js";
import type { Incoming } from "../src/intake.js";
import { Supervisor } from "../src/listeners.js";
import { Store } from "../src/store.js";
import { FakeComposioApi } from "./fake-composio.js";

const SECRET = "whsec_test_secret";
const NOW = Date.UTC(2026, 10, 19, 17, 40, 0);
const fixture = JSON.parse(fs.readFileSync("tests/fixtures/composio/linear/01-composio.trigger.message.LINEAR_PRIVATE_TEAM_ISSUE_CREATED.json", "utf8"));
const RAW: string = fixture.raw;

const base = { shared: false, audience: "team" as const, triggers: [], selfIsUser: false };
const linear: ComposioAccount = { ...base, toolkit: "linear", account: "proton", shared: true, apiKey: "k", apiKeyName: "K" };
const slack: ComposioAccount = { ...base, toolkit: "slack", account: "work", shared: true, apiKey: "k", apiKeyName: "K", triggers: [{ slug: "SLACK_MSG", config: {} }] };
const notion: ComposioAccount = { ...base, toolkit: "notion", account: "main", shared: true, apiKey: "k", apiKeyName: "K" };

let store: Store;
let stored: ClotEvent[];
let lifecycle: string[];
let composio: Composio;

/** A stand-in for Task 5's Linear mapper: the same shape, keyed on the issue's own ID. */
const linearMapper: Mapper = (account, _slug, data: any, _webhookId, receivedAt) => ({
  event: { id: `linear:${account.account}:${data.id}`, source: "linear", account: account.account, kind: "issue_opened", place: data.team.key, actor: data.creator.name, title: `Issue ${data.identifier} opened: ${data.title}`, body: "", url: data.url, ref: data.identifier, subject: `issue:${data.identifier}`, automated: false, outsider: false, receivedAt },
  actorId: data.creator.id,
  objectIds: [data.id],
});
const genericMapper: Mapper = (account, slug, _data, webhookId, receivedAt) => ({
  event: { id: `composio:${webhookId}`, source: account.toolkit, account: account.account, kind: "trigger", place: "x", actor: "unknown", title: slug, body: "", url: "", ref: slug, subject: `${account.toolkit}:${slug}`, automated: false, outsider: true, receivedAt },
  actorId: "",
});

function sign(raw: string, o: { id?: string; timestamp?: number; secret?: string } = {}): Record<string, string> {
  const id = o.id ?? fixture.headers["webhook-id"];
  const timestamp = String(o.timestamp ?? Math.floor(NOW / 1000));
  const signature = "v1," + crypto.createHmac("sha256", o.secret ?? SECRET).update(`${id}.${timestamp}.${raw}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": signature, "content-type": "application/json" };
}

function request(raw: string, headers: Record<string, string>): Incoming {
  return { method: "POST", headers, query: new URLSearchParams(), rawBody: Buffer.from(raw) };
}

const handlerFor = (secret: string | null = SECRET, extra: { meter?: Meter; log?: (text: string) => void } = {}) =>
  composioHandler({
    composio,
    secret: () => secret ?? undefined,
    mappers: { linear: linearMapper, generic: genericMapper },
    insertEvent: (e) => (stored.some((s) => s.id === e.id) ? false : (stored.push(e), true)),
    now: () => NOW,
    log: () => {},
    ...extra,
  });

async function setUp(accounts: ComposioAccount[]) {
  composio = new Composio({
    api: new FakeComposioApi(),
    store,
    accounts,
    publicUrl: "https://box.example.ts.net",
    tell: async () => {},
    tellFirst: async () => {},
    now: () => NOW,
    schedule: () => () => {},
    supervisor: new Supervisor({ schedule: () => () => {} }),
    log: () => {},
  });
  await composio.reconcile();
  // The fixture's connection ID is the real one; point the fake store at it.
  store.composio.setAccount("linear:proton", { connectionId: fixture.body.metadata.connected_account_id });
  composio.triggerDisabled = async (id, reason) => void lifecycle.push(`disabled ${id} ${reason ?? ""}`);
  composio.connectionExpired = async (id) => void lifecycle.push(`expired ${id}`);
}

beforeEach(async () => {
  store = new Store(":memory:");
  stored = [];
  lifecycle = [];
  await setUp([linear, slack, notion]);
});

describe("composioHandler", () => {
  it("stores a correctly signed delivery once and calls a repeat a duplicate", async () => {
    const handler = handlerFor();
    const first = await handler(request(RAW, sign(RAW)));
    expect(first).toMatchObject({ status: 202, text: "accepted" });
    expect(first.event).toMatchObject({ id: "linear:proton:efe2859b-4676-43d8-8910-fa6758ad9c37", source: "linear", kind: "issue_opened", place: "CLO" });
    expect(first.dropped).toBeUndefined();
    expect(await handler(request(RAW, sign(RAW)))).toEqual({ status: 200, text: "duplicate" });
    expect(stored).toHaveLength(1);
  });

  it("refuses a wrong signature, a timestamp 301 seconds old, and a missing webhook-id, and stores nothing", async () => {
    const handler = handlerFor();
    expect(await handler(request(RAW, sign(RAW, { secret: "whsec_other" })))).toMatchObject({ status: 401 });
    expect(await handler(request(RAW, sign(RAW, { timestamp: Math.floor(NOW / 1000) - 301 })))).toMatchObject({ status: 401, text: expect.stringContaining("stale") });
    expect(await handler(request(RAW, sign(RAW, { timestamp: Math.floor(NOW / 1000) + 301 })))).toMatchObject({ status: 401 });
    const { "webhook-id": _drop, ...noId } = sign(RAW);
    expect(await handler(request(RAW, noId))).toMatchObject({ status: 400 });
    expect(await handler(request(RAW, { ...sign(RAW), "webhook-signature": "" }))).toMatchObject({ status: 400 });
    expect(stored).toEqual([]);
  });

  it("accepts a timestamp 299 seconds old", async () => {
    expect(await handlerFor()(request(RAW, sign(RAW, { timestamp: Math.floor(NOW / 1000) - 299 })))).toMatchObject({ status: 202 });
  });

  it("accepts any of several signatures in the header, as Composio may send during a secret rotation", async () => {
    const good = sign(RAW);
    const headers = { ...good, "webhook-signature": `v1,AAAA ${good["webhook-signature"]}` };
    expect(await handlerFor()(request(RAW, headers))).toMatchObject({ status: 202 });
  });

  it("answers 503 while no secret is stored, and 400 for a body that is not JSON", async () => {
    expect(await handlerFor(null)(request(RAW, sign(RAW)))).toMatchObject({ status: 503 });
    const junk = "not json";
    expect(await handlerFor()(request(junk, sign(junk)))).toMatchObject({ status: 400 });
  });

  it("acknowledges and discards a delivery from a connection it does not know", async () => {
    const other = RAW.replace(fixture.body.metadata.connected_account_id, "ca_unknown");
    expect(await handlerFor()(request(other, sign(other)))).toEqual({ status: 200, text: "unknown account" });
    expect(stored).toEqual([]);
  });

  it("stores an event by the Clots' own Linear member with dropped set, so it goes no further", async () => {
    store.composio.setAccount("linear:proton", { identity: fixture.body.data.creator.id });
    const answer = await handlerFor()(request(RAW, sign(RAW)));
    expect(answer).toMatchObject({ status: 202, dropped: "caused by the Clot itself" });
    expect(stored).toHaveLength(1);
  });

  it("does not drop an event while no identity is known, nor when the actor is someone else", async () => {
    expect((await handlerFor()(request(RAW, sign(RAW)))).dropped).toBeUndefined();
    stored = [];
    store.composio.setAccount("linear:proton", { identity: "someone-else" });
    expect((await handlerFor()(request(RAW, sign(RAW)))).dropped).toBeUndefined();
  });

  it("stores one event for one issue however many deliveries name it, such as a repeated poll", async () => {
    const handler = handlerFor();
    await handler(request(RAW, sign(RAW)));
    const again = RAW.replace(fixture.body.id, "msg_other");
    expect(await handler(request(again, sign(again, { id: "msg_other" })))).toEqual({ status: 200, text: "duplicate" });
    expect(stored).toHaveLength(1);
  });

  it("drops as self-caused an event about an object a Clot's write touched 2 minutes ago, and not one 11 minutes ago", async () => {
    const id = store.composio.addWrite({ clot: "graphite", account: "linear:proton", slug: "LINEAR_CREATE_LINEAR_ISSUE", args: {}, at: NOW - 2 * 60_000 });
    store.composio.finishWrite(id, { outcome: "ran", result: {}, touched: [fixture.body.data.id], created: [fixture.body.data.id] });
    expect(await handlerFor()(request(RAW, sign(RAW)))).toMatchObject({ status: 202, dropped: "caused by the Clot itself" });

    stored = [];
    store.composio.addWrite({ clot: "graphite", account: "linear:proton", slug: "x", args: {}, at: NOW - 11 * 60_000 });
    const old = new Store(":memory:");
    const oldId = old.composio.addWrite({ clot: "graphite", account: "linear:proton", slug: "x", args: {}, at: NOW - 11 * 60_000 });
    old.composio.finishWrite(oldId, { outcome: "ran", result: {}, touched: [fixture.body.data.id], created: [] });
    store = old;
    await setUp([linear]);
    expect((await handlerFor()(request(RAW, sign(RAW)))).dropped).toBeUndefined();
  });

  it("maps a toolkit with no built-in mapper through the generic one when the account names triggers, and ignores it otherwise", async () => {
    const body = JSON.stringify({ ...fixture.body, metadata: { ...fixture.body.metadata, trigger_slug: "SLACK_MSG", toolkit_slug: "slack", connected_account_id: "ca_slack" }, data: { text: "hi" } });
    store.composio.setAccount("slack:work", { connectionId: "ca_slack" });
    const answer = await handlerFor()(request(body, sign(body)));
    expect(answer.event).toMatchObject({ source: "slack", kind: "trigger", outsider: true });
    expect(answer.event?.id).toBe(`composio:${fixture.headers["webhook-id"]}`);

    const ignored = JSON.stringify({ ...fixture.body, metadata: { ...fixture.body.metadata, connected_account_id: "ca_notion" } });
    store.composio.setAccount("notion:main", { connectionId: "ca_notion" });
    expect(await handlerFor()(request(ignored, sign(ignored)))).toEqual({ status: 200, text: "ignored" });
  });

  describe("the deliveries it keeps", () => {
    const slackBody = (id: string) => JSON.stringify({ ...fixture.body, metadata: { ...fixture.body.metadata, trigger_slug: "SLACK_MSG", toolkit_slug: "slack", connected_account_id: "ca_slack" }, data: { text: id } });
    const withKeep = (extra: Partial<Parameters<typeof composioHandler>[0]> = {}) =>
      composioHandler({
        composio,
        secret: () => SECRET,
        mappers: { linear: linearMapper, generic: genericMapper },
        insertEvent: (e) => (stored.some((s) => s.id === e.id) ? false : (stored.push(e), true)),
        now: () => NOW,
        log: () => {},
        keep: (d) => store.composio.keepDelivery(d),
        transaction: (fn) => store.inTransaction(fn),
        ...extra,
      });

    it("keeps a delivery of a toolkit with no built-in mapper, with the ID of the event it became", async () => {
      store.composio.setAccount("slack:work", { connectionId: "ca_slack" });
      const body = slackBody("one");
      await withKeep()(request(body, sign(body)));
      const row = store.composio.samples("slack:work")[0];
      expect(row).toMatchObject({ slug: "SLACK_MSG", eventId: `composio:${fixture.headers["webhook-id"]}`, user: "slack:work" });
      expect(JSON.parse(row.payload)).toEqual({ text: "one" });
    });

    it("keeps none of a built-in toolkit's: Linear's events already say what they are", async () => {
      await withKeep()(request(RAW, sign(RAW)));
      expect(store.composio.samples("linear:proton")).toEqual([]);
    });

    it("keeps a delivery nothing mapped, with no event ID, so it can still be a sample", async () => {
      store.composio.setAccount("slack:work", { connectionId: "ca_slack" });
      const body = slackBody("two");
      const answer = await withKeep({ mappers: { linear: linearMapper } })(request(body, sign(body)));
      // The account names triggers but no generic mapper is wired here: nothing is stored.
      expect(answer).toEqual({ status: 200, text: "ignored" });
      expect(store.composio.samples("slack:work")[0].eventId).toBe("");
    });

    it("keeps a repeat of an event with no event ID, so the first delivery stays the event's", async () => {
      store.composio.setAccount("slack:work", { connectionId: "ca_slack" });
      const body = slackBody("three");
      await withKeep()(request(body, sign(body, { id: "msg_a" })));
      // The same event again under another webhook ID: the generic mapper keys on the delivery, so it is a new event; use a mapper keyed on the payload instead.
      const keyed = withKeep({ mappers: { generic: (a, s, d, w, r) => ({ ...genericMapper(a, s, d, w, r)!, event: { ...genericMapper(a, s, d, w, r)!.event, id: "slack:work:same" } }) } });
      await keyed(request(body, sign(body, { id: "msg_b" })));
      await keyed(request(body, sign(body, { id: "msg_c" })));
      expect(store.composio.delivery("msg_b")!.eventId).toBe("slack:work:same");
      expect(store.composio.delivery("msg_c")!.eventId).toBe("");
      expect(store.composio.deliveryByEvent("slack:work:same")!.webhookId).toBe("msg_b");
    });

    it("stores the event and the delivery together, or neither", async () => {
      store.composio.setAccount("slack:work", { connectionId: "ca_slack" });
      const body = slackBody("four");
      const failing = withKeep({
        insertEvent: () => {
          throw new Error("disk full");
        },
      });
      await expect(failing(request(body, sign(body)))).rejects.toThrow("disk full");
      expect(store.composio.samples("slack:work")).toEqual([]);
    });
  });

  it("ignores a trigger the mapper does not map", async () => {
    const handler = composioHandler({ composio, secret: () => SECRET, mappers: { linear: () => undefined }, insertEvent: () => true, now: () => NOW, log: () => {} });
    expect(await handler(request(RAW, sign(RAW)))).toEqual({ status: 200, text: "ignored" });
  });

  it("acknowledges and ignores a delivery of a type it does not use", async () => {
    const body = JSON.stringify({ ...fixture.body, type: "composio.connected_account.activated" });
    expect(await handlerFor()(request(body, sign(body)))).toEqual({ status: 200, text: "ignored" });
  });

  // The shapes Composio documents for these two deliveries: a disabled trigger's `data.id` is the trigger instance and `data.disabled_reason`
  // says why; an expired connection's `data.id` is the connection, and the metadata names only the project.
  it("hands trigger.disabled and connected_account.expired deliveries to the component, as Composio documents them, and stores no event", async () => {
    const disabled = JSON.stringify({ id: "msg_1", type: "composio.trigger.disabled", timestamp: "2026-11-19T12:00:00Z", metadata: { project_id: "pr_1" }, data: { id: "ti_9", connected_account_id: "ca_x", trigger_name: "LINEAR_PRIVATE_TEAM_ISSUE_CREATED", user_id: "linear:proton", trigger_config: {}, disabled_at: "2026-11-19T12:00:00Z", disabled_reason: "other" } });
    expect(await handlerFor()(request(disabled, sign(disabled)))).toMatchObject({ status: 200 });
    const expired = JSON.stringify({ id: "msg_2", type: "composio.connected_account.expired", timestamp: "2026-11-19T12:00:00Z", metadata: { project_id: "pr_1", org_id: "org_1" }, data: { id: fixture.body.metadata.connected_account_id, toolkit: { slug: "linear" }, status: "EXPIRED", status_reason: "expired" } });
    expect(await handlerFor()(request(expired, sign(expired)))).toMatchObject({ status: 200 });
    expect(lifecycle).toEqual(["disabled ti_9 other", `expired ${fixture.body.metadata.connected_account_id}`]);
    expect(stored).toEqual([]);
  });

  it("logs the shape of a lifecycle delivery, its type and data keys and no value", async () => {
    const logs: string[] = [];
    const expired = JSON.stringify({ id: "msg_3", type: "composio.connected_account.expired", metadata: { project_id: "pr_1" }, data: { id: "ca_x", status: "EXPIRED", status_reason: "SECRETREASON" } });
    await handlerFor(SECRET, { log: (text: string) => void logs.push(text) })(request(expired, sign(expired)));
    const text = logs.join(" | ");
    expect(text).toContain("composio.connected_account.expired (data keys: id, status, status_reason)");
    expect(text).not.toContain("SECRETREASON");
  });

  it("answers 200 even when handling a lifecycle delivery fails, so Composio does not keep retrying", async () => {
    composio.connectionExpired = async () => {
      throw new Error("boom");
    };
    const expired = JSON.stringify({ ...fixture.body, type: "composio.connected_account.expired", data: { id: "ca_x" } });
    expect(await handlerFor()(request(expired, sign(expired)))).toMatchObject({ status: 200 });
  });

  it("counts each delivery against the month's allowance", async () => {
    const meter = new Meter({ store, now: () => NOW, tellFirst: async () => {} });
    await handlerFor(SECRET, { meter })(request(RAW, sign(RAW)));
    expect(meter.usage().events.own).toBe(1);
  });
});
