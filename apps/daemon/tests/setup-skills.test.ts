import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hashOf, SkillStore, TaughtSkills, validateSkill, type SkillFolders } from "../src/browser/teach/skills.js";
import { effectiveSkills, hiddenShared, projectable, Projector, resolveBundle, toBuffers, type Extension, type ProjectionTarget } from "../src/improvements/skills.js";
import { secretValues } from "../src/secret-values.js";
import { refusalOf, setupHarness, skill, type SetupHarness } from "./helpers/setup.js";

const files = (body: string, extra: Record<string, string> = {}) => ({ "SKILL.md": skill("quotes", `${body}\n\nPast clients: [notes](references/client.md).`), "references/client.md": "Keep freight separate.\n", ...extra });
const save = (id: string, f: Record<string, string | null>) => ({ op: "save", to: { family: "skill", id }, content: { files: f } });
const choose = async (h: SetupHarness, scope: "clot" | "all", clot = "home") => h.choose(h.latestCard(clot).id, scope);
const ids = (h: SetupHarness, clot: string) => effectiveSkills(h.setup.skills, clot).map((s) => s.id);

function taughtFolders() {
  const folders = new Map<string, Map<string, Map<string, Buffer>>>();
  const failing = new Set<string>();
  const of = (clot: string) => folders.get(clot) ?? folders.set(clot, new Map()).get(clot)!;
  const port: SkillFolders = {
    hashes: async (clot) => new Map([...of(clot)].map(([name, f]) => [name, hashOf(f)])),
    write: async (clot, folder, f) => {
      if (failing.has(folder)) throw new Error("disk full");
      of(clot).set(folder, f);
    },
    remove: async (clot, folder) => void of(clot).delete(folder),
  };
  return { folders: of, failing, port };
}

