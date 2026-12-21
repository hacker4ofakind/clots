import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { answerRequestSchema, askSnapshotSchema } from "@clots/ui-api-schemas";
import { describe, expect, it } from "vitest";
import { MOVES_KEY, MOVING_KEY } from "../src/improvements/journal.js";
import { SHARED_LAYER } from "../src/improvements/resources.js";
import { Store } from "../src/store.js";
import { FakeFolders } from "./helpers/folders.js";
import { makeDirs, refOf, refusalOf, setupHarness, skill, type SetupHarness } from "./helpers/setup.js";

/** A move of a Clot's own memory into a shipped-format skill: destination first, then the source. */
const move = { op: "move", from: { family: "memory", id: "quotes.md" }, to: { family: "skill", id: "quotes" }, content: { files: { "SKILL.md": skill("quotes", "Prepare the quote. Keep the client exception.") } } };
const MEMORY = "---\nname: Quotes\ndescription: how quotes are made\ntype: feedback\n---\n\nPrepare the quote. Keep the client exception.\n";

function withMemory(h: SetupHarness, clot = "home") {
  (h.folders as FakeFolders).folders.set(clot, { files: new Map([["quotes.md", MEMORY]]), index: "- [Quotes](quotes.md) — how quotes are made\n" });
}
const memoryOf = (h: SetupHarness, clot = "home") => (h.folders as FakeFolders).folders.get(clot)?.files.get("quotes.md");
const bundle = (h: SetupHarness, scope: string) => (h.skills.has(scope, "quotes") ? h.skills.read(scope, "quotes").get("SKILL.md")!.toString() : undefined);

describe("one decision over several writers", () => {
  it("writes nothing until chosen, shows both sides, and makes the destination before it retires the source", async () => {
    const h = setupHarness();
    withMemory(h);
    const result = await h.propose("home", move);
    expect(refusalOf(result)).toBe("");
    expect(bundle(h, "home")).toBeUndefined();
    const view = h.view(h.latestCard().id);
    expect(askSnapshotSchema.safeParse(h.asks.snapshot(h.store.askById(h.latestCard().id)!)).success).toBe(true);
    expect(view.heading).toBe("Move “Prepare the quote”?");
    expect(view.proposal!.choices.map((c) => c.scope)).toEqual(["clot", "all"]);
    const changes = view.proposal!.choices[0]!.changes!;
    // Destination, source and the line of the index that goes with it, together.
    expect(changes.map((c) => c.where)).toEqual(["quotes/SKILL.md", "quotes.md", "MEMORY.md"]);
    const order: string[] = [];
    const save = h.skills.save.bind(h.skills);
    h.skills.save = (...args) => (order.push(memoryOf(h) === undefined ? "skill after removal" : "skill first"), save(...args));
    await h.choose(h.latestCard().id, "clot");
    expect(order).toEqual(["skill first"]);
    expect(bundle(h, "home")).toContain("Keep the client exception");
    expect(memoryOf(h)).toBeUndefined();
    expect((h.folders as FakeFolders).folders.get("home")!.index).toBe("");
    expect(h.proposal(1)).toMatchObject({ decision: "approved", effect: "applied" });
    expect(h.service.pendingDeliveries("home").map((d) => d.text)).toEqual([expect.stringContaining("in place for Home only")]);
    expect(h.service.pendingDeliveries("graphite")).toEqual([]);
  });

  it("is answered once when two answers race, and a second click changes nothing", async () => {
    const h = setupHarness();
    withMemory(h);
    await h.propose("home", move);
    const id = h.latestCard().id;
    const [a, b] = await Promise.all([h.choose(id, "clot"), h.asks.answer(id, { action: "deny", revision: 1 })]);
    expect([a.status, b.status].sort()).toEqual(["answered", "busy"]);
    expect((await h.service.decide({ id: 1, revision: 1 }, { action: "deny" })).status).toBe("gone");
  });

  it("returns the same card for the same change, refuses another on the same topic, and tells a peer nothing of it", async () => {
    const h = setupHarness();
    withMemory(h);
    withMemory(h, "graphite");
    const first = await h.propose("home", move);
    expect(refOf(await h.propose("home", move))).toEqual(refOf(first));
    expect(refusalOf(await h.propose("home", { ...move, content: { files: { "SKILL.md": skill("quotes", "Another way.") } } }))).toContain("setup_revise");
    const peer = await h.propose("graphite", move);
    expect(refusalOf(peer)).toBe("");
    expect(h.cards("home")).toHaveLength(1);
  });

  it("revises on a new card; the old answer cannot apply", async () => {
    const h = setupHarness();
    withMemory(h);
    await h.propose("home", move);
    const old = h.latestCard().id;
    const next = await h.service.submitSetup("home", { topic: "quote-prep", title: "Prepare the quote", reason: "r", evidence: [], evidenceSummary: "e", recommend: "clot", whyScope: "w", intent: { ...move, content: { files: { "SKILL.md": skill("quotes", "Prepare it. Keep the exception.") } } } }, undefined, { id: 1 });
    expect(refOf(next)).toEqual({ id: 1, revision: 2 });
    expect((await h.asks.answer(old, { action: "apply", scope: "clot", revision: 1 })).status).not.toBe("answered");
    expect(bundle(h, "home")).toBeUndefined();
  });

  it("denies without a change, lets go of nothing it did not take, and stays denied until new evidence", async () => {
    const h = setupHarness();
    withMemory(h);
    const evidence = [h.owner("home", "Prepare quotes as a skill."), h.owner("home", "Again: quotes are a skill.")];
    await h.propose("home", move, { evidence });
    await h.choose(h.latestCard().id, "deny");
    expect(memoryOf(h)).toBeDefined();
    expect(refusalOf(await h.propose("home", move, { evidence }))).toContain("turned this down");
    expect(refusalOf(await h.propose("home", move, { evidence: [h.owner("home", "Make quotes a skill after all.")] }))).toBe("");
  });

  it("marks the change for backups only while it is under way", async () => {
    const h = setupHarness();
    withMemory(h);
    await h.propose("home", move);
    const during: (string | undefined)[] = [];
    const write = (h.folders as FakeFolders).write.bind(h.folders);
    (h.folders as FakeFolders).write = async (clot, change) => (during.push(h.store.getState(MOVING_KEY)), write(clot, change));
    await h.choose(h.latestCard().id, "clot");
    expect(during).toEqual(["[1]"]);
    expect(h.store.getState(MOVING_KEY)).toBeUndefined();
    expect(Number(h.store.getState(MOVES_KEY))).toBe(2);
  });
});

