import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setupTools } from "../src/improvements/setup-tools.js";
import { Store } from "../src/store.js";
import { FakeFolders } from "./helpers/folders.js";
import { acme, makeDirs, refusalOf, scriptedProvider, setupHarness, type SetupHarness } from "./helpers/setup.js";

const THING = "composio:acme:main:ACME_THING_CREATED";
const OTHER = "composio:acme:main:ACME_OTHER_DONE";
const off = (id: string) => ({ op: "remove", from: { family: "subscription", id } });
const on = (id: string, content: Record<string, unknown> = {}) => ({ op: "save", to: { family: "subscription", id }, content });
const TWO = [acme([{ slug: "ACME_THING_CREATED", config: {} }, { slug: "ACME_OTHER_DONE", config: {} }])];
const POLLED = [acme([{ slug: "ACME_POLL_A", config: {}, pollMinutes: 5 }, { slug: "ACME_POLL_B", config: {}, pollMinutes: 5 }])];

const entry = (h: SetupHarness) => h.config.current.sources.composio[0]!;
const slugs = (h: SetupHarness) => [...h.api.triggers.values()].map((t) => t.slug).sort();
const choose = async (h: SetupHarness, scope: "clot" | "all" = "clot") => h.choose(h.latestCard("graphite").id, scope);
const propose = (h: SetupHarness, intent: unknown, topic = "events") => h.propose("graphite", intent, { topic });

describe("what can be changed", () => {
  it("points at the connection for a service that is not signed in, and asks for no key", async () => {
    const h = setupHarness({ accounts: TWO });
    expect(refusalOf(await propose(h, off(THING)))).toContain("connect it in Settings, Integrations");
  });

  it("offers only the choice that is true of the account", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    expect(refusalOf(await h.propose("home", off(THING)))).toContain("only it can suggest");
    await propose(h, off(THING));
    const view = h.view(h.latestCard("graphite").id).proposal!;
    expect(view.choices.map((c) => c.label)).toEqual(["Only this Clot"]);
    expect(view.choices[0]!.consequence).toContain("They reach graphite");
    const shared = setupHarness({ accounts: [acme(undefined, { clot: undefined, shared: true })] });
    await shared.connect();
    await shared.propose("home", off(THING), { topic: "events" });
    const choices = shared.view(shared.latestCard().id).proposal!.choices;
    expect(choices.map((c) => c.label)).toEqual(["Shared account"]);
    expect(choices[0]!.consequence).toContain("your routing rules");
  });

  it("refuses an unknown setting, an interval on a webhook, a built-in toolkit and an unlisted trigger", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    expect(refusalOf(await propose(h, on(THING, { settings: { nope: 1 } })))).toContain("not a setting");
    expect(refusalOf(await propose(h, on(THING, { pollMinutes: 5 })))).toContain("by webhook");
    expect(refusalOf(await propose(h, off("composio:linear:x:LINEAR_ISSUE_ADDED")))).toContain("no subscription");
    const calendar = setupHarness({ accounts: [{ toolkit: "googlecalendar", account: "work", clot: "graphite" }] });
    await calendar.connect();
    expect(refusalOf(await propose(calendar, on("composio:googlecalendar:work:GOOGLECALENDAR_EVENT", {})))).not.toBe("");
    expect(calendar.cards("graphite")).toEqual([]);
  });

  it("refuses an interval that costs past the month's allowance, or that cannot be read back", async () => {
    const h = setupHarness({ accounts: POLLED });
    await h.connect();
    expect(refusalOf(await propose(h, on("composio:acme:main:ACME_POLL_A", { pollMinutes: 1 })))).toContain("over the limit");
    expect(h.cards("graphite")).toEqual([]);
    const blind = setupHarness({ accounts: POLLED });
    blind.api.reportsInterval = false;
    await blind.connect();
    expect(refusalOf(await propose(blind, on("composio:acme:main:ACME_POLL_A", { pollMinutes: 60 })))).toContain("could not be verified");
    expect(blind.cards("graphite")).toEqual([]);
  });
});

