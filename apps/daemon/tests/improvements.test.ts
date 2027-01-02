import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { answerRequestSchema, askSnapshotSchema } from "@clots/ui-api-schemas";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HeldMemories } from "../src/import/memories.js";
import { MAX_PENDING } from "../src/improvements/service.js";
import { pastStartLimit } from "../src/improvements/memory.js";
import { holdsSecret } from "../src/improvements/screen.js";
import { memoryTools } from "../src/improvements/tools.js";
import { BLOCK_END, BLOCK_START, withEntry } from "../src/memory-index.js";
import { secretValues } from "../src/secret-values.js";
import { Store } from "../src/store.js";
import { FakeFolders } from "./helpers/folders.js";
import { harness } from "./helpers/improvements.js";

const GH = "global-clot-github-cli.md";
const file = (name: string, body: string, description = "d") => `---\nname: ${name}\ndescription: ${description}\ntype: feedback\n---\n\n${body}\n`;

let h: ReturnType<typeof harness<FakeFolders>>;
beforeEach(() => {
  h = harness(new Store(":memory:"));
});

const card = (clot = "home") => h.cards(clot)[0]!;
const outcome = (id: number) => h.store.conversation.askOutcome(id);
const pending = (clot: string) => h.service.pendingDeliveries(clot).map((d) => d.text);
const ref = (result: unknown) => (result as { ref: { id: number; revision: number } }).ref;
const refused = (result: unknown) => (result as { refused?: string }).refused ?? "";

describe("a proposal", () => {
  it("writes nothing until the owner chooses, and shows its reason, wording and choices with no choice made", async () => {
    await h.propose("home");
    expect(h.folders.writes).toEqual([]);
    expect(h.store.approvedMemories().size).toBe(0);
    const view = h.view(card().id);
    expect(view.heading).toBe("Remember “Use gh for GitHub”?");
    expect(view.body).toBe("Use the authenticated `gh` CLI for GitHub operations.");
    expect(view.bodyProse).toBe(true);
    expect(view.proposal).toMatchObject({ revision: 1, recommended: "all", recommendedWhy: "This preference appears independent of the project." });
    expect(view.proposal!.choices.map((c) => c.label)).toEqual(["Only this Clot", "All Clots"]);
    expect(view.proposal!.choices[0]!.consequence).toContain("Saved to Home's own memory");
    expect(view.proposal!.choices[1]!.consequence).toContain("Saved for every Clot");
    expect(h.asks.list()[0]).toMatchObject({ deadline: null, timer: "calm" });
  });

  it("applies for this Clot only, leaving every other alone", async () => {
    await h.propose("home");
    const id = card().id;
    await h.choose(id, "clot");
    expect(h.folders.file("home", "github-cli.md")).toContain("Use the authenticated `gh` CLI");
    expect(h.folders.index("home")).toBe("- [Use gh for GitHub](github-cli.md) — how to reach GitHub\n");
    expect(h.folders.folders.has("graphite")).toBe(false);
    expect(h.store.approvedMemories().size).toBe(0);
    expect(outcome(id)).toMatchObject({ result: "approved", outcome: "Saved “Use gh for GitHub” for Home only." });
    expect(pending("graphite")).toEqual([]);
    expect(pending("home")).toEqual([expect.stringContaining("approved and is in place for you only")]);
  });

  it("applies for every Clot: canonical, history, the folders and one note for each other Clot, none with the private evidence", async () => {
    await h.propose("home");
    await h.choose(card().id, "all");
    expect(h.store.approvedMemories().get(GH)).toContain("Use the authenticated `gh` CLI");
    expect(h.store.lastMemoryChange()).toMatchObject({ file: GH, clot: "home", proposalId: 1 });
    await h.memory.replicate();
    for (const clot of ["home", "graphite", "widgets"]) expect(h.folders.file(clot, GH)).toBeDefined();
    for (const clot of ["graphite", "widgets"]) {
      expect(pending(clot)).toEqual([expect.stringContaining('A global memory was added: "Use gh for GitHub"')]);
      expect(pending(clot)[0]).not.toContain("corrected");
    }
    expect(pending("home")).toHaveLength(1);
  });

  it("takes a denial without changing anything, and tells only the Clot that proposed it", async () => {
    await h.propose("home");
    const id = card().id;
    await h.choose(id, "deny");
    expect(outcome(id)).toMatchObject({ result: "declined", outcome: "Declined “Use gh for GitHub”. Nothing changed." });
    expect(h.folders.writes).toEqual([]);
    expect(pending("home")).toEqual([expect.stringContaining("declined")]);
    expect(pending("graphite")).toEqual([]);
  });

  it("is answered once when two answers race", async () => {
    await h.propose("home");
    const id = card().id;
    const [a, b] = await Promise.all([h.choose(id, "clot"), h.asks.answer(id, { action: "deny", revision: 1 })]);
    expect([a.status, b.status].sort()).toEqual(["answered", "busy"]);
    expect(h.folders.writes).toHaveLength(1);
    expect(h.store.improvements.get({ id: 1, revision: 1 })).toMatchObject({ decision: "approved", effect: "applied" });
  });

  it("refuses an answer to another revision and a choice it does not offer", async () => {
    await h.propose("home");
    const id = card().id;
    expect((await h.asks.answer(id, { action: "apply", scope: "clot", revision: 2 })).status).toBe("invalid");
    expect((await h.asks.answer(id, { action: "allow" })).status).toBe("invalid");
    expect(h.cards("home")).toHaveLength(1);
  });

  it("returns the same reference when the same submission is replayed or made twice at once", async () => {
    const evidence = [h.owner("home", "Use gh."), h.owner("home", "Please use the gh CLI.")];
    const [a, b] = await Promise.all([h.propose("home", { evidence }), h.propose("home", { evidence })]);
    expect(ref(a)).toEqual(ref(b));
    expect(h.cards("home")).toHaveLength(1);
    const other = await h.propose("home", { evidence, text: "Use gh, always." });
    expect(refused(other)).toContain("memory_revise");
  });

  it("is revised on a new card, and the old card can approve nothing", async () => {
    await h.propose("home");
    const old = card().id;
    const revised = await h.service.revise("home", 1, { action: "save", title: "Use gh", text: "Use `gh` for GitHub.", reason: "As you asked.", evidenceSummary: "Asked for shorter.", recommend: "clot", whyScope: "w" });
    expect(ref(revised)).toEqual({ id: 1, revision: 2 });
    expect(outcome(old)).toMatchObject({ result: "withdrawn", outcome: expect.stringContaining("replaced by a newer proposal") });
    expect((await h.asks.answer(old, { action: "apply", scope: "clot", revision: 1 })).status).toBe("closed");
    expect(h.folders.writes).toEqual([]);
    expect(h.view(card().id).proposal!.revision).toBe(2);
    await h.choose(card().id, "clot");
    expect(h.folders.file("home", "github-cli.md")).toContain("Use `gh` for GitHub.");
  });

  it("stays open past every deadline and a restart, while an ordinary ask still expires", async () => {
    await h.propose("home");
    await h.asks.open(h.legacy, "home", { file: "global-clot-x.md", text: "x" }, { summary: "ordinary", dedupe: "o", max: 1 });
    h.clock.now += 24 * 60 * 60_000;
    h = harness(h.store, h.folders, h.clock);
    await h.asks.sweep(true);
    h.asks.startTimers();
    await h.asks.sweep(false);
    expect(h.store.openAsks("home").map((a) => a.kind)).toEqual(["improvement"]);
    await h.choose(card().id, "clot");
    expect(h.folders.file("home", "github-cli.md")).toBeDefined();
  });
});

