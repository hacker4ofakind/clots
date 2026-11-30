import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BrowserControl } from "../src/browser/control.js";
import { BrowserStore } from "../src/browser/store.js";
import type { TeachContainer } from "../src/browser/teach/container.js";
import type { RawEvent } from "../src/browser/teach/recording.js";
import { LOST_TEXT, NOTHING_RECORDED, Teach, cardOf } from "../src/browser/teach/service.js";
import { SkillStore } from "../src/browser/teach/skills.js";

const SKILL = `---\nname: Book a table\ndescription: Books a table at a restaurant.\n---\n# Book a table\n1. Open the site.\n`;
const clock = { now: () => 0, setTimeout: () => 0, clearTimeout: () => undefined };

const click = (name: string, at: number, o: Partial<Extract<RawEvent, { t: "click" }>> = {}): RawEvent => ({ t: "click", role: "button", name, text: name, url: "https://r.test/", title: "R", pageX: 5, pageY: 5, editable: false, at, ...o });

let root: string;
let skills: SkillStore;
let store: BrowserStore;
let control: BrowserControl;
let emitter: EventEmitter;
let owners: Record<string, string>;
let shownTabs: string[];
let written: { clot: string; id: string; files: Map<string, Buffer> }[];
let skillFolder: { files: Map<string, Buffer> } | { problem: string };
let removed: string[];
let events: RawEvent[];
let crops: Map<number, Buffer>;
let started: { clot: string; id: string; title: string; brief: string }[];
let startOk: { started: boolean; text: string };
let cards: ReturnType<typeof cardOf>[];
let posted: string[];
let workerStatus: string | undefined;
let n: number;
let teach: Teach;
let recorderStops: number;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "teach-"));
  skills = new SkillStore(root);
  store = new BrowserStore(new Database(":memory:"));
  emitter = new EventEmitter();
  owners = { t1: "main" };
  shownTabs = [];
  written = [];
  removed = [];
  skillFolder = { files: new Map([["SKILL.md", Buffer.from(SKILL)]]) };
  events = [click("Reserve", 100)];
  crops = new Map([[0, Buffer.from("png")]]);
  started = [];
  startOk = { started: true, text: "Started" };
  cards = [];
  posted = [];
  workerStatus = "running";
  n = 0;
  recorderStops = 0;
  const manager = {
    on: (event: string, fn: (...a: unknown[]) => void) => (emitter.on(event, fn), () => emitter.off(event, fn)),
    pages: () => Object.entries(owners).map(([id, owner]) => ({ id, owner, ownerLabel: owner, page: {} as never })),
    tabOwner: (_c: string, id: string) => owners[id],
    show: async (_c: string, id: string) => (shownTabs.push(id), true),
    shownTab: () => "t1",
    start: async () => undefined,
    page: async () => ({}) as never,
    notify: () => undefined,
    hold: () => undefined,
    release: () => undefined,
  };
  let teachRef: Teach | undefined;
  const rows = new Map<string, string>();
  control = new BrowserControl({
    clock,
    manager: { ...manager, touch: () => undefined },
    store: { getControl: (c) => rows.get(c), setControl: (c, s) => void (s === undefined ? rows.delete(c) : rows.set(c, s)), controlRows: () => [...rows].map(([clot, state]) => ({ clot, state })) },
    resume: () => undefined,
    onRelease: (clot) => teachRef?.released(clot),
    log: () => undefined,
  });
  const container: TeachContainer = {
    writeRecording: async (clot, id, files) => void written.push({ clot, id, files }),
    readSkill: async () => skillFolder,
    remove: async (_c, id) => void removed.push(id),
  };
  teach = teachRef = new Teach({
    store,
    manager: manager as never,
    control,
    workers: {
      startTeach: async (clot, a) => (started.push({ clot, ...a }), startOk),
      stop: async () => "stopped",
      statusOf: () => workerStatus,
    },
    skills,
    scopeOf: (c) => skills.scopeOfClot(c),
    container,
    recorder: () => ({ start: async () => undefined, stop: async () => (recorderStops++, { events, crops }) }),
    post: async (_c, id) => void posted.push(id),
    emit: (_c, card) => void cards.push(card),
    newId: () => `id-${String(++n).padStart(8, "0")}`,
    now: () => 1000,
  });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const record = async (scope: "clot" | "all" = "clot") => {
  const r = await teach.start("Graphite", scope);
  if (!r.ok) throw new Error(r.reason);
  await teach.stop("Graphite");
  await new Promise((resolve) => setTimeout(resolve, 5));
  return r.id;
};
const ready = async (scope: "clot" | "all" = "clot") => {
  const id = await record(scope);
  await teach.report(store.getTeach(id)!.workerId!, { ok: true, text: "done" });
  return id;
};