describe("a change to one trigger", () => {
  it("adds one, keeping the sibling, and succeeds only once the provider holds it", async () => {
    const h = setupHarness({ accounts: [acme()] });
    await h.connect();
    h.api.failNext.set("upsertTrigger", new Error("down"));
    await propose(h, on(OTHER));
    await choose(h);
    expect(h.proposal(1)).toMatchObject({ decision: "approved", effect: "applying" });
    expect(h.service.pendingDeliveries("graphite")).toEqual([]);
    await h.service.resume();
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
    // The Clot is told once the provider's own listing holds it, and says so.
    expect(h.service.pendingDeliveries("graphite").map((d) => d.text).join()).toContain("The service lists it now, enabled, as approved.");
    expect(slugs(h)).toEqual(["ACME_OTHER_DONE", "ACME_THING_CREATED"]);
    expect(entry(h).triggers.map((t) => t.slug)).toEqual(["ACME_THING_CREATED", "ACME_OTHER_DONE"]);
  });

  it("cuts delivery at the commit, keeps the deletion meant until it is seen done, and deletes once", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    const gone = [...h.api.triggers.values()].find((t) => t.slug === "ACME_THING_CREATED")!.id;
    h.api.failNext.set("deleteTrigger", new Error("timed out"));
    await propose(h, off(THING));
    await choose(h);
    expect(h.composio.isCut("acme:main", "ACME_THING_CREATED", gone)).toBe(true);
    expect(h.composio.isCut("acme:main", "ACME_OTHER_DONE", "other")).toBe(false);
    expect(h.proposal(1)).toMatchObject({ effect: "applying" });
    expect(entry(h).triggers.map((t) => t.slug)).toEqual(["ACME_OTHER_DONE"]);
    await h.service.resume();
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
    expect(h.service.pendingDeliveries("graphite").map((d) => d.text).join()).toContain("The service no longer lists it.");
    expect(slugs(h)).toEqual(["ACME_OTHER_DONE"]);
    expect(h.api.of("deleteTrigger").filter((c) => c.endsWith(gone))).toHaveLength(2);
    expect(entry(h).clot).toBe("graphite");
    expect(h.api.connections.size).toBe(1);
  });

  it("changes only the chosen interval", async () => {
    const h = setupHarness({ accounts: POLLED });
    await h.connect();
    await propose(h, on("composio:acme:main:ACME_POLL_A", { pollMinutes: 60 }));
    await choose(h);
    await h.service.resume();
    const byslug = Object.fromEntries([...h.api.triggers.values()].map((t) => [t.slug, t.pollMinutes]));
    expect(byslug).toEqual({ ACME_POLL_A: 60, ACME_POLL_B: 5 });
    expect(slugs(h)).toHaveLength(2);
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
  });

  it("keeps the old instance while its replacement cannot be made, through the daily check", async () => {
    const h = setupHarness({ accounts: POLLED });
    await h.connect();
    const old = [...h.api.triggers.values()].find((t) => t.slug === "ACME_POLL_A")!.id;
    const upsert = h.api.upsertTrigger.bind(h.api);
    h.api.upsertTrigger = async () => {
      throw new Error("refused");
    };
    await propose(h, on("composio:acme:main:ACME_POLL_A", { pollMinutes: 60 }));
    await choose(h);
    await h.composio.checkDaily();
    expect(h.api.triggers.has(old)).toBe(true);
    expect(h.proposal(1)).toMatchObject({ effect: "applying" });
    h.api.upsertTrigger = upsert;
    await h.service.resume();
    expect(h.api.triggers.has(old)).toBe(false);
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
  });

  it("asks anew when Settings changed the trigger meanwhile, and keeps that change", async () => {
    const h = setupHarness({ accounts: POLLED });
    await h.connect();
    await propose(h, on("composio:acme:main:ACME_POLL_A", { pollMinutes: 60 }));
    await h.config.save({ sources: { composio: [acme([{ slug: "ACME_POLL_A", config: {}, pollMinutes: 30 }, { slug: "ACME_POLL_B", config: {}, pollMinutes: 5 }])] } });
    await choose(h);
    expect(h.proposal(1)).toMatchObject({ revision: 2, decision: "pending" });
    expect(entry(h).triggers[0]!.pollMinutes).toBe(30);
  });

  it("saves nothing over a configuration file left invalid on disk", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    await propose(h, off(THING));
    fs.writeFileSync(h.dirs.file, "{ half an edit");
    await choose(h);
    expect(fs.readFileSync(h.dirs.file, "utf8")).toBe("{ half an edit");
    expect(h.proposal(1)).toMatchObject({ decision: "pending", effect: "failed" });
    expect(h.proposal(1).failure).toContain("could not be written");
    expect(slugs(h)).toHaveLength(2);
  });

  it("finishes after a restart without deleting twice or claiming success early", async () => {
    const db = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clots-sub-")), "clots.db");
    const dirs = makeDirs({ accounts: TWO });
    const api = scriptedProvider();
    const folders = new FakeFolders();
    const h = setupHarness({ db, dir: dirs, api, folders });
    await h.connect();
    await propose(h, off(THING));
    // The provider deleted it, and the answer was lost.
    const remove = api.deleteTrigger.bind(api);
    api.deleteTrigger = async (id) => {
      await remove(id);
      api.deleteTrigger = remove;
      throw new Error("timed out");
    };
    await choose(h);
    expect(h.proposal(1)).toMatchObject({ effect: "applying" });
    const again = setupHarness({ db, dir: dirs, api, folders });
    await again.connect();
    await again.service.resume();
    expect(again.proposal(1)).toMatchObject({ effect: "applied" });
    expect(slugs(again)).toEqual(["ACME_OTHER_DONE"]);
    expect((again.store as Store).getState("subscription:op:1:1:clot:0")).toBeUndefined();
  });

  it("removes a watch recipe through the rule writer", async () => {
    const h = setupHarness();
    h.watches.push({ name: "releases", every: 60, file: "graphite" });
    await h.setup.subscriptions.refresh();
    await propose(h, off("watch:releases"));
    await choose(h);
    expect(h.writes).toEqual([{ op: "remove_watch", name: "releases", was: { name: "releases", every: 60 } }]);
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
  });
});

