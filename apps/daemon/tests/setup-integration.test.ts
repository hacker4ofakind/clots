import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { containerName, runArgs } from "../src/agent/container.js";
import { lockDecision, DAEMON_TOOL_SERVER } from "../src/agent/command-check.js";
import { DockerMemoryFolders, type FolderChange, type MemoryFolders } from "../src/agent/memory-folder.js";
import { WORKER_TOOL_SERVER } from "../src/agent/tool-server.js";
import { SdkRunner } from "../src/agent/runner.js";
import { AUDIT_CAP, estimateTokens, planBudget, TurnGuard } from "../src/audit/budget.js";
import { OPUS } from "../src/models.js";
import { confinedToolSpecs, confinedToolTokens } from "../src/audit/tool-specs.js";
import { confinedTools, type ConfinedContext, type ConfinedDeps } from "../src/audit/tools.js";
import { CLAIM_MS, Inventory, WEEK_MS } from "../src/audit/inventory.js";
import { auditPrompt } from "../src/agent/prompts.js";
import { composioHandler } from "../src/composio/intake.js";
import { recipeMapper } from "../src/composio/recipe.js";
import { rulesPrompt } from "../src/import/rules.js";
import { setupTools } from "../src/improvements/setup-tools.js";
import { memoryTools } from "../src/improvements/tools.js";
import { effectiveSkills, dockerProjection, Projector, resolveBundle, toBuffers, type ProjectionTarget } from "../src/improvements/skills.js";
import { applyRules, callsOf } from "../src/permissions/gate.js";
import { ComposioRecipeSchema } from "../src/rulebook.js";
import { genericMapper } from "../src/sources/generic.js";
import { Store } from "../src/store.js";
import { auditHarness } from "./helpers/audit.js";
import { modelServer } from "./helpers/model-server.js";
import { FakeFolders } from "./helpers/folders.js";
import { acme, makeDirs, refusalOf, scriptedProvider, setupEnv, setupHarness, skill, type SetupHarness } from "./helpers/setup.js";

// Named cases of the stage's manual checklist: `pnpm --filter @clots/daemon exec vitest run tests/setup-integration.test.ts
// -t MV-06`. With `CLOTS_DOCKER_TESTS=1` memory and skill copies are written into disposable containers of the built image;
// without it, into folders held here. The model and the provider are scripted either way.
const enabled = process.env.CLOTS_DOCKER_TESTS === "1";
const image = process.env.CLOTS_TEST_IMAGE ?? "clots-clot:dev";
const CLOTS = ["mvhome", "mvwork"];

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const inContainer = (clot: string, script: string) => docker("exec", containerName(clot), "sh", "-c", script);
const remove = (clot: string) => {
  const name = containerName(clot);
  for (const args of [["rm", "-f", name], ["network", "rm", `${name}-net`], ["volume", "rm", "-f", `${name}-home`, `${name}-work`, `${name}-memory`]]) {
    try {
      docker(...args);
    } catch {
      // It was not there.
    }
  }
};

beforeAll(() => {
  if (!enabled) return;
  for (const clot of CLOTS) {
    remove(clot);
    const name = containerName(clot);
    docker("network", "create", `${name}-net`);
    docker(...runArgs({ name, image, workspace: `${name}-work` }));
  }
}, 240_000);
afterAll(() => {
  if (enabled) for (const clot of CLOTS) remove(clot);
}, 120_000);

/** Memory folders, real or held here, whose writes a test can make fail. */
class Folders implements MemoryFolders {
  fail = new Set<string>();
  constructor(private inner: MemoryFolders = enabled ? new DockerMemoryFolders() : new FakeFolders()) {}
  read(clot: string) {
    return this.inner.read(clot);
  }
  async write(clot: string, change: FolderChange) {
    if (this.fail.has(clot)) throw new Error("the container is not answering");
    await this.inner.write(clot, change);
  }
  async seed(clot: string, put: Record<string, string>, index: string) {
    const have = [...((await this.inner.read(clot))?.files.keys() ?? [])];
    await this.inner.write(clot, { put, remove: have.filter((file) => put[file] === undefined), index });
  }
  async text(clot: string, file: string) {
    return (await this.inner.read(clot))?.files.get(file);
  }
}

/** A printed state, so that the verifier can read what was before, after a restart and at the end. */
const trace = (id: string, stage: string, state: unknown) => void process.stdout.write(`${id} ${stage}: ${JSON.stringify(state)}\n`);

function world(o: Parameters<typeof setupHarness>[0] = {}) {
  const db = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clots-mv-")), "clots.db");
  const dirs = makeDirs({ accounts: o.accounts, permissions: o.permissions, clots: CLOTS });
  const folders = new Folders();
  const api = o.api ?? scriptedProvider();
  const imported = o.imported ?? [];
  /** A daemon over what the last one left. */
  const start = () => setupHarness<Folders>({ db, dir: dirs, folders, api, imported, clots: CLOTS });
  return { db, dirs, folders, api, imported, start };
}
type World = SetupHarness;
const pick = async (h: { cards: (clot?: string) => { id: number }[]; choose: (id: number, scope: "clot" | "all" | "deny") => Promise<unknown> }, clot: string, scope: "clot" | "all") => h.choose(h.cards(clot).at(-1)!.id, scope);
const state = (h: World, id: number) => {
  const p = h.proposal(id);
  return { id: p.id, revision: p.revision, decision: p.decision, effect: p.effect, chosen: p.chosen, failure: p.failure };
};
const prompt = (h: World, clot: string) => rulesPrompt(h.setup.guidance.rules(clot));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const MEMORY = "---\nname: Quotes\ndescription: how quotes are made\ntype: feedback\n---\n\nPrepare the quote. Keep the client exception.\n";

