import { describe, expect, it } from "vitest";
import { rulesPrompt } from "../src/import/rules.js";
import { coverage } from "../src/improvements/guidance.js";
import { applyRules, callsOf } from "../src/permissions/gate.js";
import { FakeFolders } from "./helpers/folders.js";
import { refusalOf, setupHarness, type SetupHarness } from "./helpers/setup.js";

const STYLE = { path: "style.md", text: "---\npaths:\n  - src/**\n---\nUse tabs.\n\nNever rename public functions.\n" };
const PUBLISH = { path: "publish.md", text: "Ask before publishing.\n" };
const prompt = (h: SetupHarness, clot: string) => rulesPrompt(h.setup.guidance.rules(clot));
const save = (id: string, text: string) => ({ op: "save", to: { family: "guidance", id }, content: { text } });
const remove = (id: string) => ({ op: "remove", from: { family: "guidance", id } });
const choose = async (h: SetupHarness, scope: "clot" | "all", clot = "home") => h.choose(h.latestCard(clot).id, scope);

describe("startup rules through shared and private layers", () => {
  it("hides an imported rule for one Clot only, keeping it for the others and for the importer", async () => {
    const h = setupHarness({ imported: [STYLE, PUBLISH] });
    await h.propose("home", remove("imported:style.md"));
    const [mine] = h.view(h.latestCard().id).proposal!.choices;
    expect(mine!.consequence).toContain("Every other Clot keeps it");
    await choose(h, "clot");
    expect(prompt(h, "home")).not.toContain("Use tabs");
    expect(prompt(h, "home")).toContain("Ask before publishing");
    expect(prompt(h, "graphite")).toContain("Use tabs");
    expect(h.imported[0]!.text).toContain("Use tabs");
  });

  it("replaces one for every Clot, keeping its path limit and the unrelated paragraph, and tells the running sessions", async () => {
    const h = setupHarness({ imported: [STYLE] });
    await h.propose("home", save("imported:style.md", "Use two spaces.\n\nNever rename public functions."));
    await choose(h, "all");
    expect(prompt(h, "graphite")).toContain("Only for files matching: src/**\nUse two spaces.");
    expect(h.service.pendingDeliveries("graphite").map((d) => d.text).join()).toContain("Use two spaces");
    expect(h.service.pendingDeliveries("home").map((d) => d.text).join()).toContain("Use two spaces");
  });

  it("shows the files a rule is limited to on both sides, when only they change", async () => {
    const h = setupHarness({ imported: [STYLE] });
    await h.propose("home", { op: "save", to: { family: "guidance", id: "imported:style.md" }, content: { text: "Use tabs.\n\nNever rename public functions.", paths: [] } });
    const [change] = h.view(h.latestCard().id).proposal!.choices[0]!.changes!;
    expect(change!.before).toContain("Applies to: src/**");
    expect(change!.after).toContain("Applies to: every file");
  });

  it("keeps a Clot's own version when it makes a shared change, names what it displaces and gives it back on undo", async () => {
    const h = setupHarness({ imported: [STYLE] });
    await h.propose("graphite", save("imported:style.md", "Graphite uses spaces."), { topic: "graphite-style" });
    await choose(h, "clot", "graphite");
    await h.propose("home", save("imported:style.md", "Home uses tabs of four."), { topic: "home-style" });
    await choose(h, "clot");
    await h.propose("home", save("imported:style.md", "Everyone uses tabs."), { topic: "all-style" });
    const all = h.view(h.latestCard().id).proposal!.choices.find((c) => c.scope === "all")!;
    expect(all.consequence).toContain("Home's own version of it is replaced");
    await choose(h, "all");
    expect(prompt(h, "home")).toContain("Everyone uses tabs.");
    // The other Clot's own version stays theirs.
    expect(prompt(h, "graphite")).toContain("Graphite uses spaces.");
    await h.service.undo("home", { proposal: 3, evidence: h.owner("home", "Undo that.") });
    await new Promise((resolve) => setImmediate(resolve));
    await choose(h, "all");
    expect(prompt(h, "home")).toContain("Home uses tabs of four.");
    expect(prompt(h, "graphite")).toContain("Graphite uses spaces.");
    // Each is told what its rules hold now, whichever version that is.
    expect(h.service.pendingDeliveries("home").at(-1)!.text).toContain("Home uses tabs of four.");
    expect(h.service.pendingDeliveries("graphite").at(-1)!.text).toContain("Graphite uses spaces.");
  });

  it("sets aside a replacement whose base was re-imported or removed, and offers it for review", async () => {
    const h = setupHarness({ imported: [{ ...STYLE }] });
    await h.propose("home", save("imported:style.md", "Use two spaces."));
    await choose(h, "clot");
    h.imported[0]!.text = "Use four spaces.\n";
    expect(prompt(h, "home")).toContain("Use four spaces.");
    expect(h.setup.guidance.effective("home").detached).toEqual(["imported:style.md"]);
    const listed = h.setup.inspector.list("home", "guidance");
    expect(listed).toContain("NEEDS REVIEW");
    h.imported.length = 0;
    expect(h.setup.guidance.effective("home").detached).toEqual(["imported:style.md"]);
    // The daemon's observation is what upkeep cites; it supports no permission change.
    const id = /evidence id (obs:\w+)/.exec(h.setup.inspector.list("home", "guidance"))![1]!;
    const refused = await h.propose("home", { op: "save", to: { family: "permission", id: "Bash(npm publish:*)" }, content: { action: "ask" } }, { evidence: [id] });
    expect(refusalOf(refused)).toContain("only upkeep");
  });

  it("leaves a rule the Clot may not read out of its prompt and its listing", async () => {
    const h = setupHarness({ imported: [STYLE, PUBLISH], permissions: [{ rule: "Read(//guidance/rules/publish.md)", action: "deny", clot: "home" }] });
    expect(prompt(h, "home")).not.toContain("publishing");
    expect(h.setup.inspector.list("home", "guidance")).not.toContain("publish.md");
    expect(await h.setup.inspector.inspect("home", { what: "read", family: "guidance", id: "imported:publish.md" })).toContain("no guidance by that id");
    expect(prompt(h, "graphite")).toContain("publishing");
  });
});

