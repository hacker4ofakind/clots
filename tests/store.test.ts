import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/store.js";

let store: Store;
beforeEach(() => {
  store = new Store(":memory:");
  store.upsertClot("graphite");
});

describe("Store", () => {
  it("creates a clot, not paused", () => {
    expect(store.getClot("graphite")).toEqual({ name: "graphite", pausedUntil: null });
  });

  it("keeps one active session per clot", () => {
    store.createSession({ id: "s1", clot: "graphite", seed: null });
    store.createSession({ id: "s2", clot: "graphite", seed: "recap" });
    expect(store.activeSession("graphite")).toMatchObject({ id: "s2", seed: "recap", started: false });
  });

  it("rejects a duplicate inbox id", () => {
    const msg = { id: "m1", clot: "graphite", text: "hi", receivedAt: 1 };
    expect(store.enqueue(msg)).toBe(true);
    expect(store.enqueue(msg)).toBe(false);
  });

  it("returns pending messages in arrival order", () => {
    store.enqueue({ id: "m1", clot: "graphite", text: "first", receivedAt: 1 });
    store.enqueue({ id: "m2", clot: "graphite", text: "second", receivedAt: 2 });
    expect(store.nextPending("graphite")?.text).toBe("first");
    store.setInboxStatus("m1", "running");
    expect(store.nextPending("graphite")?.text).toBe("second");
  });

  it("requeues running messages after a crash", () => {
    store.enqueue({ id: "m1", clot: "graphite", text: "first", receivedAt: 1 });
    store.setInboxStatus("m1", "running");
    expect(store.requeueRunning("graphite")).toBe(1);
    expect(store.nextPending("graphite")?.id).toBe("m1");
  });

  it("records why a session was started", () => {
    store.createSession({ id: "s1", clot: "graphite", seed: null });
    expect(store.activeSession("graphite")!.seedReason).toBe("context");
    store.createSession({ id: "s2", clot: "graphite", seed: "recap", seedReason: "user" });
    expect(store.activeSession("graphite")!.seedReason).toBe("user");
  });

  it("hands out a one-off effort override exactly once", () => {
    expect(store.takeNextEffort("graphite")).toBeNull();
    store.setNextEffort("graphite", "medium");
    expect(store.takeNextEffort("graphite")).toBe("medium");
    expect(store.takeNextEffort("graphite")).toBeNull();
  });

  it("reads a stored one-off effort that is no longer allowed as none", () => {
    store.setNextEffort("graphite", "high" as never);
    expect(store.nextEffort("graphite")).toBeNull();
  });

  it("shows a one-off effort override without using it up", () => {
    store.setNextEffort("graphite", "low");
    expect(store.nextEffort("graphite")).toBe("low");
    expect(store.nextEffort("graphite")).toBe("low");
  });

  it("drops a session's seed", () => {
    store.createSession({ id: "s1", clot: "graphite", seed: "recap" });
    store.clearSeed("s1");
    expect(store.activeSession("graphite")!.seed).toBeNull();
  });

  it("clears the tail", () => {
    store.appendTail("graphite", "user", "old");
    store.clearTail("graphite");
    expect(store.tail("graphite", 4)).toEqual([]);
  });

  it("remembers what a cut-off turn was for, and forgets it when the session carries on", () => {
    store.upsertClot("kinds");
    store.createSession({ id: "k1", clot: "kinds", seed: null });
    expect(store.activeSession("kinds")).toMatchObject({ interrupted: false, interruptedKind: "message" });
    store.setInterrupted("k1", true, "event");
    expect(store.activeSession("kinds")).toMatchObject({ interrupted: true, interruptedKind: "event" });
    store.setInterrupted("k1", false);
    expect(store.activeSession("kinds")).toMatchObject({ interrupted: false, interruptedKind: "message" });
  });

  it("marks inbox rows as messages unless told they are events", () => {
    store.enqueue({ id: "m1", clot: "graphite", text: "hi", receivedAt: 1 });
    store.enqueue({ id: "event:d-1", clot: "graphite", text: "<event>", receivedAt: 2, kind: "event" });
    expect(store.nextPending("graphite")!.kind).toBe("message");
    store.setInboxStatus("m1", "done");
    expect(store.nextPending("graphite")!.kind).toBe("event");
  });

  describe("events", () => {
    const event = {
      id: "d-1",
      source: "github" as const,
      kind: "issue_opened" as const,
      account: "github", place: "octo/widgets",
      actor: "someone",
      title: "Issue #7 opened: Login fails",
      body: "Steps...",
      url: "https://github.com/octo/widgets/issues/7",
      ref: "7",
      subject: "issue:7",
      automated: false,
      outsider: false,
      receivedAt: 1000,
    };

    it("stores an event once and gives it back unchanged", () => {
      expect(store.insertEvent(event)).toBe(true);
      expect(store.insertEvent(event)).toBe(false);
      expect(store.getEvent("d-1")).toEqual({ ...event, clot: null, status: "received", note: null, triageMessage: null, urgent: false });
      expect(store.getEvent("missing")).toBeUndefined();
    });

    it("changes an event's title", () => {
      store.insertEvent(event);
      store.setEventTitle("d-1", "Page created in Notion: \"Export\"");
      expect(store.getEvent("d-1")!.title).toBe('Page created in Notion: "Export"');
    });

    it("fills the place of events stored before it existed from their repository", () => {
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clots-store-")), "old.db");
      const old = new Database(file);
      old.exec("CREATE TABLE events (id TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, repo TEXT NOT NULL, actor TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT NOT NULL, ref TEXT NOT NULL, received_at INTEGER NOT NULL, clot TEXT, status TEXT NOT NULL DEFAULT 'received', note TEXT, triage_message TEXT, urgent INTEGER NOT NULL DEFAULT 0)");
      old.prepare("INSERT INTO events (id, source, kind, repo, actor, title, body, url, ref, received_at) VALUES ('d-9', 'github', 'comment', 'octo/widgets', 'a', 't', '', 'u', '7', 1)").run();
      old.close();
      expect(new Store(file).getEvent("d-9")).toMatchObject({ account: "github", place: "octo/widgets" });
    });

    it("records the Clot, the triage answer and the status with its reason", () => {
      store.insertEvent(event);
      store.setEventClot("d-1", "graphite");
      store.recordTriage("d-1", "Login fails. Looking into it.", true);
      store.setEventStatus("d-1", "dropped", "declined by the user");
      expect(store.getEvent("d-1")).toMatchObject({ clot: "graphite", triageMessage: "Login fails. Looking into it.", urgent: true, status: "dropped", note: "declined by the user" });
      store.setEventStatus("d-1", "queued");
      expect(store.getEvent("d-1")).toMatchObject({ status: "queued", note: null });
    });

    it("replaces an event's body, and keeps what it is about and whether a machine made it", () => {
      store.insertEvent({ ...event, subject: "pr:14", automated: true });
      store.setEventBody("d-1", "Steps...\n\nInline comments:\n- a.ts:3: rename");
      store.setEventStatus("d-1", "held");
      expect(store.getEvent("d-1")).toMatchObject({ body: "Steps...\n\nInline comments:\n- a.ts:3: rename", subject: "pr:14", automated: true, status: "held" });
    });

    it("remembers that an event's body was added to, whatever the body says", () => {
      store.insertEvent({ ...event, body: "See the Inline comments: they explain it." });
      expect(store.isEnriched("d-1")).toBe(false);
      store.setEventBody("d-1", "See the Inline comments: they explain it.");
      expect(store.isEnriched("d-1")).toBe(true);
      expect(store.isEnriched("missing")).toBe(false);
    });

    it("records the release of a held group in one step", () => {
      for (const id of ["d-1", "d-2", "d-3"]) {
        store.insertEvent({ ...event, id });
        store.setEventStatus(id, "held");
      }
      store.recordRelease({ event: { ...event, id: "batch:d-1", kind: "batch" }, clot: "graphite", isNew: true, absorbed: ["d-1", "d-2"] });
      expect(store.getEvent("batch:d-1")).toMatchObject({ status: "received", clot: "graphite" });
      expect(store.eventsWithStatus("merged").map((e) => [e.id, e.note])).toEqual([
        ["d-1", "into batch:d-1"],
        ["d-2", "into batch:d-1"],
      ]);

      store.recordRelease({ event: store.getEvent("d-3")!, clot: "graphite", isNew: false, absorbed: [] });
      expect(store.getEvent("d-3")!.status).toBe("received");
      expect(store.eventsWithStatus("held")).toEqual([]);
    });

    it("lists events by status, oldest first", () => {
      store.insertEvent(event);
      store.insertEvent({ ...event, id: "d-2" });
      store.insertEvent({ ...event, id: "d-3" });
      store.setEventStatus("d-2", "queued");
      expect(store.eventsWithStatus("received").map((e) => e.id)).toEqual(["d-1", "d-3"]);
    });

    it("on opening an older database, runs an event a question was open on again, and drops one fed into a turn", async () => {
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clots-store-")), "clots.db");
      const old = new Store(file);
      old.insertEvent(event);
      old.insertEvent({ ...event, id: "d-2" });
      old.close();
      const raw = new Database(file);
      raw.prepare("UPDATE events SET status = 'asking' WHERE id = 'd-1'").run();
      raw.prepare("UPDATE events SET status = 'steered' WHERE id = 'd-2'").run();
      raw.close();

      const reopened = new Store(file);
      expect(reopened.getEvent("d-1")!.status).toBe("received");
      expect(reopened.getEvent("d-2")).toMatchObject({ status: "dropped", note: "fed into a turn" });
      reopened.close();
    });
  });

  it("returns the last n tail messages, oldest first", () => {
    for (const n of [1, 2, 3, 4, 5]) store.appendTail("graphite", n % 2 ? "user" : "clot", `t${n}`);
    expect(store.tail("graphite", 4).map((m) => m.text)).toEqual(["t2", "t3", "t4", "t5"]);
  });

  describe("state", () => {
    it("keeps values by key, lists them by prefix, and forgets them", () => {
      store.setState("imap:gmail:Clots", '{"uid":5}');
      store.setState("imap:gmail:Work", '{"uid":9}');
      store.setState("oauth:notion:tokens", "{}");
      store.setState("imap:gmail:Clots", '{"uid":6}');
      expect(store.getState("imap:gmail:Clots")).toBe('{"uid":6}');
      expect(store.statesWithPrefix("imap:gmail:").map((s) => s.key)).toEqual(["imap:gmail:Clots", "imap:gmail:Work"]);
      store.deleteState("imap:gmail:Work");
      expect(store.getState("imap:gmail:Work")).toBeUndefined();
    });
  });
});