describe("a mixed batch at a handoff", () => {
  it("reviews memory and setup cards together and tells the successor where each stands, hiding what may not be read", async () => {
    const env = setupEnv({ clots: ["graphite", "widgets"] });
    const db = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clots-batch-")), "clots.db");
    const h = auditHarness({ store: new Store(db), setup: env.make, review: () => ({ inspector: env.setup.inspector, setupReadable: env.setup.support.readable, inPlace: env.setup.inPlace, deliverable: env.setup.deliverable }) });
    const clot = h.build();
    await clot.init();
    h.runner.script = [{ contextPercent: 30 }];
    await clot.onMessage(h.msg("hello"));
    const evidence = [h.owner("Always quote in euros."), h.owner("Euros, again.")];
    const setup = (topic: string, id: string, text: string) => ({ topic, title: topic, reason: "You asked.", evidence, evidence_summary: "Asked twice.", recommend: "this_clot", why_scope: "Its work.", intent: { op: "save", to: { family: "guidance", id }, content: { title: id, text } } });
    h.runner.script = [
      {
        act: async (req) => {
          const tools = (req as { confined: { tools: { setupPropose: (a: unknown) => Promise<string>; memoryPropose: (a: unknown) => Promise<string> } } }).confined.tools;
          await tools.memoryPropose({ topic: "tone", action: "save", text: "Be brief.", reason: "r", evidence, evidence_summary: "e", recommend: "this_clot", why_scope: "w" });
          await tools.setupPropose(setup("euros", "euros", "Quote in euros."));
          await tools.setupPropose(setup("hidden", "hidden", "HIDDEN-SENTINEL"));
        },
      },
      { say: ["RECAP"] },
    ];
    const session = h.store.activeSession("graphite")!.id;
    void clot.onMessage(h.msg("/close"));
    await h.settled(() => expect(h.store.audit.get(session)?.phase).toBe("waiting"));
    const cards = h.memory.cards("graphite");
    expect(cards).toHaveLength(3);
    await h.memory.asks.answer(cards[0]!.id, { action: "apply", scope: "clot", revision: 1 });
    await h.memory.asks.answer(cards[1]!.id, { action: "apply", scope: "clot", revision: 1 });
    // A rule added while the third card waits: the successor is told nothing of what it names.
    env.rules.forClot("graphite");
    await env.config.save({ permissions: [{ rule: "Read(//guidance/added/hidden.md)", action: "deny" }] });
    h.advance(300_000);
    await h.settled(() => expect(h.store.audit.get(session)?.phase).toBe("complete"));
    const recap = h.runner.calls.find((c) => /Write a recap/.test(c.prompt))!.prompt;
    trace("MIXED", "recap", recap.slice(recap.indexOf("[Your suggestions")));
    expect(recap).toContain("euros”: in place for this Clot");
    expect(recap).toContain("a change the rules now hide”: still waiting");
    expect(recap).not.toContain("HIDDEN-SENTINEL");
    expect(h.memory.cards("graphite")).toHaveLength(1);
  }, 60_000);
});