/** A restarted daemon: the same database, configuration, skills and memory folders. */
function restartable() {
  const db = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clots-journal-")), "clots.db");
  const dirs = makeDirs();
  const folders = new FakeFolders();
  const start = () => setupHarness({ db, dir: dirs, folders });
  return { start, folders };
}

describe("recovery", () => {
  it("finishes after a stop between the destination and the source, without writing the destination twice", async () => {
    const r = restartable();
    const h = r.start();
    withMemory(h);
    await h.propose("home", move);
    r.folders.failWrite.add("home");
    await h.choose(h.latestCard().id, "clot");
    // Both are there, and the card says so and offers the same choice again.
    expect(bundle(h, "home")).toBeDefined();
    expect(memoryOf(h)).toBeDefined();
    expect(h.proposal(1)).toMatchObject({ decision: "pending", effect: "failed" });
    expect(h.proposal(1).failure).toContain("Done already: skill b:quotes of home");
    r.folders.failWrite.delete("home");
    const again = r.start();
    let writes = 0;
    const save = again.skills.save.bind(again.skills);
    again.skills.save = (...args) => (writes++, save(...args));
    await again.service.repair();
    await again.choose(again.latestCard().id, "clot");
    expect(writes).toBe(0);
    expect(memoryOf(again)).toBeUndefined();
    expect(again.proposal(1)).toMatchObject({ effect: "applied" });
  });

  it("reconciles a destination that already holds the result, and finishes an approval caught by a stop", async () => {
    const r = restartable();
    const h = r.start();
    withMemory(h);
    await h.propose("home", move);
    h.store.improvements.approve({ id: 1, revision: 1 }, "clot", 1);
    // The same result, made by someone else meanwhile.
    h.skills.save("home", "quotes", new Map([["SKILL.md", Buffer.from(move.content.files["SKILL.md"])]]), { mode: "setup" });
    const again = r.start();
    await again.service.reconcile("home");
    expect(again.proposal(1)).toMatchObject({ effect: "applied" });
    expect(memoryOf(again)).toBeUndefined();
  });

  it("asks anew after an edit in between, and keeps the edit", async () => {
    const h = setupHarness();
    withMemory(h);
    await h.propose("home", move);
    const edited = MEMORY.replace("exception", "exception and the deadline");
    (h.folders as FakeFolders).folders.get("home")!.files.set("quotes.md", edited);
    await h.choose(h.latestCard().id, "clot");
    expect(bundle(h, "home")).toBeUndefined();
    expect(memoryOf(h)).toBe(edited);
    expect(h.proposal(1)).toMatchObject({ revision: 2, decision: "pending" });
    expect(h.view(h.latestCard().id).proposal!.choices[0]!.changes!.find((c) => c.where === "quotes.md")!.before).toContain("deadline");
  });

  it("says on the new card that what was already written lacks an edit made to the source since", async () => {
    const r = restartable();
    const h = r.start();
    withMemory(h);
    await h.propose("home", move);
    r.folders.failWrite.add("home");
    await h.choose(h.latestCard().id, "clot");
    r.folders.failWrite.delete("home");
    const edited = MEMORY.replace("exception", "exception and the deadline");
    r.folders.folders.get("home")!.files.set("quotes.md", edited);
    await h.choose(h.latestCard().id, "clot");
    expect(h.view(h.latestCard().id).proposal!.partly).toBe(true);
    const [choice] = h.view(h.latestCard().id).proposal!.choices;
    expect(choice!.consequence).toBe("Part of this is done already. The skill `quotes` was written before the memory `quotes.md` was edited, and does not have the newer words. Confirming removes the memory `quotes.md` and drops them.");
    expect(choice!.changes![0]).toMatchObject({ title: "Still to remove, with newer words that skill `quotes` does not have", where: "quotes.md", before: expect.stringContaining("deadline") });
    expect(memoryOf(h)).toBe(edited);
    // Edited once more before the answer: what was written stays on record, and so does the warning.
    const again = edited.replace("deadline", "deadline and the currency");
    r.folders.folders.get("home")!.files.set("quotes.md", again);
    await h.choose(h.latestCard().id, "clot");
    expect(h.proposal(1)).toMatchObject({ revision: 3, decision: "pending" });
    const [next] = h.view(h.latestCard().id).proposal!.choices;
    expect(next!.consequence).toContain("does not have the newer words");
    expect(next!.changes![0]!.before).toContain("currency");
    await h.choose(h.latestCard().id, "clot");
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
    await h.service.undo("home", { proposal: 1, evidence: h.owner("home", "Undo that.") });
    await new Promise((resolve) => setImmediate(resolve));
    await h.choose(h.latestCard().id, "clot");
    expect(memoryOf(h)).toBe(again);
    expect(bundle(h, "home")).toBeUndefined();
  });

  it("refuses to revise a change that is partly made, or one that takes a change back", async () => {
    const r = restartable();
    const h = r.start();
    withMemory(h);
    await h.propose("home", move);
    r.folders.failWrite.add("home");
    await h.choose(h.latestCard().id, "clot");
    r.folders.failWrite.delete("home");
    const revise = (id: number) => h.service.submitSetup("home", { topic: "quote-prep", title: "Prepare the quote", reason: "r", evidence: [], evidenceSummary: "e", recommend: "clot", whyScope: "w", intent: move }, undefined, { id });
    expect(refusalOf(await revise(1))).toContain("made already");
    await h.choose(h.latestCard().id, "clot");
    await h.service.undo("home", { proposal: 1, evidence: h.owner("home", "Undo that.") });
    expect(refusalOf(await revise(2))).toContain("takes a change back");
  });

  it("repairs the index line when a stop fell between a memory file and its line", async () => {
    const h = setupHarness();
    const folders = h.folders as FakeFolders;
    folders.folders.set("home", { files: new Map(), index: "- [Kept](kept.md) stays\n" });
    await h.propose("home", { op: "save", to: { family: "memory", id: "tone.md" }, content: { title: "Tone", text: "Be brief." } });
    const write = folders.write.bind(folders);
    folders.write = async (clot, change) => {
      folders.write = write;
      await write(clot, { put: change.put, remove: change.remove });
      throw new Error("stopped before the index");
    };
    await h.choose(h.latestCard().id, "clot");
    await h.choose(h.latestCard().id, "clot");
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
    expect(folders.folders.get("home")!.index).toContain("- [Kept](kept.md) stays\n- [Tone](tone.md)");
  });

  it("marks two writes of one writer for backups too", async () => {
    const h = setupHarness();
    h.skills.save("all", "quotes", new Map([["SKILL.md", Buffer.from(skill("quotes", "Shared way."))]]));
    await h.propose("home", { op: "save", to: { family: "skill", id: "shared:quotes" }, content: { files: { "SKILL.md": skill("quotes", "Home's way.") } } });
    await h.choose(h.latestCard().id, "clot");
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
    expect(Number(h.store.getState(MOVES_KEY))).toBe(2);
  });

  it("keeps a Clot named shared apart from what every Clot has", async () => {
    const h = setupHarness({ clots: ["shared", "home"] });
    await h.propose("shared", { op: "save", to: { family: "guidance", id: "tone" }, content: { title: "Tone", text: "Be brief." } });
    await h.choose(h.latestCard("shared").id, "clot");
    expect(h.store.setup.guidance("shared").map((r) => r.text)).toEqual(["Be brief."]);
    expect(h.store.setup.guidance(SHARED_LAYER)).toEqual([]);
    expect(h.setup.guidance.effective("home").entries).toEqual([]);
  });

  it("undoes the whole change on one reviewed card, only against what it made", async () => {
    const h = setupHarness();
    withMemory(h);
    await h.propose("home", move);
    await h.choose(h.latestCard().id, "clot");
    const asked = h.owner("home", "Undo that.");
    expect(refusalOf(await h.service.undo("home", { proposal: 1, evidence: asked }))).toBe("");
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.view(h.latestCard().id).heading).toBe("Undo “Prepare the quote”?");
    await h.choose(h.latestCard().id, "clot");
    expect(memoryOf(h)).toBe(MEMORY);
    expect(bundle(h, "home")).toBeUndefined();
    expect((h.folders as FakeFolders).folders.get("home")!.index).toContain("quotes.md");
    expect(h.proposal(1).reversedBy).toBe(2);
  });

  it("refuses to undo over a later edit", async () => {
    const h = setupHarness();
    withMemory(h);
    await h.propose("home", move);
    await h.choose(h.latestCard().id, "clot");
    h.skills.save("home", "quotes", new Map([["SKILL.md", Buffer.from(skill("quotes", "Edited since."))]]));
    expect(refusalOf(await h.service.undo("home", { proposal: 1, evidence: h.owner("home", "Undo that.") }))).toContain("changed since");
    expect(bundle(h, "home")).toContain("Edited since");
  });
});