describe("recipes, restarts and overlapping changes", () => {
  it("keeps the recipe it removed, and puts it back on undo", async () => {
    const h = setupHarness();
    h.watches.push({ name: "releases", every: 60, file: "graphite" });
    await h.setup.subscriptions.refresh();
    await propose(h, off("watch:releases"));
    await choose(h);
    await h.service.undo("graphite", { proposal: 1, evidence: h.owner("graphite", "Undo that.") });
    await new Promise((resolve) => setImmediate(resolve));
    await choose(h);
    expect(h.writes.at(-1)).toEqual({ op: "set_watch", recipe: { name: "releases", every: 60 }, was: null });
  });

  it("waits for the triggers to be read before it judges an approved change", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    await propose(h, off(THING));
    h.setup.subscriptions.hold();
    await choose(h);
    expect(h.proposal(1)).toMatchObject({ decision: "approved", effect: "applying" });
    expect(entry(h).triggers).toHaveLength(2);
    h.setup.subscriptions.open();
    await h.service.resume();
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
  });

  it("cuts delivery on the way back when the cut-off after the save was lost", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    const gone = [...h.api.triggers.values()].find((t) => t.slug === "ACME_THING_CREATED")!.id;
    await propose(h, off(THING));
    const cut = h.composio.cut.bind(h.composio);
    h.composio.cut = () => {
      h.composio.cut = cut;
      throw new Error("stopped");
    };
    await choose(h);
    // The config holds the removal and nothing cut it off: looking at it again does.
    expect(h.composio.isCut("acme:main", "ACME_THING_CREATED", gone)).toBe(true);
    await choose(h);
    await h.service.resume();
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
  });

  it("cuts delivery at start, from what was saved, before anything is asked of the service", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    const gone = [...h.api.triggers.values()].find((t) => t.slug === "ACME_THING_CREATED")!.id;
    await propose(h, off(THING));
    h.api.failNext.set("deleteTrigger", new Error("timed out"));
    await choose(h);
    expect(h.proposal(1)).toMatchObject({ effect: "applying" });
    h.store.deleteState("composio.cut.acme:main");
    const calls = h.api.of("deleteTrigger").length;
    h.setup.recut();
    expect(h.composio.isCut("acme:main", "ACME_THING_CREATED", gone)).toBe(true);
    expect(h.api.of("deleteTrigger")).toHaveLength(calls);
  });

  it("does not wait for the triggers of an account that is gone", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    h.setup.subscriptions.hold();
    h.setup.subscriptions.open();
    expect(h.setup.subscriptions.ready("composio:acme:gone:ACME_THING_CREATED")).toBe(true);
  });

  it("forgets what it kept for a save that threw before the file took it", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    await propose(h, off(THING));
    const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await choose(h);
    rename.mockRestore();
    expect(h.proposal(1)).toMatchObject({ effect: "failed" });
    expect(h.store.getState("composio.protected.acme:main")).toBeUndefined();
    expect(h.store.getState("subscription:op:1:1:clot:0")).toBeUndefined();
  });

  it("offers no change to a recipe that stands in front of another of its name", async () => {
    const h = setupHarness();
    h.watches.push({ name: "releases", every: 60, file: "graphite" });
    h.shadowed.add("releases");
    await h.setup.subscriptions.refresh();
    expect(refusalOf(await propose(h, off("watch:releases")))).toContain("would take over");
  });

  it("lets go of one trigger's predecessors without letting go of another's", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    h.composio.protect("acme:main", "A", ["a1"]);
    h.composio.protect("acme:main", "B", ["b1"]);
    h.composio.release("acme:main", "A");
    expect(JSON.parse(h.store.getState("composio.protected.acme:main")!)).toEqual({ B: ["b1"] });
  });
});