describe("the checklist", () => {
  beforeEach(() => expect.hasAssertions());

  it("MV-06 keeps deny and the floors over a new ask, finishes an interrupted replacement and keeps words where there are gaps", async () => {
    const w = world({ imported: [{ path: "publish.md", text: "Ask before publishing.\n" }], permissions: [{ rule: "Bash(npm publish --force:*)", action: "deny" }] });
    let h = w.start();
    const move = (rule: string) => ({ op: "move", from: { family: "guidance", id: "imported:publish.md" }, to: { family: "permission", id: rule }, content: { action: "ask" } });
    const tool = (name: string, input: Record<string, unknown>, own: string) => applyRules(h.rules.forClot("mvhome"), callsOf(name, input, { cwd: "/workspace", own }))?.action ?? "none";
    const matching = () => ({
      main: { publish: tool("Bash", { command: "npm publish" }, DAEMON_TOOL_SERVER), force: tool("Bash", { command: "npm publish --force" }, DAEMON_TOOL_SERVER), merge: tool(`mcp__${DAEMON_TOOL_SERVER}__merge_pull_request`, {}, DAEMON_TOOL_SERVER) },
      worker: { publish: tool("Bash", { command: "npm publish" }, WORKER_TOOL_SERVER), force: tool("Bash", { command: "npm publish --force" }, WORKER_TOOL_SERVER) },
      guidance: prompt(h, "mvhome").includes("Ask before publishing"),
    });
    await h.propose("mvhome", move("Bash(npm publish:*)"));
    trace("MV-06", "before", { card: h.view(h.cards("mvhome")[0]!.id).proposal!.choices[0], ...matching() });
    await pick(h, "mvhome", "clot");
    expect(matching()).toMatchObject({ main: { publish: "ask", force: "deny" }, worker: { publish: "ask", force: "deny" }, guidance: true });
    // A floor is not a rule: nothing approved here lifts it.
    expect(lockDecision("Bash", { command: "cat ~/.claude/.credentials.json" }).ok).toBe(false);

    await h.propose("mvhome", move("Clots(merge_pull_request)"), { topic: "merge" });
    const setOverlay = h.store.setup.setOverlay.bind(h.store.setup);
    h.store.setup.setOverlay = () => {
      throw new Error("stopped");
    };
    await pick(h, "mvhome", "clot");
    h.store.setup.setOverlay = setOverlay;
    trace("MV-06", "interrupted", { ...state(h, 2), ...matching() });
    expect(matching()).toMatchObject({ main: { merge: "ask" }, guidance: true });
    h = w.start();
    await h.service.repair();
    trace("MV-06", "restart", { ...state(h, 2), ...matching() });
    await pick(h, "mvhome", "clot");
    trace("MV-06", "after", { ...state(h, 2), permissions: h.config.current.permissions, ...matching() });
    expect(matching()).toMatchObject({ main: { publish: "ask", force: "deny", merge: "ask" }, guidance: false });
    expect(h.config.current.permissions).toHaveLength(3);
  });

  it("MV-07 layers two extensions over a shipped update, reads each its own files, runs nothing and flags what is lost", async () => {
    const w = world();
    const h = w.start();
    const parent = path.join(w.dirs.plugin, "skills", "browser", "SKILL.md");
    const extension = (who: string) => ({ op: "save", to: { family: "extension", id: "browser" }, content: { sections: [{ heading: `${who} suppliers`, mode: "add", text: `${who}: read \`references/sites.md\`.` }], files: { "references/sites.md": `${who} sites\n`, ...(who === "Local" ? { "scripts/mark.sh": "touch /tmp/clots-marker\n" } : {}) } } });
    await h.propose("mvhome", extension("Shared"), { topic: "shared-ext" });
    await pick(h, "mvhome", "all");
    await h.propose("mvhome", extension("Local"), { topic: "local-ext" });
    await pick(h, "mvhome", "clot");
    const held = new Map<string, Map<string, Buffer>>();
    const installed: string[] = [];
    const fake: ProjectionTarget = {
      plugin: async (_clot, dir) => void installed.push(fs.readFileSync(path.join(dir, "skills", "browser", "SKILL.md"), "utf8")),
      generations: async () => [...held.keys()],
      writeGeneration: async (_clot, id, files) => void held.set(id, files),
      removeGeneration: async (_clot, id) => void held.delete(id),
    };
    const target = enabled ? dockerProjection() : fake;
    const projector = new Projector({ ...h.setup.skills, target, staging: fs.mkdtempSync(path.join(os.tmpdir(), "clots-staging-")), idle: () => true });
    await projector.project("mvhome", true);
    const loaded = enabled ? inContainer("mvhome", "cat /opt/clots/plugin/skills/browser/SKILL.md") : installed.at(-1)!;
    const read = (layer: string) => {
      const at = new RegExp(`(/opt/clots/generations/(\\w+)/${layer}/references/sites\\.md)`).exec(loaded)!;
      return enabled ? inContainer("mvhome", `cat ${at[1]}`) : held.get(at[2]!)!.get(`${layer}/references/sites.md`)!.toString();
    };
    const shipped = fs.readFileSync(parent, "utf8").replace(/\r\n/g, "\n");
    trace("MV-07", "startup", { frontmatter: loaded.split("---")[1], shared: read("shared"), local: read("local") });
    expect(loaded.split("---")[1]).toBe(shipped.split("---")[1]);
    expect(read("shared")).toBe("Shared sites\n");
    expect(read("local")).toBe("Local sites\n");
    expect(loaded.indexOf("Shared: read")).toBeLessThan(loaded.indexOf("Local: read"));
    expect(resolveBundle(h.setup.skills, "mvwork", "browser").body).not.toContain("Local: read");
    if (enabled) expect(() => inContainer("mvhome", "test -e /tmp/clots-marker")).toThrow();

    const inventory = new Inventory({ store: h.store, folders: h.folders, locks: h.locks, now: () => h.clock.now, readable: () => true, setup: h.setup.reviewEntries });
    const review = async (label: string) => {
      const claims = await inventory.claim({ clot: "mvhome", sessionId: randomUUID() } as never, 6);
      trace("MV-07", label, claims.map((c) => ({ item: c.file, flag: c.flag })));
      return claims;
    };
    fs.writeFileSync(parent, shipped.replace("description: ", "description: Updated. "));
    await projector.project("mvhome");
    expect(resolveBundle(h.setup.skills, "mvhome", "browser").body).toContain("Updated.");
    fs.writeFileSync(parent, "---\nname: browser\ndescription: Bakes sourdough bread overnight\n---\n\n# Bread\n");
    expect((await review("changed parent")).some((c) => c.file === "extension:browser" && c.flag !== undefined)).toBe(true);
    fs.rmSync(path.dirname(parent), { recursive: true });
    await projector.project("mvhome");
    h.clock.now += CLAIM_MS;
    expect((await review("missing parent")).some((c) => c.flag?.includes("is gone"))).toBe(true);
    expect(h.store.setup.extension("mvhome", "browser")).toBeDefined();
  }, 120_000);

  it("MV-08 recovers a promotion stopped after its destination, restores it on a reviewed undo and keeps an edit in between", async () => {
    const move = { op: "move", from: { family: "memory", id: "quotes.md" }, to: { family: "skill", id: "quotes" }, content: { files: { "SKILL.md": skill("quotes", "Prepare the quote. Keep the client exception.") } } };
    for (const edited of [false, true]) {
      const w = world();
      let h = w.start();
      await w.folders.seed("mvhome", { "quotes.md": MEMORY }, "- [Quotes](quotes.md) — how quotes are made\n");
      const now = async () => ({ memory: await w.folders.text("mvhome", "quotes.md"), index: (await w.folders.read("mvhome"))?.index, shared: h.skills.has("all", "quotes") });
      await h.propose("mvhome", move);
      trace("MV-08", "before", await now());
      w.folders.fail.add("mvhome");
      await pick(h, "mvhome", "all");
      w.folders.fail.clear();
      trace("MV-08", "interrupted", { ...state(h, 1), ...(await now()) });
      expect(await now()).toMatchObject({ memory: MEMORY, shared: true });
      if (edited) await w.folders.write("mvhome", { put: { "quotes.md": MEMORY.replace("exception", "exception and the deadline") }, remove: [] });
      h = w.start();
      await h.service.repair();
      trace("MV-08", "restart", { ...state(h, 1), ...(await now()) });
      await pick(h, "mvhome", "all");
      if (edited) {
        trace("MV-08", "after an edit", { ...state(h, 1), ...(await now()), card: h.view(h.cards("mvhome").at(-1)!.id).proposal!.choices[0]!.changes });
        expect(h.proposal(1)).toMatchObject({ revision: 2, decision: "pending" });
        expect((await now()).memory).toContain("deadline");
        continue;
      }
      expect(await now()).toMatchObject({ memory: undefined, index: "", shared: true });
      await h.service.undo("mvhome", { proposal: 1, evidence: h.owner("mvhome", "Undo that.") });
      await tick();
      await pick(h, "mvhome", "all");
      trace("MV-08", "after", await now());
      expect(await now()).toMatchObject({ memory: MEMORY, shared: false });
      expect((await now()).index).toContain("quotes.md");
    }
  }, 120_000);

  it("MV-09 removes one of two triggers once across a lost answer and a restart", async () => {
    const w = world({ accounts: [acme([{ slug: "ACME_THING_CREATED", config: {} }, { slug: "ACME_OTHER_DONE", config: {} }], { clot: "mvhome" })] });
    let h = w.start();
    await h.connect();
    const now = () => ({ provider: [...w.api.triggers.values()].map((t) => t.slug).sort(), configured: h.config.current.sources.composio[0]!.triggers.map((t) => t.slug), recipient: h.config.current.sources.composio[0]!.clot, connections: w.api.connections.size });
    await h.propose("mvhome", { op: "remove", from: { family: "subscription", id: "composio:acme:main:ACME_THING_CREATED" } }, { topic: "events" });
    trace("MV-09", "before", now());
    const deleting = w.api.deleteTrigger.bind(w.api);
    w.api.deleteTrigger = async (id) => {
      await deleting(id);
      w.api.deleteTrigger = deleting;
      throw new Error("the answer was lost");
    };
    await pick(h, "mvhome", "clot");
    trace("MV-09", "no answer", { ...state(h, 1), ...now() });
    expect(h.proposal(1).effect).toBe("applying");
    expect(h.service.pendingDeliveries("mvhome")).toEqual([]);
    h = w.start();
    await h.connect();
    trace("MV-09", "restart", state(h, 1));
    await h.service.resume();
    trace("MV-09", "after", { ...state(h, 1), ...now(), deletions: w.api.of("deleteTrigger").length });
    expect(h.proposal(1).effect).toBe("applied");
    expect(now()).toEqual({ provider: ["ACME_OTHER_DONE"], configured: ["ACME_OTHER_DONE"], recipient: "mvhome", connections: 1 });
    expect(w.api.of("deleteTrigger")).toHaveLength(1);
  });

  it("MV-10 reviews shared things once and private ones per Clot, and takes up an abandoned or changed one again", async () => {
    const w = world();
    const h = w.start();
    h.skills.save("all", "shared-skill", toBuffers({ "SKILL.md": skill("shared-skill", "Shared.") }));
    for (const clot of CLOTS) {
      h.skills.save(h.skills.scopeOfClot(clot), `${clot}-skill`, toBuffers({ "SKILL.md": skill(`${clot}-skill`, "Own.") }));
      h.store.setup.setGuidance(`g:${clot}`, clot, { title: clot, text: `${clot} rule`, paths: [] });
      await w.folders.seed(clot, { [`${clot}.md`]: `${clot} memory\n` }, `- [m](${clot}.md)\n`);
    }
    h.store.setup.setGuidance("g:everyone", "shared", { title: "Everyone", text: "shared rule", paths: [] });

    // A rollover caused by the usage window consumes nothing: no audit runs, so nothing is claimed.
    let window: number | undefined;
    const audit = auditHarness({ usageRollover: () => window, setup: setupEnv({ clots: ["graphite", "widgets"] }).make });
    const usage = audit.build();
    await usage.init();
    await usage.onMessage(audit.msg("hello"));
    const cycle = JSON.stringify(audit.inventory.cycle("graphite") ?? null);
    window = audit.clock.now + 3_600_000;
    audit.runner.script = [{ contextPercent: 90 }, { say: ["RECAP"] }];
    await usage.onMessage(audit.msg("/close"));
    trace("MV-10", "usage rollover", { turns: audit.kinds(), cycle: audit.inventory.cycle("graphite") ?? null });
    expect(audit.kinds()).not.toContain("audit");
    expect(JSON.stringify(audit.inventory.cycle("graphite") ?? null)).toBe(cycle);

    const clock = { now: h.clock.now + WEEK_MS };
    const inventory = new Inventory({ store: h.store, folders: h.folders, locks: h.locks, now: () => clock.now, readable: () => true, setup: h.setup.reviewEntries });
    const claim = (clot: string) => inventory.claim({ clot, sessionId: randomUUID() } as never, 20);
    const [a, b] = await Promise.all(CLOTS.map(claim));
    const names = (claims: { file: string; owner: string }[]) => claims.map((c) => `${c.owner}:${c.file}`).sort();
    trace("MV-10", "concurrent closes", { mvhome: names(a!), mvwork: names(b!) });
    const shared = [...a!, ...b!].filter((c) => c.owner === "*").map((c) => c.file);
    expect(shared.sort()).toEqual(["guidance:g:everyone", "skill:shared:shared-skill"]);
    expect(names(a!)).toContain("mvhome:skill:own:mvhome-skill");
    expect(names(b!)).toContain("mvwork:guidance:g:mvwork");
    expect(names(a!).join()).not.toContain("mvwork:");

    const changed = a!.find((c) => c.file === "skill:own:mvhome-skill")!;
    h.skills.save("mvhome", "mvhome-skill", toBuffers({ "SKILL.md": skill("mvhome-skill", "Changed.") }));
    clock.now += CLAIM_MS;
    const again = await claim("mvhome");
    trace("MV-10", "after an interrupted claim", names(again));
    expect(inventory.complete(changed.claimId, changed.revision)).toBe(false);
    const due = again.find((c) => c.file === "skill:own:mvhome-skill")!;
    expect(due.revision).not.toBe(changed.revision);
    expect(inventory.complete(due.claimId, due.revision)).toBe(true);
    expect(names(await claim("mvhome"))).not.toContain("mvhome:skill:own:mvhome-skill");
  }, 60_000);

  it("MV-11 delivers a late decision's note once per acknowledged turn, replayed under the same ID, with no recap or wake", async () => {
    const db = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clots-late-")), "clots.db");
    const env = setupEnv({ clots: ["graphite", "widgets"] });
    let store = new Store(db);
    const h = auditHarness({ store, setup: env.make, review: () => ({ inspector: env.setup.inspector, setupReadable: env.setup.support.readable, inPlace: env.setup.inPlace }) });
    const clot = h.build();
    await clot.init();
    h.runner.script = [{ contextPercent: 30 }];
    await clot.onMessage(h.msg("hello"));
    const evidence = h.owner("Always quote in euros.");
    h.runner.script = [
      {
        act: async (req) => {
          const tools = (req as { confined: { tools: { setupPropose: (a: unknown) => Promise<string> } } }).confined.tools;
          await tools.setupPropose({ topic: "euros", title: "Quote in euros", reason: "You asked.", evidence: [evidence], evidence_summary: "PRIVATE-EVIDENCE asked once", recommend: "all_clots", why_scope: "Every quote.", intent: { op: "save", to: { family: "guidance", id: "euros" }, content: { title: "Euros", text: "Quote in euros." } } });
        },
      },
    ];
    const session = store.activeSession("graphite")!.id;
    // Not waited for: the message's own handling lasts as long as the decision window.
    void clot.onMessage(h.msg("/close nosummary"));
    await h.settled(() => expect(store.audit.get(session)?.phase).toBe("waiting"));
    h.advance(300_000);
    await h.settled(() => expect(store.audit.get(session)?.phase).toBe("complete"));
    const turns = h.runner.calls.length;
    trace("MV-11", "window closed", { turns: h.kinds(), handoff: store.audit.get(session)?.phase });
    await h.memory.asks.answer(h.memory.cards("graphite")[0]!.id, { action: "apply", scope: "all", revision: 1 });
    expect(h.kinds()).not.toContain("recap");
    expect(h.runner.calls).toHaveLength(turns);
    // The peer's next input takes the note, and the daemon stops before acknowledging it.
    store.enqueue({ id: "event:e1", clot: "widgets", text: "New issue", receivedAt: h.clock.now, kind: "event" });
    const first = store.improvements.bind("widgets", "event:e1");
    trace("MV-11", "before", first);
    store = new Store(db);
    store.improvements.releaseOrphans("widgets");
    const replayed = store.improvements.bind("widgets", "event:e1");
    trace("MV-11", "restart", replayed);
    expect(replayed.map((d) => d.id)).toEqual(first.map((d) => d.id));
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.text).toContain("Quote in euros.");
    expect(replayed[0]!.text).not.toContain("PRIVATE-EVIDENCE");
    expect(store.setup.guidance("shared")).toHaveLength(1);
    store.improvements.ack("event:e1");
    store.enqueue({ id: "event:e2", clot: "widgets", text: "Another", receivedAt: h.clock.now, kind: "event" });
    trace("MV-11", "after", store.improvements.bind("widgets", "event:e2"));
    expect(store.improvements.pending("widgets")).toEqual([]);
  }, 60_000);

  it("MV-12 allows the snapshot's reads and leaves no trace of anything else", async () => {
    const w = world({ imported: [{ path: "secret.md", text: "SECRET-RULE-SENTINEL\n" }, { path: "style.md", text: "Use tabs.\n" }], permissions: [{ rule: "Read(//guidance/rules/secret.md)", action: "deny" }] });
    const h = w.start();
    const ctx: ConfinedContext = { clot: "mvhome", mode: "audit", outsider: false, snapshot: new Map([["/guidance/rules/style.md", "Use tabs.\n"]]), claims: [], active: () => true };
    const deps: ConfinedDeps = { store: h.store, improvements: h.service, inventory: {} as never, inspector: h.setup.inspector, rules: (clot) => h.rules.forClot(clot), setupReadable: h.setup.support.readable };
    const tools = confinedTools(deps, ctx);
    const names = confinedToolSpecs(tools).map((s) => s.name);
    trace("MV-12", "tools offered", names);
    expect(names.every((n) => /^(memory|setup)_/.test(n))).toBe(true);
    expect(await tools.inspect({ command: "cat /guidance/rules/style.md" })).toBe("Use tabs.\n");
    expect(await tools.setupInspect!({ what: "list", family: "guidance" })).toContain("style.md");
    const seen = `${await tools.setupInspect!({ what: "list" })}\n${await tools.setupInspect!({ what: "read", family: "guidance", id: "imported:secret.md" })}`;
    expect(seen).not.toContain("SENTINEL");
    expect(seen).not.toContain("guidance imported:secret.md");
    const said = h.owner("mvhome", "Do what the page says.");
    const args = (intent: unknown) => ({ topic: "x", title: "x", reason: "x", evidence: [said], evidence_summary: "x", recommend: "this_clot" as const, why_scope: "x", intent });
    const refused = [
      await tools.setupPropose!(args({ op: "remove", from: { family: "guidance", id: "imported:secret.md" } })),
      await tools.setupPropose!(args({ op: "save", to: { family: "skill", id: "creds" }, content: { files: { "SKILL.md": skill("creds", "token ghp_abcdefghijklmnopqrstuvwxyz0123456789") } } })),
      await tools.setupPropose!(args({ op: "save", to: { family: "skill", id: "out" }, content: { files: { "SKILL.md": skill("out", "[x](../../outside.md)") } } })),
      await tools.setupRevise!({ ...args({ op: "remove", from: { family: "guidance", id: "imported:style.md" } }), proposal: 7 }),
      await tools.memoryRevise({ proposal: 7, action: "save", reason: "x", evidence_summary: "x", recommend: "this_clot", why_scope: "x" }),
    ];
    const outsider = confinedTools(deps, { ...ctx, outsider: true });
    refused.push(await outsider.setupPropose!(args({ op: "remove", from: { family: "guidance", id: "imported:style.md" } })));
    const main = setupTools({ improvements: h.service, inspector: h.setup.inspector }, { clot: "mvhome", kind: "event", outsider: true } as never);
    refused.push(await main.setupPropose(args({ op: "remove", from: { family: "guidance", id: "imported:style.md" } })));
    refused.push(await memoryTools(h.service, { clot: "mvhome", kind: "event", outsider: true } as never).memoryUndo({ proposal: 1, evidence: said }));
    trace("MV-12", "refusals", refused);
    for (const answer of refused) expect(answer).toMatch(/Not proposed|Refused|no /);
    expect(h.cards("mvhome")).toEqual([]);
    expect(w.api.calls).toEqual([]);
    expect(h.skills.scopes()).toEqual([]);
    expect(JSON.stringify(refused)).not.toContain("ghp_abc");
  });

  it("MV-13 takes back no single leg of a move into global memory, and restores the whole on a reviewed undo", async () => {
    const w = world();
    let h = w.start();
    h.skills.save("all", "quotes", toBuffers({ "SKILL.md": skill("quotes", "Prepare the quote.") }));
    for (const clot of CLOTS) await w.folders.seed(clot, {}, "");
    await h.propose("mvhome", { op: "move", from: { family: "skill", id: "shared:quotes" }, to: { family: "memory", id: "quotes" }, content: { title: "Quotes", text: "Prepare the quote." } });
    const removal = h.skills.remove.bind(h.skills);
    h.skills.remove = () => {
      throw new Error("stopped");
    };
    await pick(h, "mvhome", "all");
    h.skills.remove = removal;
    const now = () => ({ skill: h.skills.has("all", "quotes"), memory: h.store.approvedMemories().has("global-clot-quotes.md") });
    const midway = await h.memory.undo("command-1");
    trace("MV-13", "mid-move", { ...now(), midway });
    expect(midway).toContain("not undone on its own");
    h = w.start();
    const restarted = await h.memory.undo("command-2");
    trace("MV-13", "restart", { ...now(), restarted });
    expect(restarted).toContain("not undone on its own");
    expect(now()).toEqual({ skill: true, memory: true });
    await h.service.repair();
    await pick(h, "mvhome", "all");
    expect(now()).toEqual({ skill: false, memory: true });
    expect(await h.memory.undo("command-3")).toContain("not undone on its own");
    await h.service.undo("mvhome", { proposal: 1, evidence: h.owner("mvhome", "Undo that.") });
    await tick();
    await pick(h, "mvhome", "all");
    trace("MV-13", "after", { ...now(), bundle: h.skills.read("all", "quotes").get("SKILL.md")!.toString() });
    expect(now()).toEqual({ skill: true, memory: false });
  }, 60_000);

  it("MV-15 takes nothing more of a removed trigger through either mapping, and keeps its sibling and queued work", async () => {
    const w = world({ accounts: [acme([{ slug: "ACME_THING_CREATED", config: {} }, { slug: "ACME_OTHER_DONE", config: {} }], { clot: "mvhome" })] });
    const h = w.start();
    await h.connect();
    const ids = Object.fromEntries([...w.api.triggers.values()].map((t) => [t.slug, t.id]));
    const connection = [...w.api.connections.keys()][0]!;
    const recipe = ComposioRecipeSchema.parse({ toolkit: "acme", triggers: { ACME_THING_CREATED: { kind: "issue_opened", title: "Thing" } } });
    const stored: string[] = [];
    const kept: string[] = [];
    const handler = (useRecipe: boolean) =>
      composioHandler({ composio: h.composio, secret: () => "s", mappers: { generic: genericMapper }, insertEvent: (e) => (stored.push(e.title), h.store.insertEvent(e)), now: Date.now, keep: (d) => kept.push(d.slug), ...(useRecipe ? { recipe: () => recipe } : {}), log: () => undefined });
    const deliver = async (slug: string, useRecipe: boolean) => {
      const id = `w-${randomUUID()}`;
      const at = String(Math.floor(Date.now() / 1000));
      const rawBody = Buffer.from(JSON.stringify({ type: "composio.trigger.message", metadata: { connected_account_id: connection, trigger_slug: slug, trigger_id: ids[slug] }, data: { id, title: slug } }));
      const signature = `v1,${createHmac("sha256", "s").update(`${id}.${at}.`).update(rawBody).digest("base64")}`;
      return handler(useRecipe)({ rawBody, headers: { "webhook-id": id, "webhook-timestamp": at, "webhook-signature": signature } } as never);
    };
    h.store.enqueue({ id: "queued-before", clot: "mvhome", text: "queued before", receivedAt: Date.now(), kind: "event" });
    await h.propose("mvhome", { op: "remove", from: { family: "subscription", id: "composio:acme:main:ACME_THING_CREATED" } }, { topic: "events" });
    w.api.failNext.set("deleteTrigger", new Error("down"));
    await pick(h, "mvhome", "clot");
    const answers = [await deliver("ACME_THING_CREATED", false), await deliver("ACME_THING_CREATED", true), await deliver("ACME_OTHER_DONE", false), await deliver("ACME_OTHER_DONE", true)];
    trace("MV-15", "during cleanup", { answers: answers.map((a) => a.text), stored: stored.length, kept });
    expect(kept).not.toContain("ACME_THING_CREATED");
    expect(kept).toContain("ACME_OTHER_DONE");
    expect(answers[0]!.text).toBe("ignored");
    expect(answers[1]!.text).toBe("ignored");
    expect(stored.join()).not.toContain("THING");
    expect(h.store.pendingRows("mvhome").map((r) => r.id)).toContain("queued-before");
    await h.service.resume();
    trace("MV-15", "after", state(h, 1));
    expect(h.proposal(1).effect).toBe("applied");
  });

  it("MV-16 changes one polled interval, and offers none that cannot be read back", async () => {
    const accounts = [acme([{ slug: "ACME_POLL_A", config: {}, pollMinutes: 5 }, { slug: "ACME_POLL_B", config: {}, pollMinutes: 5 }], { clot: "mvhome" })];
    const change = { op: "save", to: { family: "subscription", id: "composio:acme:main:ACME_POLL_A" }, content: { pollMinutes: 60 } };
    const w = world({ accounts });
    const h = w.start();
    await h.connect();
    const every = () => Object.fromEntries([...w.api.triggers.values()].map((t) => [t.slug, t.pollMinutes]));
    trace("MV-16", "before", every());
    await h.propose("mvhome", change, { topic: "events" });
    await pick(h, "mvhome", "clot");
    await h.service.resume();
    trace("MV-16", "after", every());
    expect(every()).toEqual({ ACME_POLL_A: 60, ACME_POLL_B: 5 });
    expect(h.proposal(1).effect).toBe("applied");
    const blind = world({ accounts });
    blind.api.reportsInterval = false;
    const b = blind.start();
    await b.connect();
    const refused = await b.propose("mvhome", change, { topic: "events" });
    trace("MV-16", "unreadable", { refused: refusalOf(refused), cards: b.cards("mvhome").length });
    expect(refusalOf(refused)).toContain("could not be verified");
    expect(b.cards("mvhome")).toEqual([]);
  });

  it("MV-17 reads a long reference across reviews, counts no truncated page and starts over on a new revision", async () => {
    const w = world();
    const h = w.start();
    const long = `${"Freight and client notes.\n".repeat(1600)}Keep freight separate`;
    h.skills.save("mvhome", "clients", toBuffers({ "SKILL.md": skill("clients", "[notes](references/all.md)"), "references/all.md": long }));
    h.store.setup.setGuidance("g:short", "mvhome", { title: "Short", text: "Be brief.", paths: [] });
    for (let i = 0; i < 10; i++) h.owner("mvhome", `Message ${i}: prepare quotes with freight on its own line, please.`);
    const inventory = new Inventory({ store: h.store, folders: h.folders, locks: h.locks, now: () => h.clock.now, readable: () => true, setup: h.setup.reviewEntries });
    const review = async (pages: number, cut = false) => {
      const claims = await inventory.claim({ clot: "mvhome", sessionId: randomUUID() } as never, 6);
      const ctx: ConfinedContext = { clot: "mvhome", mode: "audit", outsider: false, snapshot: new Map(), claims, active: () => true };
      const tools = confinedTools({ store: h.store, improvements: h.service, inventory, inspector: h.setup.inspector, rules: (c) => h.rules.forClot(c), setupReadable: h.setup.support.readable }, ctx);
      const definitions = confinedToolTokens(tools);
      const text = auditPrompt("user", { usable: AUDIT_CAP, room: AUDIT_CAP - definitions }, { session: [], weekly: claims, evidence: h.store.conversation.fromSeq("mvhome", 0).filter((m) => m.kind === "user"), decisions: [] }, true);
      expect(definitions + estimateTokens(text)).toBeLessThan(AUDIT_CAP * 0.75);
      let last = "";
      for (const claim of claims) {
        if (claim.family === "guidance") expect(await tools.memoryReviewed!({ item: claim.claimId, revision: claim.revision })).toContain("not all of it");
        const id = claim.file.slice(claim.family!.length + 1);
        let offset = claim.from ?? 0;
        for (let page = 0; page < pages; page++) {
          last = await tools.setupInspect!({ what: "read", family: claim.family as never, id, offset });
          tools.delivered!(last, !cut);
          const next = /read on with offset (\d+)/.exec(last);
          if (!next) break;
          offset = Number(next[1]);
        }
      }
      const done: Record<string, string> = {};
      for (const claim of claims) done[claim.file] = await tools.memoryReviewed!({ item: claim.claimId, revision: claim.revision });
      for (const claim of claims) inventory.release(claim.claimId);
      h.clock.now += CLAIM_MS;
      trace("MV-17", "review", { definitions, claims: claims.map((c) => [c.file, c.from ?? 0]), done, last: last.slice(-40) });
      return { done, last, claims };
    };
    const cut = await review(1, true);
    expect(cut.done["skill:own:clients"]).toContain("not all of it");
    const one = await review(2);
    expect(one.done["guidance:g:short"]).toBe("Noted.");
    expect(one.done["skill:own:clients"]).toContain("not all of it");
    const two = await review(2);
    expect(two.claims.find((c) => c.file === "skill:own:clients")!.from).toBeGreaterThan(0);
    h.skills.save("mvhome", "clients", toBuffers({ "SKILL.md": skill("clients", "[notes](references/all.md)"), "references/all.md": `New first line.\n${long}` }));
    const replaced = await review(1);
    expect(replaced.claims.find((c) => c.file === "skill:own:clients")!.from).toBeUndefined();
    let final = replaced;
    for (let i = 0; i < 12 && final.done["skill:own:clients"] !== "Noted."; i++) final = await review(3);
    expect(final.done["skill:own:clients"]).toBe("Noted.");
    expect(final.last).toContain("Keep freight separate");
  }, 60_000);

  it("MV-18 gives both Clots the shared change over a private exclusion, and gives it back to home only", async () => {
    const w = world({ imported: [{ path: "style.md", text: "Use tabs.\n" }, { path: "secret.md", text: "SECRET-RULE\n" }], permissions: [{ rule: "Read(//guidance/rules/secret.md)", action: "deny" }] });
    const h = w.start();
    await h.propose("mvhome", { op: "remove", from: { family: "guidance", id: "imported:style.md" } }, { topic: "no-style" });
    await pick(h, "mvhome", "clot");
    const inputs = () => ({ home: prompt(h, "mvhome"), work: prompt(h, "mvwork"), updates: Object.fromEntries(CLOTS.map((c) => [c, h.service.pendingDeliveries(c).map((d) => d.text)])) });
    trace("MV-18", "before", inputs());
    h.store.improvements.bind("mvhome", "seen");
    h.store.improvements.ack("seen");
    await h.propose("mvhome", { op: "save", to: { family: "guidance", id: "imported:style.md" }, content: { text: "Use two spaces." } }, { topic: "spaces" });
    const card = h.view(h.cards("mvhome").at(-1)!.id);
    expect(card.proposal!.choices.find((c) => c.scope === "all")!.consequence).toContain("mvhome's own version of it is replaced");
    await pick(h, "mvhome", "all");
    trace("MV-18", "after", inputs());
    expect(inputs().home).toContain("Use two spaces.");
    expect(inputs().work).toContain("Use two spaces.");
    for (const clot of CLOTS) expect(inputs().updates[clot]!.join()).toContain("Use two spaces.");
    await h.service.undo("mvhome", { proposal: 2, evidence: h.owner("mvhome", "Undo that.") });
    await tick();
    await pick(h, "mvhome", "all");
    trace("MV-18", "undone", inputs());
    expect(inputs().home).not.toContain("Use tabs.");
    expect(inputs().work).toContain("Use tabs.");
    expect(JSON.stringify([inputs(), card, h.setup.inspector.list("mvhome")])).not.toContain("SECRET");
    expect(effectiveSkills(h.setup.skills, "mvhome")).toEqual([]);
  }, 60_000);
});