describe("the owner's earlier answers", () => {
  it("keep a declined one out, even reworded, until something new is said after the no", async () => {
    const evidence = [h.owner("home", "Use gh for GitHub."), h.owner("home", "Again, use gh.")];
    await h.propose("home", { evidence });
    await h.choose(card().id, "deny");
    expect(refused(await h.propose("home", { evidence, title: "GitHub CLI", text: "Reach GitHub with gh." }))).toContain("turned this down");
    const repeat = h.owner("home", "Use gh for GitHub.");
    expect(refused(await h.propose("home", { evidence: [repeat] }))).toContain("turned this down");
    const fresh = h.owner("home", "The web UI broke the review again, use gh from now on.");
    expect(ref(await h.propose("home", { evidence: [fresh] })).id).toBe(2);
  });

  it("stop it for good on request, until the owner takes that back", async () => {
    await h.propose("home");
    await h.choose(card().id, "deny");
    const stop = h.owner("home", "Stop suggesting that.");
    expect(h.service.feedback("home", { proposal: 1, message: stop, feedback: "stop" })).toContain("nothing more about github-cli");
    const fresh = h.owner("home", "A completely new thought about gh.");
    expect(refused(await h.propose("home", { evidence: [fresh] }))).toContain("stop suggesting");
    const again = h.owner("home", "You may suggest GitHub things again.");
    expect(h.service.feedback("home", { proposal: 1, message: again, feedback: "resume" })).toContain("may be suggested again");
    expect(ref(await h.propose("home", { evidence: [fresh, again] })).id).toBe(2);
  });

  it("keeps the stop when the owner only says the correction again", async () => {
    const first = h.owner("home", "Use gh for GitHub.");
    await h.propose("home", { evidence: [first, h.owner("home", "Again, use the gh CLI, not the web.")] });
    await h.choose(card().id, "deny");
    h.service.feedback("home", { proposal: 1, message: h.owner("home", "Stop suggesting this."), feedback: "stop" });
    // The same two corrections, again, as a Clot could cite them to lift the stop.
    for (const text of ["Use gh for GitHub.", "Please: Use gh for GitHub. I mean it.", "Again, use the gh CLI, not the web."]) {
      const repeat = h.owner("home", text);
      expect(h.service.feedback("home", { proposal: 1, message: repeat, feedback: "resume" })).toContain("said again");
      expect(refused(await h.propose("home", { evidence: [repeat] }))).toContain("stop suggesting");
    }
    expect(h.store.improvements.suppression("home", "github-cli")).toBeDefined();
    expect(h.service.feedback("home", { proposal: 1, message: h.owner("home", "You may suggest GitHub things again."), feedback: "resume" })).toContain("may be suggested again");
  });

  it("keeps why they said no", async () => {
    await h.propose("home");
    await h.choose(card().id, "deny");
    const why = h.owner("home", "I only meant for this one repository.");
    expect(h.service.feedback("home", { proposal: 1, message: why, feedback: "explain" })).toBe("Noted with the proposal.");
    expect(h.service.history("home")).toContain("because: I only meant for this one repository.");
  });
});