describe("enforcement", () => {
  const toRule = { op: "move", from: { family: "guidance", id: "imported:publish.md" }, to: { family: "permission", id: "Bash(npm publish:*)" }, content: { action: "ask" } };
  const hit = (h: SetupHarness, clot: string, command: string) => applyRules(h.rules.forClot(clot), callsOf("Bash", { command }, { cwd: "/workspace" }))?.action;

  it("says what a rule covers and keeps the words where it does not cover everything", async () => {
    const h = setupHarness({ imported: [PUBLISH] });
    await h.propose("home", toRule);
    const [mine] = h.view(h.latestCard().id).proposal!.choices;
    expect(mine!.coverage!.uncovered).toEqual(["the same thing done by a script or another program"]);
    expect(mine!.consequence).toContain("The guidance stays");
    await choose(h, "clot");
    expect(h.config.current.permissions).toEqual([{ rule: "Bash(npm publish:*)", action: "ask", clot: "home" }]);
    expect(prompt(h, "home")).toContain("Ask before publishing");
    expect(hit(h, "home", "npm publish")).toBe("ask");
    expect(hit(h, "graphite", "npm publish")).toBeUndefined();
  });

  it("retires the words only when the rule covers the only way", async () => {
    const h = setupHarness({ imported: [PUBLISH] });
    expect(coverage("Clots(merge_pull_request)")).toEqual({ covered: ["the daemon's merge_pull_request tool, the only way to do this"], uncovered: [] });
    await h.propose("home", { ...toRule, to: { family: "permission", id: "Clots(merge_pull_request)" } });
    await choose(h, "clot");
    expect(prompt(h, "home")).not.toContain("publishing");
    expect(prompt(h, "graphite")).toContain("publishing");
  });

  it.each(["Composio(LINEAR_UPDATE_*)", "Mcp(docs:*)", "Browser(*.chase.com)", "mcp__clots__email_send", "Delete(~/exports/**)", "Write(/etc/**)"])("keeps the words beside %s, which is not the only way", async (rule) => {
    const h = setupHarness({ imported: [PUBLISH] });
    await h.propose("home", { ...toRule, to: { family: "permission", id: rule } });
    const [mine] = h.view(h.latestCard().id).proposal!.choices;
    expect(mine!.coverage!.uncovered).not.toEqual([]);
    expect(mine!.consequence).toContain("The guidance stays");
    await choose(h, "clot");
    expect(prompt(h, "home")).toContain("publishing");
  });

  it("keeps a deny over the new ask, and never grants: a shared rule offers no private lifting", async () => {
    const h = setupHarness({ permissions: [{ rule: "Bash(npm publish:*)", action: "deny" }] });
    await h.propose("home", { op: "save", to: { family: "permission", id: "Bash(npm publish:*)" }, content: { action: "ask" } });
    await choose(h, "clot");
    expect(hit(h, "home", "npm publish")).toBe("deny");
    await h.propose("home", { op: "remove", from: { family: "permission", id: "Bash(npm publish:*)" } }, { topic: "lift" });
    // Removing it for Home says it is left out of the shared one too: nothing is allowed, and the others keep the deny.
    const [mine] = h.view(h.latestCard().id).proposal!.choices;
    expect(mine!.consequence).toContain("left out of the rule every Clot has");
    await choose(h, "clot");
    expect(hit(h, "home", "npm publish")).toBeUndefined();
    expect(hit(h, "graphite", "npm publish")).toBe("deny");
  });

  it("leaves one Clot out of a shared rule without allowing anything, keeping what still binds it", async () => {
    const h = setupHarness({ permissions: [{ rule: "Bash(npm publish:*)", action: "ask" }, { rule: "Bash(npm publish --force:*)", action: "deny" }] });
    await h.propose("home", { op: "remove", from: { family: "permission", id: "Bash(npm publish:*)" } });
    const [mine] = h.view(h.latestCard().id).proposal!.choices;
    expect(mine!.consequence).toContain("left out of the rule every Clot has");
    expect(mine!.consequence).toContain("deny Bash(npm publish --force:*)");
    await choose(h, "clot");
    expect(hit(h, "home", "npm publish")).toBeUndefined();
    expect(hit(h, "home", "npm publish --force")).toBe("deny");
    expect(hit(h, "graphite", "npm publish")).toBe("ask");
    expect(h.rules.forClot("home").ask).toEqual([]);
    // The configuration is as it was: nothing was granted, and Settings still lists the rule for every Clot.
    expect(h.config.current.permissions).toHaveLength(2);
    // A rule made stricter binds the Clot again: the exemption was from what it was.
    await h.edits.swap(undefined, "Bash(npm publish:*)", "ask", { action: "deny" });
    expect(hit(h, "home", "npm publish")).toBe("deny");
  });

  it("holds every call to a rule as soon as it is written, and only then takes the words away", async () => {
    const h = setupHarness({ imported: [PUBLISH] });
    const held = () => applyRules(h.rules.forClot("home"), [{ kind: "clots", tool: "merge_pull_request" }])?.action;
    await h.propose("home", { ...toRule, to: { family: "permission", id: "Clots(merge_pull_request)" } });
    expect(held()).toBeUndefined();
    expect(prompt(h, "home")).toContain("Ask before publishing");
    await choose(h, "clot");
    expect(h.proposal(1)).toMatchObject({ decision: "approved", effect: "applied" });
    expect(held()).toBe("ask");
    expect(prompt(h, "home")).not.toContain("publishing");
  });

  it("takes back no single part of the change with the permissions undo", async () => {
    const h = setupHarness({ imported: [PUBLISH] });
    await h.propose("home", { ...toRule, to: { family: "permission", id: "Clots(merge_pull_request)" } });
    await choose(h, "clot");
    h.edits.keepUndo("home", { clot: "home", rule: "Clots(merge_pull_request)", before: null, after: { rule: "Clots(merge_pull_request)", action: "ask", clot: "home" } });
    expect(await h.edits.undo("home")).toMatchObject({ ok: false, error: expect.stringContaining("proposal #1") });
    expect(h.config.current.permissions).toHaveLength(1);
  });

  it("asks anew when the rule changed in Settings meanwhile", async () => {
    const h = setupHarness();
    await h.propose("home", { op: "save", to: { family: "permission", id: "Bash(npm publish:*)" }, content: { action: "ask" } });
    await h.edits.swap("home", "Bash(npm publish:*)", undefined, { action: "deny" });
    await choose(h, "clot");
    expect(h.proposal(1)).toMatchObject({ revision: 2, decision: "pending" });
    expect(h.config.current.permissions).toEqual([{ rule: "Bash(npm publish:*)", action: "deny", clot: "home" }]);
  });
});