describe("rows from before", () => {
  it("reads a memory proposal as before: stored without plans, and finished after a stop", async () => {
    const h = setupHarness();
    await h.service.submit("home", { topic: "tone", action: "save", text: "Be brief.", reason: "r", evidence: [h.owner("home", "Be brief.")], evidenceSummary: "e", recommend: "clot", whyScope: "w" });
    const row = (h.store as unknown as { db: Database.Database }).db.prepare("SELECT plans, variants FROM improvement_revisions").get() as { plans: string | null; variants: string };
    expect(row.plans).toBeNull();
    expect(JSON.parse(row.variants)).toHaveLength(2);
    h.store.improvements.approve({ id: 1, revision: 1 }, "clot", 1);
    await h.service.reconcile("home");
    expect(h.proposal(1)).toMatchObject({ effect: "applied", plans: [] });
    expect((h.folders as FakeFolders).folders.get("home")!.files.get("tone.md")).toContain("Be brief.");
  });

  it("accepts only reference and choice from a click", () => {
    expect(answerRequestSchema.parse({ answer: { action: "apply", scope: "clot", revision: 1, text: "x" } }).answer).toEqual({ action: "apply", scope: "clot", revision: 1 });
  });

  it("refuses a secret before anything is kept, and a change too large to show", async () => {
    const h = setupHarness();
    const secret = await h.propose("home", { op: "save", to: { family: "guidance", id: "keys" }, content: { title: "Keys", text: "Use daemon-own-secret-value here." } });
    expect(refusalOf(secret)).toContain("password, token or key");
    const large = await h.propose("home", { op: "save", to: { family: "skill", id: "big" }, content: { files: Object.fromEntries([["SKILL.md", skill("big", "x")], ...Array.from({ length: 3 }, (_, i) => [`${i}.md`, "word ".repeat(19_000)])]) } });
    expect(refusalOf(large)).toMatch(/too large|over 200 KB/);
    expect(h.cards("home")).toEqual([]);
  });
});