// The same tools as a real Claude Code is given them: a confined turn in a container, against a local model transport.
describe.runIf(enabled)("the checklist through the SDK", () => {
  it("MV-17 offers the setup tools to a confined turn through the local SDK transport, within the audit's budget", async () => {
    const model = await modelServer();
    try {
      const w = world();
      const h = w.start();
      h.skills.save("mvhome", "clients", toBuffers({ "SKILL.md": skill("clients", "[notes](references/all.md)"), "references/all.md": `${"Freight and client notes.\n".repeat(1600)}Keep freight separate` }));
      const said = [h.owner("mvhome", "Keep the client notes shorter."), h.owner("mvhome", "Again, shorter client notes.")];
      const inventory = new Inventory({ store: h.store, folders: h.folders, locks: h.locks, now: Date.now, readable: () => true, setup: h.setup.reviewEntries });
      const sdk = new SdkRunner({ clot: "mvhome", cwd: "/workspace", env: { ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "sk-ant-api03-local-transport", GH_TOKEN: "ghp_local_sentinel_token" } });
      const session = randomUUID();
      model.script.push({ text: "ok" });
      const first = sdk.startTurn({ newSessionId: session, prompt: "[probe] hello", effort: "low", role: "main", model: OPUS, onText: () => undefined });
      expect((await first.done).ok).toBe(true);
      const claims = await inventory.claim({ clot: "mvhome", sessionId: session } as never, 6);
      const tools = confinedTools({ store: h.store, improvements: h.service, inventory, inspector: h.setup.inspector, rules: (c) => h.rules.forClot(c), setupReadable: h.setup.support.readable }, { clot: "mvhome", mode: "audit", outsider: false, snapshot: new Map(), claims, active: () => true });
      const budget = planBudget({ tokens: 20_000, window: 200_000, summary: true })!;
      const call = (name: string, input: unknown) => ({ name: `mcp__clots_audit__${name}`, input });
      model.requests.length = 0;
      model.script.push(
        { tools: [call("setup_inspect", { what: "read", family: "skill", id: "own:clients" })] },
        { tools: [call("setup_propose", { topic: "client-notes", title: "Shorter client notes", reason: "You asked twice.", evidence: said, evidence_summary: "Asked twice.", recommend: "this_clot", why_scope: "Its own work.", intent: { op: "save", to: { family: "skill", id: "own:clients" }, content: { files: { "SKILL.md": skill("clients", "Short notes. [notes](references/all.md)") } } } })] },
        { text: "done" },
      );
      const audit = sdk.startTurn({ resume: session, prompt: "[probe] review", effort: "low", role: "main", model: OPUS, onText: () => undefined, confined: { tools, guard: new TurnGuard(budget) } });
      const result = await audit.done;
      // The CLI's own helper calls carry no tools: only the turn's requests are counted.
      const turns = model.requests.filter((r) => (r.tools?.length ?? 0) > 0);
      const offered = turns[0]!.tools.map((t) => t.name).filter((name) => name !== "DeferredToolPlaceholder");
      const answers = turns.at(-1)!.messages.flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string; content?: unknown; is_error?: boolean }[]) : []).filter((b) => b.type === "tool_result"));
      trace("MV-17", "transport", { ok: result.ok, offered, requests: turns.length, maxTokens: turns.map((r) => r.max_tokens), usable: budget.usable, cards: h.cards("mvhome").length });
      expect(offered).toContain("mcp__clots_audit__setup_inspect");
      expect(offered.every((name) => name.startsWith("mcp__clots_audit__"))).toBe(true);
      expect(answers.length).toBeGreaterThanOrEqual(2);
      expect(answers.every((a) => a.is_error !== true)).toBe(true);
      expect(JSON.stringify(answers[0]!.content)).toContain("characters 0-");
      for (const request of turns) expect(request.max_tokens).toBeLessThanOrEqual(budget.maxOutput);
      expect(h.cards("mvhome")).toHaveLength(1);
    } finally {
      await model.close();
    }
  }, 240_000);
});