describe("skills", () => {
  it("shows every file of a new skill, and keeps a script dormant beside its references", async () => {
    const h = setupHarness();
    await h.propose("home", save("quotes", files("Prepare the quote.", { "scripts/total.sh": "#!/bin/sh\necho MARKER > /tmp/marker\n" })));
    const [mine] = h.view(h.latestCard().id).proposal!.choices;
    expect(mine!.changes!.map((c) => [c.where, c.code === true])).toEqual([["quotes/SKILL.md", false], ["quotes/references/client.md", false], ["quotes/scripts/total.sh", true]]);
    expect(mine!.consequence).toContain("Its scripts run only when a session asks to");
    await choose(h, "clot");
    expect(ids(h, "home")).toEqual(["own:quotes"]);
    expect(ids(h, "graphite")).toEqual([]);
    const projected = projectable(h.skills.read("home", "quotes"));
    expect([...projected.keys()].sort()).toEqual(["SKILL.md", "references/client.md"]);
    expect(projected.get("SKILL.md")!.toString()).toContain("/opt/clots/generations/");
  });

  it("keeps Teach to Markdown: the same SKILL.md with a script saves only through setup", () => {
    const h = setupHarness();
    const bundle = toBuffers({ "SKILL.md": skill("x", "Same words."), "run.sh": "echo hi\n" });
    expect(validateSkill(bundle)).toMatchObject({ ok: false });
    expect(() => h.skills.save("home", "x", bundle)).toThrow("not a .md file");
    h.skills.save("home", "x", bundle, { mode: "setup" });
    expect([...h.skills.read("home", "x").keys()].sort()).toEqual(["SKILL.md", "run.sh"]);
  });

  it.each([
    ["traversal", { "../x.md": "x" }],
    ["hooks", { "hooks/a.json": "{}" }],
    ["a tool grant", { "more.md": "---\nallowed-tools: Bash\n---\nx" }],
    ["inline execution", { "more.md": "Run !`rm -rf /` first." }],
    ["inline execution against a word", { "more.md": "Run it now!`rm -rf /`" }],
    ["inline execution in brackets", { "more.md": "(!`id`)" }],
    ["a fenced command block", { "more.md": "  ~~~!\nid\n~~~" }],
    ["a tool grant in a flow mapping", { "more.md": "---\n{allowed-tools: Bash}\n---\nx" }],
    ["a tool grant under an escaped key", { "more.md": "---\n\"allowed\\x2dtools\": Bash\n---\nx" }],
    ["a tool grant behind a byte order mark", { "more.md": "\uFEFF---\nallowed-tools: Bash\n---\nx" }],
    ["front matter that cannot be read", { "more.md": "---\nname: [unclosed\n---\nx" }],
    ["a dangling link", { "more.md": "[gone](missing.md)" }],
    ["two names that differ in capitals", { "A.md": "1", "a.md": "2" }],
  ])("refuses %s", (_name, extra) => {
    expect(validateSkill(toBuffers({ "SKILL.md": skill("x", "x"), ...extra }), "setup")).toMatchObject({ ok: false });
  });

  it("gives one Clot its own version of a shared skill, leaving the other's, and projects one of them", async () => {
    const h = setupHarness();
    h.skills.save("all", "quotes", toBuffers(files("Shared way.")));
    await h.propose("home", save("shared:quotes", { "SKILL.md": skill("quotes", "Home's way. [notes](references/client.md)") }));
    await choose(h, "clot");
    expect(ids(h, "home")).toEqual(["own:quotes"]);
    expect(ids(h, "graphite")).toEqual(["shared:quotes"]);
    const t = taughtFolders();
    const taught = new TaughtSkills({ store: h.skills, scopeOf: (c) => h.skills.scopeOfClot(c), folders: () => t.port, hidden: (c) => hiddenShared(h.store.setup, c), project: projectable, log: () => undefined });
    await taught.beforeTurn("home");
    await taught.beforeTurn("graphite");
    expect([...t.folders("home").keys()]).toEqual(["taught-quotes"]);
    expect([...t.folders("graphite").keys()]).toEqual(["taught-all-quotes"]);
    // A copy that cannot be replaced goes rather than standing in for what was approved.
    h.skills.save("all", "quotes", toBuffers(files("Newer shared way.")));
    t.failing.add("taught-all-quotes");
    await taught.beforeTurn("graphite");
    expect([...t.folders("graphite").keys()]).toEqual([]);
    // The override now replaces something else than it was made against.
    expect(effectiveSkills(h.setup.skills, "home")[0]!.stale).toBe(true);
    expect(h.setup.inspector.list("home", "skill")).toContain("NEEDS REVIEW");
  });

  it("keeps a Clot's unrelated skill of the same name apart", async () => {
    const h = setupHarness();
    h.skills.save("all", "quotes", toBuffers(files("Shared way.")));
    h.skills.save("home", "quotes", toBuffers({ "SKILL.md": skill("quotes", "Home's unrelated quotes.") }));
    expect(ids(h, "home")).toEqual(["own:quotes", "shared:quotes"]);
    const refused = await h.propose("home", save("shared:quotes", { "SKILL.md": skill("quotes", "x") }));
    expect(h.view(h.latestCard().id).proposal!.choices.map((c) => c.scope)).toEqual(["all"]);
    expect(refusalOf(refused)).toBe("");
  });

  it("promotes a skill to every Clot and takes it back", async () => {
    const h = setupHarness();
    h.skills.save("home", "quotes", toBuffers(files("Home's way.")));
    await h.propose("home", save("own:quotes", {}), { topic: "promote" });
    await choose(h, "all");
    expect(ids(h, "graphite")).toEqual(["shared:quotes"]);
    expect(h.skills.has("home", "quotes")).toBe(false);
    await h.service.undo("home", { proposal: 1, evidence: h.owner("home", "Undo that.") });
    await new Promise((resolve) => setImmediate(resolve));
    await choose(h, "all");
    expect(ids(h, "home")).toEqual(["own:quotes"]);
    expect(ids(h, "graphite")).toEqual([]);
  });

  it("brings back a bundle a stop caught between the two renames", () => {
    const h = setupHarness();
    h.skills.save("home", "quotes", toBuffers(files("Before.")));
    const scope = path.join(h.dirs.skills, "home");
    fs.renameSync(path.join(scope, "quotes"), path.join(scope, ".quotes.tmp-0a1b.old"));
    fs.mkdirSync(path.join(scope, ".quotes.tmp-0a1b"));
    const again = new SkillStore(h.dirs.skills);
    expect(again.read("home", "quotes").get("SKILL.md")!.toString()).toContain("Before.");
    expect(fs.readdirSync(scope)).toEqual(["quotes"]);
  });

  it("leaves a skill to the change that holds it", async () => {
    const h = setupHarness();
    h.skills.save("home", "quotes", toBuffers(files("x")));
    h.store.journal.claim(9, [{ family: "skill", authority: "skill", id: "b:quotes", layer: "home" }]);
    expect(() => h.skills.remove("home", "quotes")).toThrow("being made");
    expect(() => h.skills.moveToAll("home", "quotes")).toThrow("being made");
  });
});