describe("evidence and admission", () => {
  it("takes only the user's own messages of that Clot, counting a repeat or a quote once", async () => {
    const other = h.owner("graphite", "Use gh.");
    expect(refused(await h.propose("home", { evidence: [other] }))).toContain("user's own messages");
    expect(refused(await h.propose("home", { evidence: ["made-up"] }))).toContain("user's own messages");
    h.conv.addUser("home", { id: "composed", text: "Use gh.", at: h.clock.now, data: { composed: true } });
    expect(refused(await h.propose("home", { evidence: ["composed"] }))).toContain("user's own messages");
    const first = h.owner("home", "Use gh for GitHub please.");
    const quote = h.owner("home", "As I said: use gh for github please");
    await h.propose("home", { evidence: [first, first, quote] });
    expect(h.store.improvements.get({ id: 1, revision: 1 })!.sources.map((s) => s.id)).toEqual([first]);
  });

  it("refuses a proposal about another Clot's by its number", async () => {
    await h.propose("home");
    const theirs = h.owner("graphite", "Stop suggesting that.");
    expect(h.service.feedback("graphite", { proposal: 1, message: theirs, feedback: "stop" })).toContain("no memory proposal #1 of yours");
    expect(refused(await h.service.revise("graphite", 1, { action: "save", text: "x", reason: "r", evidenceSummary: "e", recommend: "clot", whyScope: "w" }))).toContain("of yours");
    expect(refused(await h.service.undo("graphite", { proposal: 1, evidence: theirs }))).toContain("of yours");
    expect(h.service.history("graphite")).not.toContain("Use gh for GitHub”");
  });

  it("refuses every memory tool that changes something in an outsider's turn, and feedback outside the user's own turn", async () => {
    const evidence = [h.owner("home", "Use gh.")];
    const outsider = memoryTools(h.service, { clot: "home", kind: "event", outsider: true } as never);
    const worker = memoryTools(h.service, { clot: "home", kind: "worker", outsider: false } as never);
    const args = { action: "save" as const, topic: "x", text: "y", reason: "r", evidence_summary: "e", recommend: "this_clot" as const, why_scope: "w", evidence };
    expect(await outsider.memoryPropose(args)).toContain("outsider");
    expect(await outsider.memoryUndo({ proposal: 1, evidence: evidence[0]! })).toContain("outsider");
    expect(await worker.memoryFeedback({ proposal: 1, message: evidence[0]!, feedback: "stop" })).toContain("only in a turn the user's own message started");
    expect(h.cards()).toEqual([]);
  });

  it("lists the user's messages to cite, but none that still waits for its own turn", () => {
    const first = h.owner("home", "Use gh for GitHub.");
    expect(h.service.history("home")).toContain(first);
    // Sent while a worker's report runs: that turn must not learn of it, or it is answered twice.
    const waits = h.owner("home", "What is the second test word?");
    h.store.enqueue({ id: waits, clot: "home", text: "What is the second test word?", receivedAt: 1 });
    expect(h.service.history("home")).not.toContain("second test word");
    h.store.setInboxStatus(waits, "running");
    expect(h.service.history("home")).toContain("second test word");
  });

  it("refuses credentials in any field or in the memory it would change, without repeating or keeping them", async () => {
    const secret = "ghp_abcdefghijklmnop123456";
    for (const field of ["title", "description", "text", "reason", "evidenceSummary", "whyScope"] as const) {
      const said = refused(await h.propose("home", { [field]: `use ${secret}` }));
      expect(said).toContain("password, token or key");
      expect(said).not.toContain(secret);
    }
    expect(refused(await h.propose("home", { text: "daemon-own-secret-value" }))).toContain("never kept");
    h.folders.put("home", "github-cli.md", file("gh", `password: ${"hunter2222"}`));
    const changed = refused(await h.propose("home", { text: "Use gh." }));
    expect(changed).toContain("holds what looks like");
    expect(changed).not.toContain("hunter2222");
    expect(h.cards()).toEqual([]);
    expect(h.service.history("home")).not.toContain("ghp_");
  });

  it("does not show a credential that appeared in a memory changed under an approval", async () => {
    h.folders.put("home", "github-cli.md", file("gh", "Use gh."));
    await h.propose("home", { text: "Use gh, always." });
    h.folders.put("home", "github-cli.md", file("gh", "token: abcdef123456"));
    await h.choose(card().id, "clot");
    expect(h.cards()).toEqual([]);
    expect(JSON.stringify(h.store.improvements.recent("home", 5))).not.toContain("abcdef123456");
    expect(h.folders.file("home", "github-cli.md")).toContain("abcdef123456");
  });

  it("holds a Clot to a few waiting proposals, refusing with a retry, and refills after one is answered or a restart", async () => {
    for (let n = 0; n < MAX_PENDING; n += 1) expect(ref(await h.propose("home", { topic: `t-${n}`, text: `Note ${n}.` })).id).toBe(n + 1);
    const over = refused(await h.propose("home", { topic: "t-over", text: "One more." }));
    expect(over).toContain("Try again once one is answered");
    expect(h.store.improvements.recent("home", 20)).toHaveLength(MAX_PENDING);
    h = harness(h.store, h.folders, h.clock);
    expect(refused(await h.propose("home", { topic: "t-over", text: "One more." }))).toContain("already wait");
    await h.choose(h.cards("home")[0]!.id, "deny");
    expect(ref(await h.propose("home", { topic: "t-over", text: "One more." })).id).toBe(MAX_PENDING + 1);
    // Another Clot's budget is its own.
    expect(ref(await h.propose("graphite", { topic: "t-0", text: "Note 0." })).id).toBe(MAX_PENDING + 2);
  });

  it("limits how fast a Clot can propose", async () => {
    for (let n = 0; n < 10; n += 1) {
      await h.propose("home", { topic: `r-${n}`, text: `Note ${n}.` });
      await h.choose(card().id, "deny");
    }
    expect(refused(await h.propose("home", { topic: "r-10", text: "x" }))).toContain("in the last hour");
    h.clock.now += 61 * 60_000;
    expect(ref(await h.propose("home", { topic: "r-10", text: "x" })).id).toBe(11);
  });

  it("counts neither what was refused, nor an undo the owner asked for, nor a card the daemon shows again", async () => {
    // Refused before anything is stored: none of them is a proposal.
    for (let n = 0; n < 15; n += 1) expect(refused(await h.propose("home", { topic: `leak-${n}`, text: "token: ghp_abcdefghij1234567890" }))).toContain("password, token or key");
    expect(h.store.improvements.createdSince("home", 0)).toBe(0);
    await h.propose("home", { topic: "first", text: "Note." });
    await h.choose(card().id, "all");
    // The limit is used up by proposals the Clot made.
    for (let n = 0; n < 9; n += 1) {
      await h.propose("home", { topic: `r-${n}`, text: `Note ${n}.` });
      await h.choose(card().id, "deny");
    }
    expect(refused(await h.propose("home", { topic: "over", text: "x" }))).toContain("in the last hour");
    // An undo is the owner's own request: it is made at the limit, and adds nothing to it.
    const undo = ref(await h.service.undo("home", { proposal: 1, evidence: h.owner("home", "Undo the GitHub memory.") }));
    expect(undo.id).toBeGreaterThan(10);
    expect(h.store.improvements.createdSince("home", 0)).toBe(10);
  });

  it("lets an undo the owner turned down come back only when they ask again, and gives a reversal no revision", async () => {
    await h.propose("home");
    await h.choose(card().id, "all");
    const ask = h.owner("home", "Undo the GitHub memory.");
    const undo = ref(await h.service.undo("home", { proposal: 1, evidence: ask }));
    const was = h.store.improvements.latest(undo.id)!;
    expect(refused(await h.service.revise("home", undo.id, { action: "save", title: was.text.title, description: "d", text: "Use gh.", reason: "r", evidenceSummary: "e", recommend: "all", whyScope: "w" }))).toContain("takes a change back");
    await h.choose(card().id, "deny");
    expect(refused(await h.service.undo("home", { proposal: 1, evidence: ask }))).toContain("turned the undo down");
    expect(ref(await h.service.undo("home", { proposal: 1, evidence: h.owner("home", "No, I do want the GitHub memory undone.") })).id).toBeGreaterThan(undo.id);
  });

  it("does not count a revision the daemon made itself", async () => {
    const first = ref(await h.propose("home", { topic: "mine", text: "Note." }));
    const was = h.store.improvements.latest(first.id)!;
    const next = { text: was.text, recommended: was.recommended, sources: was.sources, variants: was.variants, createdAt: h.clock.now };
    h.store.improvements.supersede(first, { ...next, daemon: true }, "pending");
    expect(h.store.improvements.createdSince("home", 0)).toBe(1);
    h.store.improvements.supersede({ id: first.id, revision: 2 }, next, "pending");
    expect(h.store.improvements.createdSince("home", 0)).toBe(2);
  });

  it("puts a card that could not be posted on later, once", async () => {
    const post = h.conv.postAsk.bind(h.conv);
    h.conv.postAsk = async () => {
      throw new Error("down");
    };
    await h.propose("home");
    expect(h.cards()).toEqual([]);
    h.conv.postAsk = post;
    await h.service.repair();
    await h.service.repair();
    expect(h.cards()).toHaveLength(1);
    expect(h.store.conversation.askMessage(card().id)).toBeDefined();
  });

  it("posts the card a stop left without its message", async () => {
    await h.propose("home");
    const id = card().id;
    (h.store as unknown as { db: Database.Database }).db.prepare("DELETE FROM messages WHERE kind = 'ask'").run();
    await h.service.repair();
    expect(h.store.conversation.askMessage(id)).toBeDefined();
  });
});