describe("starting and stopping a recording", () => {
  it("gives the user control as Teach, posts the card, and shows Recording state", async () => {
    const r = await teach.start("Graphite", "clot");
    expect(r.ok).toBe(true);
    expect(control.view("Graphite")).toEqual({ mode: "user", via: "teach" });
    expect(posted).toHaveLength(1);
    expect(teach.recording("Graphite")).toEqual({ startedAt: 1000 });
    expect(store.getTeach((r as { id: string }).id)).toMatchObject({ status: "recording", scope: "clot" });
  });

  it("refuses a second recording, and one while an intervention is open", async () => {
    await teach.start("Graphite", "clot");
    expect(await teach.start("Graphite", "clot")).toMatchObject({ ok: false });
    control.openIntervention("Other", { caller: { kind: "main" }, tabId: "t1", instruction: "log in" });
    expect(await teach.start("Other", "clot")).toMatchObject({ ok: false });
  });

  it("Stop gives control back, writes the steps and crops into the container, and starts the writer with a dry run on its row", async () => {
    const id = await record();
    expect(control.isUser("Graphite")).toBe(false);
    expect(recorderStops).toBe(1);
    const w = written[0]!;
    expect([...w.files.keys()].sort()).toEqual(["01.png", "steps.json"]);
    expect(JSON.parse(w.files.get("steps.json")!.toString())).toEqual([expect.objectContaining({ n: 1, kind: "click", name: "Reserve", crop: "01.png" })]);
    const row = store.getTeach(id)!;
    expect(row).toMatchObject({ status: "writing", steps: 1 });
    expect(started).toEqual([expect.objectContaining({ id: row.workerId, clot: "Graphite" })]);
    expect(started[0]!.brief).toContain(`~/teach/${id}/recording/steps.json`);
    expect(started[0]!.brief).toContain(`~/teach/${id}/skill/`);
    // The writer is a Teach worker from the moment it exists: its first turn is a dry run.
    expect(teach.owns(row.workerId!)).toBe(true);
  });

  it("an end of control other than Stop (the live view closed) ends the recording the same way", async () => {
    const r = (await teach.start("Graphite", "all")) as { id: string };
    control.paneClosed("Graphite");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(store.getTeach(r.id)!.status).toBe("writing");
  });

  it("a recording with nothing in it fails with a reason and starts no worker", async () => {
    events = [];
    const id = await record();
    expect(store.getTeach(id)).toMatchObject({ status: "failed", problem: NOTHING_RECORDED });
    expect(started).toHaveLength(0);
  });

  it("a writer that could not start fails the card with the reason", async () => {
    startOk = { started: false, text: "Not started: its worktree is gone" };
    const id = await record();
    expect(cardOf(store.getTeach(id)!)).toMatchObject({ status: "failed" });
    expect(store.getTeach(id)!.problem).toContain("its worktree is gone");
  });
});

describe("the writer's report", () => {
  it("fills the card with the skill's name, summary and the actual SKILL.md", async () => {
    const id = await ready();
    expect(cardOf(store.getTeach(id)!)).toEqual({ id, clot: "Graphite", scope: "clot", status: "ready", skillName: "book-a-table", summary: "Books a table at a restaurant.", skillMd: SKILL, report: "done", steps: 1 });
    expect(cards.at(-1)!.status).toBe("ready");
  });

  it("a folder with no SKILL.md leaves the card ready with the reason, and Save is refused with it", async () => {
    skillFolder = { files: new Map([["notes.md", Buffer.from("x")]]) };
    const id = await ready();
    expect(store.getTeach(id)!.problem).toMatch(/SKILL\.md/);
    const r = await teach.save(id);
    expect(r).toMatchObject({ ok: false });
    expect((r as { reason: string }).reason).toMatch(/SKILL\.md/);
    expect(skills.list("graphite")).toEqual([]);
    expect(store.getTeach(id)!.status).toBe("ready");
  });

  it("a folder over 200 KB is refused on Save with the reason on the card", async () => {
    skillFolder = { files: new Map([["SKILL.md", Buffer.from(SKILL)], ["big.md", Buffer.alloc(210 * 1024, "a")]]) };
    const id = await ready();
    const r = await teach.save(id);
    expect(r).toMatchObject({ ok: false });
    expect(cardOf(store.getTeach(id)!).problem).toMatch(/200 KB/);
  });

  it("a failed writer fails the card", async () => {
    const id = await record();
    await teach.report(store.getTeach(id)!.workerId!, { ok: false, text: "ran past 90 minutes" });
    expect(store.getTeach(id)).toMatchObject({ status: "failed" });
    expect(store.getTeach(id)!.problem).toContain("90 minutes");
  });

  it("a report for a worker that is not a Teach writer is ignored", async () => {
    await teach.report("someone-else", { ok: true, text: "x" });
    expect(cards).toHaveLength(0);
  });
});