describe("replays", () => {
  it("lets only one of two opposing moves through, and shows the other anew with nothing lost", async () => {
    const h = setupHarness();
    h.skills.save("all", "quotes", new Map([["SKILL.md", Buffer.from(skill("quotes", "As a skill."))]]));
    h.store.setup.setGuidance("g:quotes", SHARED_LAYER, { title: "Quotes", text: "As a rule.", paths: [] });
    await h.propose("home", { op: "move", from: { family: "skill", id: "shared:quotes" }, to: { family: "guidance", id: "g:quotes" }, content: { text: "The skill, as a rule." } }, { topic: "to-rule" });
    await h.propose("graphite", { op: "move", from: { family: "guidance", id: "g:quotes" }, to: { family: "skill", id: "shared:quotes" }, content: { files: { "SKILL.md": skill("quotes", "The rule, as a skill.") } } }, { topic: "to-skill" });
    await h.choose(h.latestCard("home").id, "all");
    await h.choose(h.latestCard("graphite").id, "all");
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
    expect(h.store.setup.guidance(SHARED_LAYER)[0]!.text).toBe("The skill, as a rule.");
    // The second rested on what the first changed: nothing of it is written.
    expect(h.proposal(2).effect).not.toBe("applied");
    expect(h.skills.has("all", "quotes")).toBe(false);
  });

  it("stops and resumes suggestions about a setup change on the owner's words", async () => {
    const h = setupHarness();
    await h.propose("home", { op: "save", to: { family: "guidance", id: "tone" }, content: { title: "Tone", text: "Be brief." } });
    await h.choose(h.latestCard().id, "deny");
    h.service.feedback("home", { proposal: 1, message: h.owner("home", "Stop suggesting that."), feedback: "stop" });
    const again = () => h.propose("home", { op: "save", to: { family: "guidance", id: "tone" }, content: { title: "Tone", text: "Be very brief." } }, { evidence: [h.owner("home", "Be brief, I mean it.")] });
    expect(refusalOf(await again())).toContain("stop suggesting");
    h.service.feedback("home", { proposal: 1, message: h.owner("home", "You can suggest it again."), feedback: "resume" });
    expect(refusalOf(await again())).toBe("");
    expect(h.service.history("home")).toContain("declined");
  });

  it("finishes without a second write when the stop came at the final commit", async () => {
    const h = setupHarness();
    withMemory(h);
    await h.propose("home", move);
    const applied = h.store.improvements.applied.bind(h.store.improvements);
    h.store.improvements.applied = () => {
      throw new Error("stopped before the commit");
    };
    await h.choose(h.latestCard().id, "clot");
    expect(h.proposal(1)).toMatchObject({ decision: "pending", effect: "failed" });
    expect(h.service.pendingDeliveries("home").map((d) => d.text).join()).not.toContain("in place");
    h.store.improvements.applied = applied;
    let writes = 0;
    const save = h.skills.save.bind(h.skills);
    h.skills.save = (...args) => (writes++, save(...args));
    await h.service.repair();
    await h.choose(h.latestCard().id, "clot");
    expect(writes).toBe(0);
    expect(h.proposal(1)).toMatchObject({ effect: "applied" });
    expect(h.service.pendingDeliveries("home").filter((d) => d.text.includes("is in place"))).toHaveLength(1);
  });
});