describe("a change to memory", () => {
  it("edits and removes a Clot's own memory, keeping its front matter and every other line of the index", async () => {
    h.folders.put("home", "tabs.md", "---\nname: Tabs\ndescription: indent\ntype: user\nsource: chat\n---\n\nTabs.\n");
    h.folders.folders.get("home")!.index = `${BLOCK_START}\n- [G](global-clot-g.md)\n${BLOCK_END}\n- [Other](other.md) — keep\n- [Tabs](tabs.md) — indent\n- see [Tabs](tabs.md) and [Other](other.md)\n`;
    await h.propose("home", { topic: "tabs", title: "Indentation", description: undefined, text: "Two spaces." });
    await h.choose(card().id, "clot");
    expect(h.folders.file("home", "tabs.md")).toContain("name: Indentation");
    expect(h.folders.file("home", "tabs.md")).toContain("source: chat");
    expect(h.folders.file("home", "tabs.md")).toContain("description: indent");
    expect(h.folders.index("home")).toContain("- [Other](other.md) — keep\n- [Indentation](tabs.md) — indent\n");

    await h.propose("home", { topic: "tabs", action: "remove", text: undefined });
    expect(h.view(card().id).proposal!.choices.map((c) => c.scope)).toEqual(["clot"]);
    await h.choose(card().id, "clot");
    expect(h.folders.file("home", "tabs.md")).toBeUndefined();
    expect(h.folders.index("home")).not.toContain("[Indentation]");
    expect(h.folders.index("home")).toContain("- [Other](other.md) — keep");
    expect(h.folders.index("home")).toContain("- see Tabs and [Other](other.md)");
  });

  it("moves a Clot's own memory to every Clot when chosen so, and a reversal brings it back", async () => {
    h.folders.put("home", "github-cli.md", file("gh", "Use gh."));
    h.folders.folders.get("home")!.index = "- [gh](github-cli.md)\n";
    await h.propose("home", { text: "Use gh for everything." });
    await h.choose(card().id, "all");
    await h.memory.replicate();
    expect(h.folders.file("home", "github-cli.md")).toBeUndefined();
    expect(h.folders.index("home")).not.toContain("](github-cli.md)");
    expect(h.folders.file("graphite", GH)).toContain("Use gh for everything.");

    const undo = h.owner("home", "Undo that.");
    await h.service.undo("home", { proposal: 1, evidence: undo });
    await h.choose(card().id, "all");
    await h.memory.replicate();
    expect(h.folders.file("home", "github-cli.md")).toContain("Use gh.");
    expect(h.folders.index("home")).toContain("](github-cli.md)");
    expect(h.folders.file("graphite", GH)).toBeUndefined();
    expect(h.store.approvedMemories().size).toBe(0);
  });

  it("gives a Clot its own version of a shared memory, or hides it, without touching the shared one", async () => {
    await h.propose("home");
    await h.choose(card().id, "all");
    await h.memory.replicate();
    await h.propose("graphite", { text: "Use gh, except for reviews." });
    await h.choose(card("graphite").id, "clot");
    expect(h.folders.file("graphite", GH)).toContain("except for reviews");
    expect(h.folders.file("home", GH)).not.toContain("except for reviews");
    expect(h.store.approvedMemories().get(GH)).not.toContain("except for reviews");

    await h.propose("widgets", { action: "remove", text: undefined });
    expect(h.view(card("widgets").id).proposal!.deny).toContain("Nothing is removed");
    await h.choose(card("widgets").id, "clot");
    expect(h.folders.file("widgets", GH)).toBeUndefined();
    h.folders.folders.delete("widgets");
    await h.memory.beforeTurn("widgets");
    expect(h.folders.file("widgets", GH)).toBeUndefined();
  });

  it("does not overwrite what changed since the card was shown: the change is shown again against it, and applies once", async () => {
    await h.propose("home");
    await h.choose(card().id, "all");
    await h.memory.replicate();
    await h.propose("home", { text: "Use gh with --json." });
    await h.propose("graphite", { text: "Use gh, never hub." });
    await h.choose(card("graphite").id, "all");
    const old = card("home").id;
    await h.choose(old, "all");
    expect(h.store.approvedMemories().get(GH)).toContain("never hub");
    expect(outcome(old)!.outcome).toBe("Not saved: “Use gh for GitHub” changed since you saw this. A new card shows it as it is now.");
    const next = card("home");
    expect(h.view(next.id).proposal!.revision).toBe(2);
    expect(h.view(next.id).proposal!.choices.find((c) => c.scope === "all")!.previous).toContain("never hub");
    await h.choose(next.id, "all");
    expect(h.store.approvedMemories().get(GH)).toContain("--json");
    expect(h.store.improvements.recent("home", 1)[0]).toMatchObject({ effect: "applied" });
  });

  it("applies the same shared change once, and leaves the other Clot only its own version to choose", async () => {
    await h.propose("home");
    await h.propose("graphite");
    await h.propose("widgets");
    await h.choose(card("home").id, "all");
    await h.memory.replicate();
    // What is left of the others would change nothing: the memory is in place for them already.
    expect(h.cards("graphite")).toEqual([]);
    expect(h.cards("widgets")).toEqual([]);
    expect(h.store.improvements.recent("graphite", 1)[0]!.decision).toBe("withdrawn");
    expect(pending("graphite")).toHaveLength(1);
  });

  it("keeps another Clot's edit of its own memory to choose, once the same change is in place for every Clot", async () => {
    h.folders.put("graphite", "github-cli.md", file("Use gh for GitHub", "Use hub.", "how to reach GitHub"));
    await h.propose("home");
    await h.propose("graphite");
    await h.choose(card("home").id, "all");
    await h.memory.replicate();
    const left = card("graphite");
    expect(h.view(left.id).proposal!.choices.map((c) => c.scope)).toEqual(["clot"]);
    expect(h.view(left.id).proposal!.recommended).toBe("all");
    await h.choose(left.id, "clot");
    expect(h.folders.file("graphite", "github-cli.md")).toContain("Use the authenticated");
  });

  it("keeps both of two approvals made at once, and a project memory imported meanwhile", async () => {
    const held = new HeldMemories({ store: h.store, dir: fs.mkdtempSync(path.join(os.tmpdir(), "clots-held-")), folders: { readAll: async (clot) => { const s = await h.folders.read(clot); return s && { files: s.files, index: s.index ?? "" }; }, writeAll: (clot, _d, change) => h.folders.write(clot, { put: change.put, remove: [], index: change.index }) }, isBusy: () => false, locked: (clot, step) => h.locks.run(clot, step) });
    await h.propose("home", { topic: "one", title: "One", text: "First." });
    await h.propose("home", { topic: "two", title: "Two", text: "Second." });
    held.hold("home", [{ name: "imported.md", text: "Imported." }], "- [Imported](imported.md)");
    const [first, second] = h.cards("home");
    await Promise.all([h.choose(first!.id, "clot"), held.apply("home"), h.choose(second!.id, "clot")]);
    expect([...(await h.folders.read("home"))!.files.keys()].sort()).toEqual(["imported.md", "one.md", "two.md"]);
    for (const name of ["one.md", "two.md", "imported.md"]) expect(h.folders.index("home")).toContain(`](${name})`);
  });

  it("applies and answers while another Clot's folder hangs", async () => {
    h.folders.hang.add("graphite");
    await h.propose("home");
    await h.propose("home", { topic: "tabs", title: "Tabs", text: "Use tabs." });
    const [first, second] = h.cards("home");
    await h.choose(first!.id, "all");
    await h.choose(second!.id, "all");
    expect(h.folders.file("home", GH)).toBeDefined();
    expect(h.folders.file("home", "global-clot-tabs.md")).toBeDefined();
    expect(h.cards()).toEqual([]);
    expect(h.service.history("home")).toContain("not yet copied into graphite");
    h.folders.release();
    await h.memory.replicate();
    expect(h.folders.file("graphite", GH)).toBeDefined();
  });

  it("round-trips the shared contracts of a card and its answers", async () => {
    await h.propose("home");
    const [snapshot] = h.asks.list();
    expect(askSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(answerRequestSchema.parse({ answer: { action: "apply", scope: "all", revision: 1 } }).answer).toEqual({ action: "apply", scope: "all", revision: 1 });
    expect(answerRequestSchema.safeParse({ answer: { action: "apply", scope: "all" } }).success).toBe(false);
    expect(answerRequestSchema.safeParse({ answer: { action: "deny" } }).success).toBe(false);
  });

  it("shows a failed write as a failure, offering only the same choice again, and applies once after recovery", async () => {
    await h.propose("home");
    h.folders.failWrite.add("home");
    const id = card().id;
    await h.choose(id, "clot");
    expect(h.cards()).toHaveLength(1);
    expect(outcome(id)).toBeUndefined();
    expect(h.view(id).warning).toBe("The last try failed: Home's memory folder could not be written. Nothing changed.");
    expect(h.view(id).proposal!.choices.map((c) => c.scope)).toEqual(["clot"]);
    // The recommendation was for every Clot, with a reason for that: it is not moved onto the choice that is left.
    expect(h.view(id).proposal!.recommended).toBe("all");
    expect((await h.asks.answer(id, { action: "apply", scope: "all", revision: 1 })).status).toBe("invalid");
    h.folders.failWrite.delete("home");
    await h.choose(id, "clot");
    expect(outcome(id)).toMatchObject({ result: "approved" });
    expect(h.folders.writes).toHaveLength(1);
  });

  it("is refused by a permission rule at the time it is applied", async () => {
    await h.propose("home");
    h.denied.add("home/github-cli.md");
    await h.choose(card().id, "clot");
    expect(h.folders.writes).toEqual([]);
    expect(h.view(card().id).warning).toContain("permission rule");
  });

  it("finishes after a stop between the file write and the record, writing it no second time", async () => {
    await h.propose("home");
    const id = card().id;
    const p = h.store.improvements.get({ id: 1, revision: 1 })!;
    // As the answer left it when the daemon stopped: claimed, the file written, nothing recorded.
    h.store.moveAsk(id, "open", "busy");
    h.store.improvements.approve(p, "clot", h.clock.now);
    h.folders.put("home", "github-cli.md", p.variants[0]!.after!);
    h.folders.folders.get("home")!.index = "- [Use gh for GitHub](github-cli.md) — how to reach GitHub\n";
    h = harness(h.store, h.folders, h.clock);
    await h.service.reconcile("home");
    await h.asks.sweep(true);
    expect(h.folders.writes).toEqual([]);
    expect(h.store.improvements.get({ id: 1, revision: 1 })!.effect).toBe("applied");
    expect(outcome(id)).toMatchObject({ result: "approved" });
  });

  it("finishes after a stop before the write, and reopens a card whose stop fell before the choice was recorded", async () => {
    await h.propose("home");
    const id = card().id;
    h.store.moveAsk(id, "open", "busy");
    h = harness(h.store, h.folders, h.clock);
    await h.asks.sweep(true);
    expect(h.store.askById(id)!.state).toBe("open");
    h.store.moveAsk(id, "open", "busy");
    h.store.improvements.approve({ id: 1, revision: 1 }, "all", h.clock.now);
    await h.asks.sweep(true);
    expect(h.store.approvedMemories().has(GH)).toBe(true);
    expect(outcome(id)).toMatchObject({ result: "approved" });
  });

  it("names the memory on a card closed by a restart, whose choice was recorded before the stop", async () => {
    await h.propose("home");
    await h.propose("home", { topic: "tabs", title: "Tabs", text: "Use tabs." });
    const [denied, applied] = h.cards("home").map((a) => a.id);
    for (const [id, proposal] of [[denied!, 1], [applied!, 2]] as const) {
      h.store.moveAsk(id, "open", "busy");
      if (proposal === 1) h.store.improvements.deny({ id: 1, revision: 1 }, h.clock.now);
      else {
        h.store.improvements.approve({ id: 2, revision: 1 }, "clot", h.clock.now);
        h.service.recordResult({ id: 2, revision: 1 }, { status: "applied" });
      }
    }
    h = harness(h.store, h.folders, h.clock);
    await h.asks.sweep(true);
    expect(outcome(denied!)!.outcome).toBe("Declined “Use gh for GitHub”. Nothing changed.");
    expect(outcome(applied!)!.outcome).toBe("Saved “Tabs” for Home only.");
  });

  it("is kept waiting for a Clot whose folder is offline, while the others have it", async () => {
    await h.propose("home");
    h.folders.failWrite.add("graphite");
    await h.choose(card().id, "all");
    await h.memory.replicate();
    expect(h.folders.file("widgets", GH)).toBeDefined();
    expect(h.store.memoryRestores("graphite")).toEqual([GH]);
    h.folders.failWrite.delete("graphite");
    expect(await h.memory.ready("graphite")).toBe(true);
    expect(h.folders.file("graphite", GH)).toBeDefined();
  });

  it("overtakes a question asked before proposals, and is itself shown again when that question is answered first", async () => {
    const legacy = { file: GH, text: file("legacy", "From an outsider.") };
    await h.propose("home");
    await h.asks.open(h.legacy, "graphite", legacy, { summary: "s", dedupe: "d", max: 3 });
    const before = h.store.openAsks("graphite")[0]!.id;
    await h.choose(card().id, "all");
    expect(h.store.askById(before)).toBeUndefined();
    expect(outcome(before)!.result).toBe("withdrawn");

    await h.propose("home", { text: "Use gh twice." });
    await h.asks.open(h.legacy, "graphite", { file: GH, text: file("legacy", "From an outsider."), approved: h.store.approvedMemories().get(GH) }, { summary: "s", dedupe: "d2", max: 3 });
    await h.asks.answer(h.store.openAsks("graphite")[0]!.id, { action: "allow" });
    await h.choose(card().id, "all");
    expect(h.store.approvedMemories().get(GH)).toContain("From an outsider.");
    expect(h.view(card().id).proposal!.choices.find((c) => c.scope === "all")!.previous).toBe("From an outsider.");
  });

  it("warns on the card when a new line would fall past what a session reads of the index, in bytes not letters", async () => {
    h.folders.folders.set("home", { files: new Map(), index: `${"- é ééééééééééééééééééééééééééééééééééééééééééé\n".repeat(150)}${"é".repeat(9000)}\n` });
    await h.propose("home", { recommend: "clot" });
    expect(h.view(card().id).proposal!.choices[0]!.consequence).toContain("falls past");
    expect(h.view(card().id).proposal!.choices[1]!.consequence).not.toContain("falls past");
    expect(pastStartLimit(`${"x\n".repeat(200)}- [a](a.md)\n`, "a.md")).toBe(true);
    expect(pastStartLimit(`${"x\n".repeat(100)}- [a](a.md)\n`, "a.md")).toBe(false);
    expect(withEntry("", "a.md", "- [a](a.md)")).toBe("- [a](a.md)\n");
  });

  it("is retired by a rewind of its card without counting as a no, and can be proposed again", async () => {
    await h.propose("home");
    await h.asks.withdraw(card().id, "rewound");
    expect(h.store.improvements.get({ id: 1, revision: 1 })!.decision).toBe("withdrawn");
    h = harness(h.store, h.folders, h.clock);
    await h.service.repair();
    expect(h.cards()).toEqual([]);
    expect(ref(await h.propose("home")).id).toBe(2);
    expect(h.folders.writes).toEqual([]);
  });
});

describe("taking a change back", () => {
  it("proposes the inverse against what is there, links it, and keeps the same from coming straight back", async () => {
    await h.propose("home");
    await h.choose(card().id, "all");
    await h.memory.replicate();
    const ask = h.owner("home", "Undo the GitHub memory.");
    expect(ref(await h.service.undo("home", { proposal: 1, evidence: ask }))).toEqual({ id: 2, revision: 1 });
    expect(h.view(card().id).heading).toBe("Undo “Use gh for GitHub”?");
    expect(h.view(card().id).proposal!.choices.map((c) => c.scope)).toEqual(["all"]);
    // The card names what it takes back, not a number no card shows.
    expect(h.view(card().id).proposal!.reason).toBe("You asked me to undo this change.");
    const undoCard = card().id;
    await h.choose(undoCard, "all");
    expect(outcome(undoCard)!.outcome).toBe("Removed “Use gh for GitHub” for every Clot.");
    await h.memory.replicate();
    expect(h.store.approvedMemories().size).toBe(0);
    expect(h.folders.file("graphite", GH)).toBeUndefined();
    expect(pending("graphite")).toEqual([expect.stringContaining("was removed")]);
    expect(h.store.improvements.latest(1)!.reversedBy).toBe(2);
    expect(h.service.history("home")).toContain("applied for every Clot, undone since");
    const evidence = [h.owner("home", "Use gh for GitHub.")];
    expect(refused(await h.propose("home", { evidence: h.store.improvements.latest(1)!.sources.map((s) => s.id) }))).toContain("turned this down");
    expect(evidence).toHaveLength(1);
  });

  it("is also what /memory undo does for a shared one, which history then shows", async () => {
    await h.propose("home");
    await h.choose(card().id, "all");
    h.store.enqueue({ id: "cmd", clot: "home", text: "/memory undo", receivedAt: h.clock.now });
    await h.memory.undo("cmd");
    expect(h.store.improvements.latest(1)!.reversedBy).toBe(0);
    expect(h.service.history("home")).toContain("undone since");
  });
});

describe("what a change does to the Clot's own memory", () => {
  const undoByCommand = async () => {
    h.store.enqueue({ id: "cmd", clot: "home", text: "/memory undo", receivedAt: h.clock.now });
    await h.memory.undo("cmd");
    await h.memory.replicate();
  };
  const promote = async () => {
    h.folders.put("home", "github-cli.md", file("gh", "Use gh."));
    h.folders.folders.get("home")!.index = "- [gh](github-cli.md)\n";
    await h.propose("home", { text: "Use gh for everything." });
  };

  it("says that a shared choice replaces the Clot's own version, shows anew one saved since the card, and gives it back on undo", async () => {
    await h.propose("home");
    await h.choose(card().id, "all");
    await h.propose("home", { text: "Use gh twice." });
    const shared = card().id;
    await h.propose("home", { topic: "github-reviews", file: GH, text: "Use gh, except for reviews." });
    const own = h.cards("home").find((c) => c.id !== shared)!.id;
    await h.choose(own, "clot");
    await h.choose(shared, "all");
    expect(outcome(shared)!.outcome).toContain("changed since you saw this");
    expect(h.store.improvements.overrides("home").get(GH)).toContain("except for reviews");
    expect(h.view(card().id).proposal!.choices.find((c) => c.scope === "all")!.consequence).toContain("own version of it is replaced");
    await h.choose(card().id, "all");
    expect(h.store.improvements.overrides("home").has(GH)).toBe(false);
    await undoByCommand();
    expect(h.folders.file("home", GH)).toContain("except for reviews");
    expect(h.folders.file("graphite", GH)).not.toContain("twice");
  });

  it("asks the permission rules about the memory that would move away", async () => {
    await promote();
    h.denied.add("home/github-cli.md");
    await h.choose(card().id, "all");
    expect(h.view(card().id).warning).toContain("permission rule");
    expect(h.store.approvedMemories().size).toBe(0);
    expect(h.folders.writes).toEqual([]);
  });

  it("brings a moved memory back on /memory undo", async () => {
    await promote();
    await h.choose(card().id, "all");
    expect(h.folders.file("home", "github-cli.md")).toBeUndefined();
    await undoByCommand();
    expect(h.folders.file("home", "github-cli.md")).toContain("Use gh.");
    expect(h.folders.index("home")).toContain("](github-cli.md)");
    expect(h.folders.file("home", GH)).toBeUndefined();
  });

  it("brings it back by a reviewed inverse also when the shared memory said the same all along", async () => {
    await h.propose("graphite");
    await h.choose(card("graphite").id, "all");
    h.folders.put("home", "github-cli.md", file("Use gh for GitHub", "Old words.", "how to reach GitHub"));
    await h.propose("home", { file: "github-cli.md" });
    await h.choose(card().id, "all");
    expect(h.folders.file("home", "github-cli.md")).toBeUndefined();
    const ask = h.owner("home", "Undo that.");
    expect(ref(await h.service.undo("home", { proposal: 2, evidence: ask }))).toBeDefined();
    expect(h.view(card().id).proposal!.choices[0]!.consequence).toContain("comes back into Home's own memory");
    await h.choose(card().id, "all");
    expect(h.folders.file("home", "github-cli.md")).toContain("Old words.");
    expect(h.folders.file("home", GH)).toContain("authenticated");
  });

  it("finishes a removal that failed at the next pass, without waiting for another change", async () => {
    await promote();
    h.folders.failWrite.add("home");
    await h.choose(card().id, "all");
    expect(h.folders.file("home", "github-cli.md")).toBeDefined();
    h.folders.failWrite.delete("home");
    await h.memory.replicate();
    expect(h.folders.file("home", "github-cli.md")).toBeUndefined();
    expect(h.folders.index("home")).not.toContain("](github-cli.md)");
  });

  it("takes a dead line out of the index when the file is found gone already", async () => {
    h.folders.folders.set("home", { files: new Map(), index: "- [a](a.md)\n" });
    h.memory.journal("x", { clot: "home", file: "a.md", expect: "text", text: null });
    await h.memory.replicate();
    expect(h.folders.index("home")).not.toContain("](a.md)");
  });

  for (const later of [false, true]) {
    it(`takes back a write that stopped half-way${later ? " once the folder answers again" : ""}`, async () => {
      await h.propose("home");
      h.folders.afterWrite = () => {
        h.folders.afterWrite = undefined;
        if (later) h.folders.failWrite.add("home");
        throw new Error("the index could not be written");
      };
      await h.choose(card().id, "clot");
      expect(h.view(card().id).warning).toContain("Nothing changed.");
      h.folders.failWrite.clear();
      await h.memory.replicate();
      expect(h.folders.file("home", "github-cli.md")).toBeUndefined();
      expect(h.folders.index("home") ?? "").not.toContain("](github-cli.md)");
    });
  }

  it("lists each choice as its own memory is described", async () => {
    await h.propose("home");
    await h.choose(card().id, "all");
    await h.propose("graphite", { text: "Use gh, except for reviews.", description: "reviews aside" });
    expect(h.view(card("graphite").id).proposal!.choices.map((c) => c.listed)).toEqual(["Use gh for GitHub: reviews aside", "Use gh for GitHub: reviews aside"]);
  });

  it("does not revise past a no, and takes the new action with a revision", async () => {
    h.folders.put("home", "github-cli.md", file("gh", "Use gh."));
    await h.propose("home", { text: "Use gh for everything.", recommend: "clot" });
    const revised = { title: "Use gh for GitHub", reason: "You said so.", evidenceSummary: "Said.", recommend: "clot" as const, whyScope: "Here only." };
    expect(refused(await h.service.revise("home", 1, { ...revised, action: "remove" }))).toBe("");
    expect(h.view(card().id).heading).toBe("Forget “gh”?");
    h.service.feedback("home", { proposal: 1, message: h.owner("home", "Stop suggesting this."), feedback: "stop" });
    expect(refused(await h.service.revise("home", 1, { ...revised, action: "save", text: "Use gh." }))).toContain("stop suggesting");
  });

  it("asks for something said after a reversal, not only after the approval it reversed", async () => {
    await h.propose("home");
    await h.choose(card().id, "clot");
    const between = h.owner("home", "Lunch is at noon today.");
    await h.service.undo("home", { proposal: 1, evidence: h.owner("home", "Undo the GitHub memory.") });
    await h.choose(card().id, "clot");
    expect(refused(await h.propose("home", { evidence: [between] }))).toContain("turned this down");
    expect(refused(await h.propose("home", { evidence: [h.owner("home", "Actually, do use gh.")] }))).toBe("");
  });

  it("holds a turn while a file change of its own cannot be made", async () => {
    h.folders.folders.set("home", { files: new Map([["a.md", "text"]]), index: null });
    h.memory.journal("x", { clot: "home", file: "a.md", expect: "text", text: null });
    h.folders.failWrite.add("home");
    expect(await h.memory.ready("home")).toBe(false);
    h.folders.failWrite.delete("home");
    expect(await h.memory.ready("home")).toBe(true);
    expect(h.folders.file("home", "a.md")).toBeUndefined();
  });

  it("leaves a change journaled while its folder was being read for the next pass", async () => {
    h.folders.folders.set("home", { files: new Map([["a.md", "text"]]), index: null });
    h.folders.hang.add("home");
    const pass = h.memory.beforeTurn("home");
    await new Promise((resolve) => setImmediate(resolve));
    h.memory.journal("x", { clot: "home", file: "a.md", expect: "text", text: null });
    h.folders.release();
    await pass;
    expect(h.folders.file("home", "a.md")).toBe("text");
    await h.memory.replicate();
    expect(h.folders.file("home", "a.md")).toBeUndefined();
  });

  it("keeps a taking back while the next try cannot read the folder", async () => {
    await h.propose("home");
    h.folders.afterWrite = () => {
      h.folders.afterWrite = undefined;
      h.folders.failWrite.add("home");
      throw new Error("the index could not be written");
    };
    await h.choose(card().id, "clot");
    h.folders.failRead.add("home");
    await h.choose(card().id, "clot");
    h.folders.failRead.clear();
    h.folders.failWrite.clear();
    await h.memory.replicate();
    expect(h.folders.file("home", "github-cli.md")).toBeUndefined();
  });

  it("hides a version that a reviewed reversal gave back once /memory undo takes the reversal back", async () => {
    await h.propose("home");
    await h.choose(card().id, "all");
    await h.propose("home", { topic: "github-reviews", file: GH, text: "Use gh, except for reviews." });
    await h.choose(card().id, "clot");
    await h.propose("home", { text: "Use gh twice." });
    await h.choose(card().id, "all");
    await h.service.undo("home", { proposal: 3, evidence: h.owner("home", "Undo that.") });
    await h.choose(card().id, "all");
    expect(h.store.improvements.overrides("home").get(GH)).toContain("except for reviews");
    await undoByCommand();
    expect(h.store.improvements.overrides("home").has(GH)).toBe(false);
    expect(h.folders.file("home", GH)).toContain("twice");
  });

  it("shows anew a shared choice once the version it said it would replace is gone", async () => {
    await h.propose("home");
    await h.choose(card().id, "all");
    await h.propose("home", { topic: "github-reviews", file: GH, text: "Use gh, except for reviews." });
    await h.choose(card().id, "clot");
    await h.propose("home", { text: "Use gh twice." });
    const old = card().id;
    h.store.improvements.setOverride("home", GH, undefined, h.clock.now);
    await h.choose(old, "all");
    expect(outcome(old)!.outcome).toContain("changed since you saw this");
    expect(h.view(card().id).proposal!.choices.find((c) => c.scope === "all")!.consequence).not.toContain("own version");
  });

  it("does not revise into a second waiting card for the same action", async () => {
    h.folders.put("home", "github-cli.md", file("gh", "Use gh."));
    await h.propose("home", { text: "Use gh for everything." });
    await h.propose("home", { action: "remove", text: undefined });
    const revised = { title: "Use gh for GitHub", reason: "You said so.", evidenceSummary: "Said.", recommend: "clot" as const, whyScope: "Here only." };
    expect(refused(await h.service.revise("home", 1, { ...revised, action: "remove" }))).toContain("proposal #2");
  });

  it("does not show or apply an old question whose file name is a credential", async () => {
    const name = "global-clot-daemon-own-secret-value.md";
    await h.asks.open(h.legacy, "graphite", { file: name, text: file("legacy", "Plain.") }, { summary: "s", dedupe: "d", max: 3 });
    const id = h.store.openAsks("graphite")[0]!.id;
    expect(JSON.stringify(h.view(id))).not.toContain("daemon-own-secret-value");
    await h.asks.answer(id, { action: "allow" });
    expect(h.store.approvedMemories().size).toBe(0);
    expect(outcome(id)?.outcome ?? "").not.toContain("daemon-own-secret-value");
  });

  it("never passes on a credential from a question an earlier version left open", async () => {
    const text = file("legacy", "password: hunter22");
    await h.asks.open(h.legacy, "graphite", { file: GH, text }, { summary: "s", dedupe: "d", max: 3 });
    const id = h.store.openAsks("graphite")[0]!.id;
    expect(JSON.stringify(h.view(id))).not.toContain("hunter22");
    await h.asks.answer(id, { action: "allow" });
    expect(h.store.approvedMemories().size).toBe(0);
    expect(outcome(id)?.outcome ?? "").not.toContain("hunter22");
  });
});

describe("persistence", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
  const temp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-improve-"));
    dirs.push(dir);
    return dir;
  };
  const open = (dir: string) => new Store(path.join(dir, "clots.db"), { filesDir: path.join(dir, "files"), clapboardsDir: path.join(dir, "cb"), importDir: dir });

  it("keeps proposals, choices and history across a reopened database, and adds itself to an older one", async () => {
    const dir = temp();
    const old = new Database(path.join(dir, "clots.db"));
    old.exec("CREATE TABLE user_asks (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, clot TEXT NOT NULL, payload TEXT NOT NULL, summary TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', opened_at INTEGER NOT NULL, deadline INTEGER, dedupe TEXT NOT NULL, outsider INTEGER NOT NULL DEFAULT 0); PRAGMA user_version = 1;");
    old.close();
    let store = open(dir);
    let first = harness(store);
    await first.propose("home");
    await first.choose(first.cards()[0]!.id, "deny");
    await first.propose("graphite");
    store.close();

    store = open(dir);
    first = harness(store);
    expect(first.service.history("home")).toContain("declined");
    expect(first.cards("graphite")).toHaveLength(1);
    expect(first.view(first.cards("graphite")[0]!.id).heading).toContain("Use gh");
    store.close();
  });

  it("screens what it holds against credential shapes without refusing plain talk", () => {
    for (const text of ["ghp_abcdefghij1234567890", "sk-ant-api03-abcdefgh", "-----BEGIN RSA PRIVATE KEY-----", "password: s3cr3t!!", "https://u:p4ss@host/x", "Authorization: Bearer abcdef0123456789"]) expect(holdsSecret(text)).toBe(true);
    for (const text of ["Use the authenticated `gh` CLI for GitHub operations.", "Ask before sharing a password with anyone.", "The task-list is long.", "Token refresh is flaky on Tuesdays."]) expect(holdsSecret(text)).toBe(false);
  });
});