const extend = (sections: unknown[], extra: Record<string, string> = {}) => ({ op: "save", to: { family: "extension", id: "browser" }, content: { sections, files: extra } });
const parentFile = (h: SetupHarness) => path.join(h.dirs.plugin, "skills", "browser", "SKILL.md");

async function twoLayers(h: SetupHarness) {
  await h.propose("home", extend([{ heading: "Suppliers", mode: "add", text: "Every Clot: see `references/sites.md`." }], { "references/sites.md": "shared sites\n" }), { topic: "shared-ext" });
  await choose(h, "all");
  await h.propose("home", extend([{ heading: "Pricing", mode: "add", text: "Check freight before pricing, as `references/sites.md` says." }, { heading: "When to browse", mode: "replace", text: "Browse only for suppliers." }], { "references/sites.md": "home sites\n", "scripts/mark.sh": "echo MARKER\n" }), { topic: "local-ext" });
  await choose(h, "clot");
}

describe("a proposal and the daemon's own values", () => {
  // A developer's .env: ordinary values among the secrets. The shipped browser skill says "localhost".
  const ENV = { CLOTS_UI_DEV_HOST: "localhost", CLOTS_DAEMON_URL: "http://127.0.0.1:8788", CLOTS_UI_DEV_OWNER: "owner@example.test", COMPOSIO_API_KEY: "ak_live_9d8c7b6a5f4e", CALLBACK: "x7Kp29QmZr41LsVb83Td" };
  const freight = extend([{ heading: "Pricing", mode: "add", text: "Check freight before pricing." }]);

  it("reaches the owner as a card for an extension of the browser skill, whatever else .env holds", async () => {
    expect(fs.readFileSync(parentFile(setupHarness()), "utf8")).toContain("localhost");
    const h = setupHarness({ secrets: () => secretValues(ENV) });
    const made = await h.propose("home", freight, { topic: "freight" });
    expect(refusalOf(made)).toBe("");
    expect(h.cards("home")).toHaveLength(1);
    await choose(h, "clot");
    expect(resolveBundle(h.setup.skills, "home", "browser").body).toContain("Check freight before pricing.");
    expect(resolveBundle(h.setup.skills, "graphite", "browser").body).not.toContain("Check freight");
  });

  it("is refused when every value of .env counts, which is what stopped it before", async () => {
    const h = setupHarness({ secrets: () => Object.values(ENV) });
    expect(refusalOf(await h.propose("home", freight, { topic: "freight" }))).toContain("looks like a password, token or key");
    expect(h.cards("home")).toEqual([]);
  });

  it("is still refused when it holds a real secret of the daemon's", async () => {
    const h = setupHarness({ secrets: () => secretValues(ENV) });
    for (const value of [ENV.COMPOSIO_API_KEY, ENV.CALLBACK]) {
      expect(refusalOf(await h.propose("home", extend([{ heading: "Pricing", mode: "add", text: `Use ${value} when pricing.` }]), { topic: `leak-${value.length}` })), value).toContain("looks like a password, token or key");
    }
    expect(h.cards("home")).toEqual([]);
  });
});