describe("late and changed", () => {
  it("asks anew when the account was connected anew since the card", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    await propose(h, off(THING));
    h.store.composio.setAccount("acme:main", { connectionId: "another" });
    await choose(h);
    expect(h.proposal(1)).toMatchObject({ revision: 2, decision: "pending" });
    expect(entry(h).triggers).toHaveLength(2);
  });

  it("stops a job that was planned before the change, so it does not put the removed trigger back", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const state = h.api.triggerState.bind(h.api);
    h.api.triggerState = async (id) => {
      await held;
      h.api.disabled.add(id);
      return state(id);
    };
    const daily = h.composio.checkDaily();
    await propose(h, off(THING));
    const answered = choose(h);
    // The change is saved while the old job still waits on the provider.
    await vi.waitFor(() => expect(entry(h).triggers).toHaveLength(1));
    release();
    h.api.triggerState = state;
    await Promise.all([daily, answered]);
    await h.service.resume();
    expect(slugs(h)).toEqual(["ACME_OTHER_DONE"]);
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
  });

  it("finishes an approval a restart caught before the configuration was saved", async () => {
    const h = setupHarness({ accounts: TWO });
    await h.connect();
    await propose(h, off(THING));
    h.store.improvements.approve({ id: 1, revision: 1 }, "clot", 1);
    await h.service.reconcile("graphite");
    await h.service.resume();
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
    expect(slugs(h)).toEqual(["ACME_OTHER_DONE"]);
  });
});

describe("the catalog", () => {
  it("is read again by an ordinary turn asking about subscriptions, and never by a review", async () => {
    const h = setupHarness({ accounts: TWO });
    for (const a of h.composio.accounts()) await h.composio.reconcileAccount(a);
    const reads = () => h.api.of("toolkitTriggers").length;
    await h.setup.inspector.inspect("graphite", { what: "list", family: "subscription" });
    expect(reads()).toBe(0);
    const tools = setupTools({ improvements: h.service, inspector: h.setup.inspector }, { clot: "graphite", kind: "chat", outsider: false } as never);
    expect(await tools.setupInspect({ what: "list", family: "subscription" })).toContain("ACME_POLL_A");
    expect(reads()).toBe(1);
  });
});