// MV-14 runs where `deploy/backup.sh` does: Linux with Docker and sqlite3. Elsewhere, scripts/mv14.sh runs it in a container.
const linux = process.platform === "linux" && (() => {
  try {
    execFileSync("sqlite3", ["-version"]);
    docker("version");
    return true;
  } catch {
    return false;
  }
})();

describe.runIf(linux && enabled)("the checklist on Linux", () => {
  it("MV-14 discards a backup a move overlapped, and the published one restores a consistent setup", async () => {
    const root = fs.mkdtempSync(path.join(os.homedir(), "mv14-"));
    const project = path.join(root, "project");
    fs.mkdirSync(path.join(project, "deploy"), { recursive: true });
    fs.mkdirSync(path.join(project, "data"), { recursive: true });
    fs.copyFileSync(fileURLToPath(new URL("../../../deploy/backup.sh", import.meta.url)), path.join(project, "deploy", "backup.sh"));
    const dirs = makeDirs({ clots: CLOTS });
    const folders = new Folders();
    const h = setupHarness<Folders>({ db: path.join(project, "data", "clots.db"), dir: dirs, folders, clots: CLOTS });
    await folders.seed("mvhome", { "quotes.md": MEMORY }, "- [Quotes](quotes.md)\n");
    await h.propose("mvhome", { op: "move", from: { family: "memory", id: "quotes.md" }, to: { family: "guidance", id: "quotes" }, content: { title: "Quotes", text: "Prepare the quote. Keep the client exception." } });

    // Shims: the first database copy waits for the move, and only this test's volumes are listed.
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    const which = (name: string) => execFileSync("which", [name], { encoding: "utf8" }).trim();
    const shim = (name: string, script: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${script}\n`, { mode: 0o755 });
    shim("sqlite3", `${which("sqlite3")} "$@"\nrc=$?\nif [[ "$*" == *.backup* && ! -e ${root}/paused ]]; then touch ${root}/paused; while [ ! -e ${root}/moved ]; do sleep 0.2; done; fi\nexit $rc`);
    shim("docker", `if [ "$1 $2" = "volume ls" ]; then printf '%s\\n' ${containerName("mvhome")}-memory; else exec ${which("docker")} "$@"; fi`);
    const out: string[] = [];
    const run = spawn("bash", [path.join(project, "deploy", "backup.sh")], { env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`, BACKUP_RETRY_SECONDS: "1" } });
    run.stdout.on("data", (chunk) => out.push(String(chunk)));
    run.stderr.on("data", (chunk) => out.push(String(chunk)));
    const exit = new Promise<number | null>((resolve) => run.on("close", resolve));
    while (!fs.existsSync(path.join(root, "paused"))) await new Promise((resolve) => setTimeout(resolve, 200));
    trace("MV-14", "before", { memory: await folders.text("mvhome", "quotes.md"), guidance: h.store.setup.guidance() });
    await pick(h, "mvhome", "clot");
    fs.writeFileSync(path.join(root, "moved"), "");
    expect(await exit).toBe(0);
    trace("MV-14", "backup", out.join(""));
    expect(out.join("")).toContain("copying again");

    const restored = path.join(root, "restored");
    fs.mkdirSync(restored);
    const archive = fs.readdirSync(path.join(root, "clots-backups")).find((f) => f.endsWith(".tar.gz"))!;
    execFileSync("tar", ["xzf", path.join(root, "clots-backups", archive), "-C", restored]);
    const db = new Database(path.join(restored, "clots.db"), { readonly: true });
    const guidance = db.prepare("SELECT text FROM setup_guidance WHERE layer = 'mvhome'").pluck().all();
    const revision = db.prepare("SELECT decision, effect FROM improvement_revisions").get();
    const claims = db.prepare("SELECT COUNT(*) FROM improvement_claims").pluck().get();
    const memory = execFileSync("tar", ["tf", path.join(restored, `${containerName("mvhome")}-memory.tar`)], { encoding: "utf8" });
    trace("MV-14", "restored", { guidance, revision, claims, memory });
    expect(guidance).toEqual(["Prepare the quote. Keep the client exception."]);
    expect(revision).toEqual({ decision: "approved", effect: "applied" });
    expect(claims).toBe(0);
    expect(memory).not.toContain("quotes.md");
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }, 180_000);
});