describe("Store, stage 2b", () => {
  const ask = (clot: string, dedupe: string) => ({ kind: "rule", clot, payload: { x: 1 }, summary: "s", openedAt: 0, deadline: null, dedupe, outsider: false });

  it("keeps asks until they are closed, closes each exactly once, and never reuses an ID", () => {
    const store = new Store(":memory:");
    const first = store.createAsk(ask("graphite", "ch-1"));
    store.createAsk(ask("graphite", "ch-2"));
    store.createAsk(ask("other", "ch-3"));
    expect(store.openAsks("graphite").map((a) => a.dedupe)).toEqual(["ch-1", "ch-2"]);
    expect(store.openAsks().map((a) => a.dedupe)).toEqual(["ch-1", "ch-2", "ch-3"]);
    expect(store.askById(first)).toMatchObject({ id: first, clot: "graphite", payload: { x: 1 }, state: "open" });
    expect(store.moveAsk(first, "busy", "open")).toBe(false);
    expect(store.moveAsk(first, "open", "busy")).toBe(true);
    expect(store.moveAsk(first, "busy", "open")).toBe(true);
    expect(store.closeAsk(first, "graphite", null, { onlyOpen: true })).toBe(true);
    expect(store.closeAsk(first, "graphite", null)).toBe(false);
    expect(store.askById(first)).toBeUndefined();
    const last = store.openAsks().at(-1)!.id;
    store.closeAsk(last, "other", null);
    expect(store.createAsk(ask("other", "ch-4"))).toBeGreaterThan(last);
  });

  it("keeps notes in order and clears them up to a point", () => {
    const store = new Store(":memory:");
    store.addNote("graphite", "first");
    store.addNote("graphite", "second");
    store.addNote("other", "theirs");
    const notes = store.notes("graphite");
    expect(notes.map((n) => n.text)).toEqual(["first", "second"]);
    store.addNote("graphite", "third");
    store.clearNotes("graphite", notes[1].seq);
    expect(store.notes("graphite").map((n) => n.text)).toEqual(["third"]);
    store.clearNotes("graphite");
    expect(store.notes("graphite")).toEqual([]);
    expect(store.notes("other").map((n) => n.text)).toEqual(["theirs"]);
  });

  it("gives back the latest edit that has not been undone, per Clot", () => {
    const store = new Store(":memory:");
    store.logRuleEdit({ clot: "graphite", file: "graphite", inverse: "{}", summary: "one" });
    store.logRuleEdit({ clot: "other", file: "global", inverse: "{}", summary: "theirs" });
    store.logRuleEdit({ clot: "graphite", file: "global", inverse: "{}", summary: "two" });
    const last = store.lastRuleEdit("graphite")!;
    expect(last).toMatchObject({ summary: "two", file: "global" });
    store.markRuleEditUndone(last.id);
    expect(store.lastRuleEdit("graphite")).toMatchObject({ summary: "one" });
    store.markRuleEditUndone(store.lastRuleEdit("graphite")!.id);
    expect(store.lastRuleEdit("graphite")).toBeUndefined();
  });

  it("lets a rule be sent for an event once, and again only after the claim is released", () => {
    const store = new Store(":memory:");
    expect(store.hasSend("d-1", "ack")).toBe(false);
    expect(store.claimSend("d-1", "ack")).toBe(true);
    expect(store.claimSend("d-1", "ack")).toBe(false);
    expect(store.claimSend("d-1", "other-rule")).toBe(true);
    expect(store.claimSend("d-2", "ack")).toBe(true);
    store.setSendUrl("d-1", "ack", "https://example.test/c1");
    expect(store.hasSend("d-1", "ack")).toBe(true);
    store.releaseSend("d-1", "ack");
    expect(store.claimSend("d-1", "ack")).toBe(true);
  });

  it("lists the events a batch was made from, oldest first", () => {
    const store = new Store(":memory:");
    const event = (id: string) => ({ id, source: "github" as const, kind: "comment" as const, account: "github", place: "octo/widgets", actor: "vercel[bot]", title: "t", body: "", url: "u", ref: "14", subject: "pr:14", automated: true, outsider: false, receivedAt: 0 });
    store.insertEvent(event("d-1"));
    store.insertEvent(event("d-2"));
    store.insertEvent(event("d-3"));
    store.recordRelease({ event: { ...event("batch:d-1"), kind: "batch" }, clot: "graphite", isNew: true, absorbed: ["d-1", "d-2"] });
    expect(store.eventsMergedInto("batch:d-1").map((e) => e.id)).toEqual(["d-1", "d-2"]);
    expect(store.eventsMergedInto("d-3")).toEqual([]);
  });

  it("remembers which event an inbox row and a cut-off turn belong to", () => {
    const store = new Store(":memory:");
    store.upsertClot("graphite");
    store.createSession({ id: "s1", clot: "graphite", seed: null });
    store.enqueue({ id: "event:d-1", clot: "graphite", text: "x", receivedAt: 0, kind: "event", eventId: "d-1" });
    store.enqueue({ id: "m1", clot: "graphite", text: "hi", receivedAt: 1 });
    expect(store.nextPending("graphite")).toMatchObject({ id: "event:d-1", eventId: "d-1" });
    store.setInboxStatus("event:d-1", "done");
    expect(store.nextPending("graphite")).toMatchObject({ id: "m1", eventId: null });

    store.setInterrupted("s1", true, "event", "d-1");
    expect(store.activeSession("graphite")).toMatchObject({ interrupted: true, interruptedKind: "event", interruptedEvent: "d-1" });
    store.setInterrupted("s1", false);
    expect(store.activeSession("graphite")).toMatchObject({ interrupted: false, interruptedEvent: null });
  });
});