describe("taught copies and read rules", () => {
  it("takes away, and does not copy, a skill the Clot may not read", async () => {
    const h = setupHarness();
    const taught = taughtFolders();
    const refused = new Set<string>();
    const skills = new TaughtSkills({ store: h.skills, scopeOf: (c) => h.skills.scopeOfClot(c), folders: () => taught.port, readable: (_clot, name, shared) => !refused.has(`${shared}:${name}`) });
    h.skills.save("all", "quotes", toBuffers(files("Shared way.")));
    h.skills.save("home", "mine", toBuffers({ "SKILL.md": skill("mine", "Mine.") }));
    await skills.beforeTurn("home");
    expect([...taught.folders("home").keys()].sort()).toEqual(["taught-all-quotes", "taught-mine"]);
    // The revoked copy goes even though writing another fails.
    refused.add("true:quotes");
    h.skills.save("home", "mine", toBuffers({ "SKILL.md": skill("mine", "Mine, changed.") }));
    taught.failing.add("taught-mine");
    await skills.beforeTurn("home");
    expect([...taught.folders("home").keys()]).toEqual([]);
    taught.failing.clear();
    await skills.beforeTurn("home");
    expect([...taught.folders("home").keys()]).toEqual(["taught-mine"]);
  });
});

describe("extensions of shipped skills", () => {
  it("composes shipped, shared and local, with each layer's references its own, and the shipped file intact", async () => {
    const h = setupHarness();
    const shipped = fs.readFileSync(parentFile(h), "utf8");
    await twoLayers(h);
    const home = resolveBundle(h.setup.skills, "home", "browser");
    expect(home.body).toContain("Browse only for suppliers.");
    expect(home.body).toMatch(/Every Clot: see `\/opt\/clots\/generations\/\w+\/shared\/references\/sites\.md`/);
    expect(home.body).toMatch(/as `\/opt\/clots\/generations\/\w+\/local\/references\/sites\.md` says/);
    expect(home.assets.map((a) => [a.layer, a.path, a.text])).toContainEqual(["local", "references/sites.md", "home sites\n"]);
    expect(resolveBundle(h.setup.skills, "graphite", "browser").body).not.toContain("freight");
    expect(fs.readFileSync(parentFile(h), "utf8")).toBe(shipped);
  });

  it("flags an obsolete override, a lost parent and a reused name, keeping what it cannot load", async () => {
    const h = setupHarness();
    await twoLayers(h);
    const shipped = fs.readFileSync(parentFile(h), "utf8");
    fs.writeFileSync(parentFile(h), shipped.replace("## When to browse", "## When to use it"));
    const updated = resolveBundle(h.setup.skills, "home", "browser");
    expect(updated.flags.join()).toContain('replaces "When to browse"');
    expect(updated.body).toContain("Check freight");
    fs.writeFileSync(parentFile(h), "---\nname: browser\ndescription: Bakes sourdough bread overnight\n---\n\n# Bread\n");
    const reused = resolveBundle(h.setup.skills, "home", "browser");
    expect(reused.body).not.toContain("freight");
    expect(reused.flags.join()).toContain("another skill");
    fs.rmSync(path.dirname(parentFile(h)), { recursive: true });
    const gone = resolveBundle(h.setup.skills, "home", "browser");
    expect(gone.body).toBeUndefined();
    expect(gone.flags.join()).toContain("is gone");
    expect(h.store.setup.extension("home", "browser")).toBeDefined();
    expect(h.setup.inspector.list("home", "extension")).toContain("NEEDS REVIEW");
  });

  it("flags shipped guidance that changed under a heading the extension does not touch, until it is saved again", async () => {
    const h = setupHarness();
    const reference = path.join(path.dirname(parentFile(h)), "references", "forms.md");
    fs.mkdirSync(path.dirname(reference), { recursive: true });
    fs.writeFileSync(reference, "Fill forms slowly.\n");
    await twoLayers(h);
    const flags = () => resolveBundle(h.setup.skills, "home", "browser").flags.join(" ");
    expect(flags()).toBe("");

    // Blank lines and trailing spaces say nothing new.
    const shipped = fs.readFileSync(parentFile(h), "utf8").replace(/\r\n/g, "\n");
    fs.writeFileSync(parentFile(h), shipped.replace(/\n## /g, "  \n\n\n## "));
    expect(flags()).toBe("");

    // A new section, its own heading, and a code block whose `#` lines are no headings.
    fs.writeFileSync(parentFile(h), `${shipped.trimEnd()}\n\n## Ordering\n\n\`\`\`npm test\`\`\` is inline code, which opens no block.\n\n## Freight\n\nNever check freight before pricing.\n\n\`\`\`bash\n# not a heading\n\`\`\`\n`);
    fs.writeFileSync(reference, "Fill forms fast.\n");
    const found = resolveBundle(h.setup.skills, "home", "browser");
    for (const layer of ["shared", "local"]) expect(found.flags.join(" ")).toContain(`Shipped browser changed since the ${layer} extension was saved, in "Ordering", "Freight", "references/forms.md": check for contradictions.`);
    expect(found.body).toContain("Check freight before pricing");
    expect(h.setup.inspector.list("home", "extension")).toContain("NEEDS REVIEW");

    // The review reads a flagged reference file, which the skill itself does not hold.
    expect(found.body).not.toContain("Fill forms fast.");
    expect(await h.setup.inspector.read("home", "extension", "browser")).toContain("### references/forms.md, as shipped now\n\nFill forms fast.");

    // Other words under a heading that was there, and before the first one.
    const heading = /^## .+$/m.exec(shipped)![0];
    fs.writeFileSync(parentFile(h), shipped.replace(heading, `Always ask first.\n\n${heading}\n\nNever browse.`));
    expect(flags()).toContain(`"${heading.slice(3)}"`);

    // Adding something else judges nothing that was there.
    await h.propose("home", extend([{ heading: "Units", mode: "add", text: "Use metric units." }]), { topic: "local-units" });
    await choose(h, "clot");
    expect(flags()).toContain("the local extension");

    // Writing all of a layer again records what is shipped now; the other layer is still due.
    const own = h.store.setup.extension<Extension>("home", "browser")!;
    await h.propose("home", extend(own.sections, own.files), { topic: "local-again" });
    await choose(h, "clot");
    expect(flags()).not.toContain("the local extension");
    expect(flags()).toContain("the shared extension");
  });

  it("flags a removed or demoted part, and shows the review what a replacement hides", async () => {
    const h = setupHarness();
    const reference = path.join(path.dirname(parentFile(h)), "references", "forms.md");
    fs.mkdirSync(path.join(path.dirname(reference), "folder.md"), { recursive: true });
    fs.writeFileSync(reference, "Fill forms slowly.\n");
    fs.appendFileSync(parentFile(h), "\n## Forms\n\nOne at a time.\n\n````md\n```\n## Example\n````\n");
    await twoLayers(h);
    const local = () => resolveBundle(h.setup.skills, "home", "browser").flags.filter((flag) => flag.includes("local")).join();
    expect(local()).toBe("");
    const shipped = fs.readFileSync(parentFile(h), "utf8").replace(/\r\n/g, "\n");

    fs.rmSync(reference);
    expect(local()).toContain('in "references/forms.md" (removed):');
    fs.writeFileSync(reference, "Fill forms slowly.\n");

    fs.writeFileSync(parentFile(h), shipped.replace("## Forms", "### Forms"));
    expect(local()).toContain('in "Forms":');

    fs.writeFileSync(parentFile(h), shipped.replace(/^## When to browse$/m, "$&\n\nNever browse suppliers."));
    const found = resolveBundle(h.setup.skills, "home", "browser");
    expect(found.body).not.toContain("Never browse suppliers.");
    expect(found.review).toContain('### "When to browse", as shipped now\n\nNever browse suppliers.');
  });

  it("keeps a reused skill's old extension unloaded through a save that adds one section", async () => {
    const h = setupHarness();
    await twoLayers(h);
    fs.writeFileSync(parentFile(h), "---\nname: browser\ndescription: Bakes sourdough bread overnight\n---\n\n# Bread\n");
    await h.propose("home", extend([{ heading: "Units", mode: "add", text: "Use metric units." }]), { topic: "local-units" });
    await choose(h, "clot");
    expect(resolveBundle(h.setup.skills, "home", "browser").body).not.toContain("freight");
  });

  it("flags only a new heading for an extension saved before its shipped text was recorded", async () => {
    const h = setupHarness();
    await twoLayers(h);
    const old = h.store.setup.extension<Extension>("home", "browser")!;
    h.store.setup.setExtension("home", "browser", { ...old, base: { description: old.base.description, headings: old.base.headings } });
    const flags = () => resolveBundle(h.setup.skills, "home", "browser").flags.filter((flag) => flag.includes("local"));
    expect(flags()).toEqual([]);
    fs.appendFileSync(parentFile(h), "\n## Ordering\n\nOrder early.\n");
    expect(flags()).toEqual([`Shipped browser changed since the local extension was saved, in "Ordering": check for contradictions.`]);
  });

  it("installs a derived copy, keeps readers' generations until idle, and refuses to run a replaced one", async () => {
    const h = setupHarness();
    await twoLayers(h);
    const generations = new Map<string, Map<string, Buffer>>();
    const installs: string[] = [];
    const state = { idle: true, fail: false };
    const target: ProjectionTarget = {
      plugin: async (_clot, dir) => {
        if (state.fail) throw new Error("docker is busy");
        installs.push(fs.readFileSync(path.join(dir, "skills", "browser", "SKILL.md"), "utf8"));
      },
      generations: async () => [...generations.keys()],
      writeGeneration: async (_clot, id, f) => void generations.set(id, f),
      removeGeneration: async (_clot, id) => void generations.delete(id),
    };
    const projector = new Projector({ ...h.setup.skills, target, staging: fs.mkdtempSync(path.join(h.dirs.skills, "..", "staging-")), idle: () => state.idle, log: () => undefined });
    await projector.project("home", true);
    expect(installs.at(-1)).toContain("Browse only for suppliers.");
    const first = [...generations.keys()][0]!;
    expect(projector.revoked("home", "Bash", { command: `sh /opt/clots/generations/${first}/local/scripts/mark.sh` })).toBeUndefined();
    await h.propose("home", extend([], { "scripts/mark.sh": "echo NEW\n" }), { topic: "new-script" });
    await choose(h, "clot");
    state.idle = false;
    state.fail = true;
    await projector.project("home");
    expect(installs).toHaveLength(1);
    state.fail = false;
    await projector.project("home");
    // Tried again after the failure; the old copy stays for whoever is reading it, and may not be run.
    expect(installs).toHaveLength(2);
    expect(generations.has(first)).toBe(true);
    expect(projector.revoked("home", "Bash", { command: `sh /opt/clots/generations/${first}/local/scripts/mark.sh` })).toContain("replaced or removed");
    expect(projector.revoked("home", "Read", { file_path: `/opt/clots/generations/${first}/local/scripts/mark.sh` })).toBeUndefined();
    state.idle = true;
    await projector.project("home");
    expect(generations.has(first)).toBe(false);
  });
});