describe("a memory and the daemon's own values", () => {
  const env = { CLOTS_UI_DEV_HOST: "localhost", COMPOSIO_API_KEY: "ak_live_9d8c7b6a5f4e" };

  it("is proposed when it says an ordinary value of .env, and refused when it says a secret one", async () => {
    const mine = harness(new Store(":memory:"), new FakeFolders(), { now: 1_000_000 }, undefined, undefined, () => secretValues(env));
    const plain = await mine.propose("home", { topic: "dev-server", title: "Dev server", text: "The dev server is at http://localhost:3000.", description: "where the dev server is" });
    expect((plain as { refused?: string }).refused).toBeUndefined();
    expect(mine.cards("home")).toHaveLength(1);
    const leak = await mine.propose("home", { topic: "key", title: "Key", text: `Composio's key is ${env.COMPOSIO_API_KEY}.`, description: "a key" });
    expect((leak as { refused?: string }).refused).toContain("password, token or key");
    expect(mine.cards("home")).toHaveLength(1);
  });
});

describe("the folders of a test", () => {
  it("is never written to by a proposal that was only made", async () => {
    const folders = new FakeFolders();
    h = harness(new Store(":memory:"), folders);
    await h.propose("home");
    await h.service.repair();
    expect(folders.writes).toEqual([]);
  });
});