describe("Store, global memory", () => {
  it("keeps the approved set, logs each change with what it replaced, and undoes the latest first", () => {
    const store = new Store(":memory:");
    store.applyMemoryChange("global-clot-b.md", "b1", "home");
    store.applyMemoryChange("global-clot-a.md", "a1", "shop");
    store.applyMemoryChange("global-clot-a.md", "a2", "home");
    store.applyMemoryChange("global-clot-b.md", null, "shop");
    expect([...store.approvedMemories()]).toEqual([["global-clot-a.md", "a2"]]);

    const deletion = store.lastMemoryChange()!;
    expect(deletion).toMatchObject({ file: "global-clot-b.md", oldText: "b1", newText: null, clot: "shop" });
    store.undoMemoryChange(deletion);
    const change = store.lastMemoryChange()!;
    expect(change).toMatchObject({ file: "global-clot-a.md", oldText: "a1", newText: "a2", clot: "home" });
    store.undoMemoryChange(change);
    expect([...store.approvedMemories()]).toEqual([
      ["global-clot-a.md", "a1"],
      ["global-clot-b.md", "b1"],
    ]);
    store.undoMemoryChange(store.lastMemoryChange()!);
    expect(store.lastMemoryChange()).toMatchObject({ file: "global-clot-b.md", oldText: null, newText: "b1" });
    store.undoMemoryChange(store.lastMemoryChange()!);
    expect(store.approvedMemories().size).toBe(0);
    expect(store.lastMemoryChange()).toBeUndefined();
  });

  it("remembers, for each Clot, which of its copies are still to be put back", () => {
    const store = new Store(":memory:");
    store.addMemoryRestore("home", "global-clot-b.md");
    store.addMemoryRestore("home", "global-clot-a.md");
    store.addMemoryRestore("home", "global-clot-a.md");
    store.addMemoryRestore("shop", "global-clot-a.md");
    expect(store.memoryRestores("home")).toEqual(["global-clot-a.md", "global-clot-b.md"]);
    expect(store.memoryRestores("shop")).toEqual(["global-clot-a.md"]);
    store.clearMemoryRestores("home", ["global-clot-a.md"]);
    expect(store.memoryRestores("home")).toEqual(["global-clot-b.md"]);
    expect(store.memoryRestores("shop")).toEqual(["global-clot-a.md"]);
  });

  it("keeps what a database from the days of one writer of global memories held: its copies to put back go to the home Clot, and its changes have no writer", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-store-"));
    const file = path.join(dir, "old.db");
    const old = new Database(file);
    old.exec("CREATE TABLE memory_restores (file TEXT PRIMARY KEY); INSERT INTO memory_restores (file) VALUES ('global-clot-a.md');");
    old.exec("CREATE TABLE memory_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, file TEXT NOT NULL, old_text TEXT, new_text TEXT, undone INTEGER NOT NULL DEFAULT 0); INSERT INTO memory_changes (file, old_text, new_text) VALUES ('global-clot-a.md', NULL, 'A');");
    old.close();
    const store = new Store(file, { filesDir: path.join(dir, "files"), clapboardsDir: path.join(dir, "clapboards") });
    expect(store.memoryRestores("home")).toEqual(["global-clot-a.md"]);
    expect(store.lastMemoryChange()).toMatchObject({ file: "global-clot-a.md", newText: "A", clot: null });
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("workers", () => {
  const worker = (id: string, urgent = false) =>
    store.createWorker({ id, clot: "graphite", title: `Fix ${id}`, brief: "b", model: "sonnet", effort: "high", branch: `clot/fix-${id}`, base: "main", worktree: `/workspace/worktrees/${id}`, urgent });

  it("starts an urgent worker queued later before an ordinary one queued earlier", () => {
    worker("a");
    worker("b", true);
    store.queueWorker("a");
    store.queueWorker("b");
    expect(store.nextQueuedWorker()!.id).toBe("b");
    store.setWorker("b", { status: "running" });
    expect(store.nextQueuedWorker()!.id).toBe("a");
  });

  it("returns stored messages in order, once", () => {
    worker("a");
    store.addWorkerMessage("a", "one");
    store.addWorkerMessage("a", "two");
    expect(store.hasWorkerMessages("a")).toBe(true);
    expect(store.takeWorkerMessages("a")).toEqual(["one", "two"]);
    expect(store.takeWorkerMessages("a")).toEqual([]);
  });

  it("lists queued, running and idle workers only, and finds an open one by branch", () => {
    worker("a");
    worker("b");
    worker("c");
    store.queueWorker("a");
    store.setWorker("b", { status: "idle", prUrl: "https://x/pull/1", started: true });
    store.setWorker("c", { status: "closed" });
    expect(store.listedWorkers("graphite").map((w) => w.id)).toEqual(["a", "b"]);
    expect(store.getWorker("b")).toMatchObject({ status: "idle", prUrl: "https://x/pull/1", started: true });
    expect(store.workerByBranch("graphite", "clot/fix-b")!.id).toBe("b");
    expect(store.workerByBranch("graphite", "clot/fix-c")).toBeUndefined();
  });

  it("gives back an inbox row of kind worker with its worker", () => {
    store.createSession({ id: "s1", clot: "graphite", seed: null });
    store.enqueue({ id: "worker:a:1", clot: "graphite", text: "report", receivedAt: 1, kind: "worker", workerId: "a" });
    expect(store.nextPending("graphite")).toMatchObject({ kind: "worker", workerId: "a", text: "report" });
    expect(store.enqueue({ id: "worker:a:1", clot: "graphite", text: "report", receivedAt: 1, kind: "worker", workerId: "a" })).toBe(false);
  });
});