describe("memory a rule denies", () => {
  const files = new Map([
    ["secret.md", "SECRET-SENTINEL\n"],
    ["open.md", "Open. [s](secret.md)\n"],
    ["plain.md", "Plain.\n"],
  ]);
  const denied = () => {
    const h = setupHarness({ permissions: [{ rule: "Read(//var/lib/clots/memory/secret.md)", action: "deny", clot: "home" }] });
    (h.folders as FakeFolders).folders.set("home", { files: new Map(files), index: "" });
    return h;
  };

  it("is not read by a setup look, nor shown or named by a setup change", async () => {
    const h = denied();
    const look = await h.setup.inspector.inspect("home", { what: "read", family: "memory", id: "secret.md" });
    expect(look).toBe("There is no memory by that id.");
    expect(await h.setup.inspector.inspect("home", { what: "read", family: "memory", id: "secret" })).toBe(look);
    expect(await h.setup.inspector.inspect("home", { what: "read", family: "memory", id: "plain.md" })).toContain("Plain.");
    const moved = await h.propose("home", { op: "move", from: { family: "memory", id: "secret.md" }, to: { family: "skill", id: "s" }, content: { files: { "SKILL.md": "---\nname: s\ndescription: d\n---\nx\n" } } });
    expect(refusalOf(moved)).toContain("there is no memory by that name");
    const over = await h.propose("home", { op: "save", to: { family: "memory", id: "secret.md" }, content: { text: "Mine." } });
    expect(refusalOf(over)).toContain("cannot be saved from here");
    expect(h.cards("home")).toEqual([]);
    expect(JSON.stringify([moved, over])).not.toContain("SENTINEL");
  });

  it("keeps the name of a denied file out of why a linked one stays", async () => {
    const h = setupHarness({ permissions: [{ rule: "Read(//var/lib/clots/memory/open.md)", action: "deny", clot: "home" }] });
    (h.folders as FakeFolders).folders.set("home", { files: new Map([["target.md", "T\n"], ["open.md", "[t](target.md)\n"]]), index: "" });
    const said = refusalOf(await h.propose("home", { op: "remove", from: { family: "memory", id: "target.md" } }));
    expect(said).toContain("another file links to target.md");
    expect(said).not.toContain("open.md");
  });
});