describe("Save, Discard and Redo", () => {
  it("Save for this Clot stores the skill in that Clot's scope only, once", async () => {
    const id = await ready("clot");
    expect(await teach.save(id)).toEqual({ ok: true, name: "book-a-table" });
    expect(skills.list("graphite").map((s) => s.name)).toEqual(["book-a-table"]);
    expect(skills.list("all")).toEqual([]);
    expect(store.getTeach(id)!.status).toBe("saved");
    expect(await teach.save(id)).toMatchObject({ ok: false });
    expect(removed).toContain(id);
  });

  it("Save for all Clots stores it in all/ with no question asked", async () => {
    const id = await ready("all");
    expect(await teach.save(id)).toMatchObject({ ok: true });
    expect(skills.list("all").map((s) => s.name)).toEqual(["book-a-table"]);
    expect(skills.list("graphite")).toEqual([]);
  });

  it("two clicks at once save once", async () => {
    const id = await ready();
    const [a, b] = await Promise.all([teach.save(id), teach.save(id)]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(skills.list("graphite")).toHaveLength(1);
  });

  it("Save and Discard at once: one wins, the other is told why", async () => {
    const id = await ready();
    const [s, d] = await Promise.all([teach.save(id), teach.discard(id)]);
    expect(s.ok !== d.ok).toBe(true);
    expect(["saved", "discarded"]).toContain(store.getTeach(id)!.status);
  });

  it("a name already taken in that scope is refused with the reason", async () => {
    skills.save("graphite", "book-a-table", new Map([["SKILL.md", Buffer.from(SKILL)]]));
    const id = await ready();
    const r = await teach.save(id);
    expect((r as { reason: string }).reason).toMatch(/already exists/);
    expect(store.getTeach(id)!.status).toBe("ready");
  });

  it("Discard ends the card and deletes the recording's files; Save after that is refused", async () => {
    const id = await ready();
    expect(await teach.discard(id)).toEqual({ ok: true });
    expect(removed).toContain(id);
    expect(await teach.save(id)).toMatchObject({ ok: false });
    expect(skills.list("graphite")).toEqual([]);
  });

  it("Redo sets the card aside and starts a new recording for the same Clot and scope", async () => {
    const id = await ready("all");
    const r = await teach.redo(id);
    expect(r).toMatchObject({ ok: true });
    expect(store.getTeach(id)!.status).toBe("redone");
    const next = store.getTeach((r as { id: string }).id)!;
    expect(next).toMatchObject({ status: "recording", scope: "all", clot: "Graphite" });
    expect(control.view("Graphite")).toMatchObject({ via: "teach" });
  });

  it("a Redo that cannot start puts the card back", async () => {
    const id = await ready();
    control.openIntervention("Graphite", { caller: { kind: "main" }, tabId: "t1", instruction: "x" });
    const r = await teach.redo(id);
    expect(r).toMatchObject({ ok: false });
    expect(store.getTeach(id)!.status).toBe("ready");
  });
});

describe("the dry run's tab and a restart", () => {
  it("shows the writer's first tab once, and no other tab", async () => {
    const id = await record();
    const worker = store.getTeach(id)!.workerId!;
    owners.w1 = worker;
    emitter.emit("tabOpened", { clot: "Graphite", tabId: "w1", page: {} });
    owners.w2 = worker;
    emitter.emit("tabOpened", { clot: "Graphite", tabId: "w2", page: {} });
    owners.m2 = "main";
    emitter.emit("tabOpened", { clot: "Graphite", tabId: "m2", page: {} });
    owners.other = "some-other-worker";
    emitter.emit("tabOpened", { clot: "Graphite", tabId: "other", page: {} });
    expect(shownTabs).toEqual(["w1"]);
  });

  it("a recording lost to a restart says so on its card and gives control back", async () => {
    const r = (await teach.start("Graphite", "clot")) as { id: string };
    // A new daemon: the rows remain, the recorder does not.
    const again = new Teach({ ...(teach as unknown as { d: ConstructorParameters<typeof Teach>[0] }).d });
    again.recover();
    expect(cardOf(store.getTeach(r.id)!)).toMatchObject({ status: "lost", problem: LOST_TEXT });
    expect(control.isUser("Graphite")).toBe(false);
  });

  it("a card whose writer is gone fails; one whose writer still runs waits", async () => {
    const id = await record();
    workerStatus = "running";
    teach.recover();
    expect(store.getTeach(id)!.status).toBe("writing");
    workerStatus = "closed";
    teach.recover();
    expect(store.getTeach(id)!.status).toBe("failed");
  });

  it("a stopped writer fails its card", async () => {
    const id = await record();
    teach.workerStopped(store.getTeach(id)!.workerId!);
    expect(store.getTeach(id)!.status).toBe("failed");
  });
});
