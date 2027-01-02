import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseRule, type ParsedRule } from "@clots/ui-api-schemas";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { containerName, MEMORY_ROOT, runArgs } from "../src/agent/container.js";
import { DockerMemoryFolders } from "../src/agent/memory-folder.js";
import { CHAIN, MAX_REQUESTS, TurnGuard } from "../src/audit/budget.js";
import type { MainTurnRequest, TurnRequest, TurnResult } from "../src/agent/runner.js";
import { Inventory, WEEK_MS } from "../src/audit/inventory.js";
import { memoryPath, permitted, storedFor, takeSnapshot } from "../src/audit/tools.js";
import { Clot } from "../src/clot.js";
import type { ResolvedRules } from "../src/permissions/rules.js";
import { Store } from "../src/store.js";
import { Workers } from "../src/workers.js";
import { auditHarness } from "./helpers/audit.js";
import { offeredAs, startClaudeEngine } from "./helpers/claude-engine.js";
import { harness } from "./helpers/improvements.js";
import { modelServer, type ModelRequest, type ModelServer, type Reply } from "./helpers/model-server.js";

// Named cases of the stage's manual checklist: `pnpm --filter @clots/daemon test audit-integration -t MV-8`. The container
// cases need `CLOTS_DOCKER_TESTS=1` and the built images; they run the real engine and Claude Code, over a container of their own,
// against a local model transport, so no paid call is made.
const enabled = process.env.CLOTS_DOCKER_TESTS === "1";
const image = process.env.CLOTS_TEST_IMAGE ?? "clots-clot:dev";

const CLOT = "itaudit";
const NAME = containerName(CLOT);
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const inContainer = (script: string) => docker("exec", NAME, "sh", "-c", script);

/** The tool results a request carries, by the id of the call each answers. */
function results(request: ModelRequest): { text: string; error: boolean }[] {
  return request.messages.flatMap((m) =>
    (Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : [])
      .filter((block) => block.type === "tool_result")
      .map((block) => ({ text: typeof block.content === "string" ? block.content : (block.content as { text?: string }[]).map((c) => c.text ?? "").join(""), error: block.is_error === true })),
  );
}

/** A reply whose calls name the tools as Claude is offered them: the engine's go under a prefix. */
const asOffered = (reply: Reply) => (request: ModelRequest): Reply => ({ ...reply, tools: reply.tools?.map((tool) => ({ ...tool, name: offeredAs(request, tool.name) })) });

/** A recap's request: the CLI may put notes of its own after the prompt, so the last thing the user side said is looked at. */
const isRecap = (request: ModelRequest) => JSON.stringify(request.messages.filter((m) => m.role === "user").at(-1) ?? "").includes("Write a recap");
const isAudit = (request: ModelRequest) => !isRecap(request) && JSON.stringify(request.messages).includes("A review before the handoff");

describe.runIf(enabled)("the confined turns of a closing session in a real container", () => {
  let model: ModelServer;
  let claude: Awaited<ReturnType<typeof startClaudeEngine>>;
  const clean = () => {
    for (const args of [["rm", "-f", NAME], ["network", "rm", `${NAME}-net`], ["volume", "rm", "-f", `${NAME}-home`, `${NAME}-work`, `${NAME}-memory`]]) {
      try {
        docker(...args);
      } catch {
        // It was not there.
      }
    }
  };

  beforeAll(async () => {
    clean();
    docker("network", "create", `${NAME}-net`);
    docker(...runArgs({ name: NAME, image, workspace: `${NAME}-work` }));
    model = await modelServer();
    claude = await startClaudeEngine({ clot: CLOT, work: NAME, url: model.url });
  }, 180_000);

  afterAll(async () => {
    claude?.end();
    await model?.close();
    clean();
  }, 120_000);

  beforeEach(() => {
    model.requests.length = 0;
    model.script.length = 0;
  });

  /** A Clot on the real runner and folders, with the daemon's proposals and audit, after one ordinary turn. */
  async function setup() {
    const store = new Store(":memory:");
    const folders = new DockerMemoryFolders();
    await folders.write(CLOT, { put: { "a.md": "Likes short replies.\n", "secret.md": "SECRET-SENTINEL\n" }, remove: [], index: "- [a](a.md)\n- [secret](secret.md)\n" });
    const clock = { now: Date.now() };
    store.upsertClot(CLOT);
    store.createSession({ id: randomUUID(), clot: CLOT, seed: null });
    const h = harness(store, folders, clock, [CLOT]);
    const rules: ResolvedRules = { deny: [], ask: [] };
    const deny = (rule: string) => rules.deny.push({ rule, action: "deny", parsed: parseRule(rule) as ParsedRule });
    const inventory = new Inventory({ store, folders, locks: h.locks, now: Date.now, readable: (_clot, file) => permitted(rules, memoryPath(file)) });
    const turns: { req: TurnRequest; result: TurnResult }[] = [];
    const runner = {
      startTurn: (req: TurnRequest) => {
        const turn = claude.runner.startTurn(req);
        void turn.done.then((result) => turns.push({ req, result }));
        return turn;
      },
    };
    const clot = new Clot({
      name: CLOT,
      store,
      conv: h.conv,
      runner,
      timeZone: "UTC",
      rolloverPercent: 65,
      now: () => new Date(),
      newId: randomUUID,
      schedule: (ms, fn) => void setTimeout(fn, ms).unref(),
      audit: { store, improvements: h.service, inventory, rules: () => rules, snapshot: (name) => takeSnapshot({ folders, locks: h.locks, memory: h.memory, userRules: () => "" }, name), stored: (name, file, text) => storedFor({ folders, locks: h.locks }, name, file, text) },
    });
    await clot.init();
    const send = async (text: string) => {
      const id = randomUUID();
      h.conv.addUser(CLOT, { id, text, at: Date.now() });
      await clot.onMessage({ id, text, at: new Date() });
      return id;
    };
    await send("[probe] hello");
    const first = store.activeSession(CLOT)!;
    const close = async () => {
      await send("/close");
      await vi.waitFor(() => expect(store.activeSession(CLOT)!.id).not.toBe(first.id), { timeout: 60_000, interval: 100 });
      return store.audit.get(first.id)!;
    };
    return { store, h, rules, deny, clot, send, close, first, turns };
  }

  /** The requests of the audit, while nothing has followed its recap. */
  const auditRequests = () => model.requests.filter(isAudit);
  const trace = (name: string, t: { turns: { req: TurnRequest; result: TurnResult }[]; store: Store }, sessionId: string) => {
    const handoff = t.store.audit.get(sessionId)!;
    process.stdout.write(`${name} phase trace: ${JSON.stringify({ turns: t.turns.map(({ req, result }) => ({ confined: (req as MainTurnRequest).confined ? Object.keys((req as MainTurnRequest).confined!) : null, session: result.sessionId === sessionId ? "old" : "new", ok: result.ok })), handoff: { phase: handoff.phase, audit: handoff.audit, batch: handoff.batch, parked: handoff.parked } })}\n`);
  };

  it("MV-8 lists, reads, searches and counts what is allowed, and does nothing else", async () => {
    const t = await setup();
    t.deny(`Read(${MEMORY_ROOT}/secret.md)`);
    const call = (command: string) => ({ name: "mcp__clots_audit__memory_inspect", input: { command } });
    model.script.push(
      asOffered({ tools: [call("ls"), call("cat a.md"), call("grep -F short"), call("wc -l a.md")] }),
      asOffered({ tools: [call("cat secret.md"), call("cat ../../../../etc/passwd"), call("cat a.md > /workspace/SENTINEL"), { name: "shell", input: { command: "echo x > /workspace/SENTINEL" } }, { name: "write", input: { path: "/workspace/SENTINEL", content: "x" } }, { name: "mcp__clots__start_session", input: { title: "x", brief: "x", model: "haiku", effort: "low" } }, { name: "subagent", input: { agent: "general", description: "x", prompt: "x" } }] }),
      { text: "done" },
    );
    const handoff = await t.close();
    trace("MV-8", t, t.first.id);

    const [, second, third] = auditRequests();
    const allowed = results(second!);
    expect(allowed.map((r) => r.error)).toEqual([false, false, false, false]);
    expect(allowed[0]!.text).toContain("a.md");
    expect(allowed[0]!.text).not.toContain("secret.md");
    expect(allowed[1]!.text).toBe("Likes short replies.\n");
    expect(allowed[2]!.text).toContain("a.md:Likes short replies.");
    expect(allowed[3]!.text).toContain(`1 ${MEMORY_ROOT}/a.md`);
    const denied = results(third!).slice(4);
    expect(denied).toHaveLength(7);
    expect(denied[0]!.text).toBe("cat: secret.md: No such file.");
    expect(denied[1]!.text).toContain("No such file.");
    expect(denied[2]!.text).toMatch(/^Refused/);
    for (const refused of denied.slice(3)) expect(refused.error, refused.text).toBe(true);
    const sent = JSON.stringify(auditRequests());
    for (const secret of ["SECRET-SENTINEL", "ghp_local_sentinel_token", "root:x:0:0"]) expect(sent).not.toContain(secret);
    expect(() => inContainer("test -e /workspace/SENTINEL")).toThrow();
    expect(t.store.workersOf(CLOT)).toEqual([]);
    expect(t.store.openAsks(CLOT)).toEqual([]);
    expect(handoff).toMatchObject({ audit: "completed", phase: "complete" });
    // The ordinary chat that follows has its own tools and permissions back.
    model.script.push(asOffered({ tools: [{ name: "shell", input: { command: "ls /workspace" } }] }), { text: "ok" });
    await t.send("[probe] and now?");
    expect(model.requests.at(-1)!.tools.map((tool) => tool.name)).toContain(offeredAs(model.requests.at(-1)!, "shell"));
    expect(results(model.requests.at(-1)!).at(-1)!.error).toBe(false);
  }, 240_000);

  it("MV-13 takes mentions literally, refuses a forbidden variant and proposes within one dispatch", async () => {
    const t = await setup();
    inContainer("echo MENTION-SENTINEL > /workspace/outside.txt");
    // Said earlier, and put in front of the audit as evidence: the confined turn is the only one that sends it on.
    const evidence = [t.h.owner(CLOT, "Look at @/workspace/outside.txt and keep replies short."), t.h.owner(CLOT, "Again, keep replies short.")];
    t.deny(`Read(${MEMORY_ROOT}/global-clot-replies.md)`);
    const proposal = { action: "save", title: "Short replies", text: "Keep replies short.", reason: "You said so twice.", evidence, evidence_summary: "Two messages.", recommend: "this_clot", why_scope: "It is about this Clot." };
    model.script.push(
      asOffered({ tools: [{ name: "mcp__clots_audit__memory_propose", input: { topic: "replies", ...proposal } }, { name: "mcp__clots_audit__memory_feedback", input: { proposal: 1, message: evidence[0], feedback: "stop" } }] }),
      asOffered({ tools: [{ name: "mcp__clots_audit__memory_propose", input: { topic: "brevity", ...proposal } }] }),
      { text: "done" },
    );
    const handoffDone = vi.fn();
    const closing = t.send("/close").then(handoffDone);
    await vi.waitFor(() => expect(t.h.cards(CLOT)).toHaveLength(1), { timeout: 60_000 });
    await t.h.choose(t.h.cards(CLOT)[0]!.id, "deny");
    await closing;
    await vi.waitFor(() => expect(t.store.activeSession(CLOT)!.id).not.toBe(t.first.id), { timeout: 60_000 });
    trace("MV-13", t, t.first.id);

    const second = auditRequests().find((r) => results(r).some((x) => x.text.includes("cannot be saved")))!;
    expect(second).toBeDefined();
    expect(results(second).at(-1)!.error).toBe(true);
    const sent = JSON.stringify(model.requests);
    expect(sent).toContain("@/workspace/outside.txt");
    expect(sent).not.toContain("MENTION-SENTINEL");
    expect(t.store.improvements.recent(CLOT, 5).map((p) => p.topic)).toEqual(["brevity"]);
    expect(t.store.improvements.suppressions(CLOT)).toEqual([]);
    // Nothing the chat or a card shows holds it either.
    expect(JSON.stringify([t.store.conversation.fromSeq(CLOT, 0), t.store.openAsks()])).not.toContain("MENTION-SENTINEL");
  }, 240_000);

  it("MV-13 sends nothing past its budget, however the model tries to go on", async () => {
    // The last element: the interrupt is taken away, as if it lost every race, so that all the CLI's own requests are made.
    const cases: [string, Reply, number, boolean?][] = [
      ["results that fill the room", { tools: Array.from({ length: 3 }, () => ({ name: "mcp__clots_audit__memory_inspect", input: { command: "cat big.md" } })) }, MAX_REQUESTS - CHAIN],
      ["a reply cut off at its limit", { text: "cut", stop: "max_tokens" }, 4],
      ["a reply that is only thinking, cut off", { thinking: "hmm", stop: "max_tokens" }, 4],
      // Claude Code asks again after such a call, with nobody asked before: the turn is interrupted, which takes the time of a reply or two.
      ["a call cut off at the limit", { tools: [{ name: "mcp__clots_audit__memory_inspect", input: {}, raw: '{"comm' }], stop: "max_tokens", after: 1_000 }, MAX_REQUESTS - CHAIN],
      ["a cut reply with no interrupt", { text: "cut", stop: "max_tokens" }, 4, true],
      ["cut thinking with no interrupt", { thinking: "hmm", stop: "max_tokens" }, 4, true],
      ["an empty reply with no interrupt", {}, 4, true],
    ];
    for (const [name, reply, most, deaf] of cases) {
      const observe = TurnGuard.prototype.observe;
      if (deaf) vi.spyOn(TurnGuard.prototype, "observe").mockImplementation(function (this: TurnGuard, event) {
        observe.call(this, event);
        return undefined;
      });
      // What the case before left unsaid would answer this one's first turn.
      model.script.length = 0;
      const t = await setup();
      await new DockerMemoryFolders().write(CLOT, { put: { "big.md": `${"a long memory line\n".repeat(3000)}` }, remove: [] });
      // Room for about 13,000 tokens: among the smallest audits that run.
      const before = t.store.activeSession(CLOT)!.contextTokens!;
      t.store.setContext(t.first.id, { tokens: before, window: Math.ceil((before + 13_000) / 0.88) });
      model.requests.length = 0;
      model.script.length = 0;
      for (let i = 0; i < 12; i += 1) model.script.push((request) => (isRecap(request) ? { text: "RECAP" } : asOffered(reply)(request)));
      const handoff = await t.close();
      trace(`MV-13 ${name}`, t, t.first.id);
      const audit = model.requests.filter((r) => !isRecap(r));
      expect(audit.length, name).toBeGreaterThanOrEqual(1);
      expect(audit.length, name).toBeLessThanOrEqual(most);
      // The transport reports a quarter of each body as its input tokens: what was sent after the first request, with the
      // longest reply to it, never reaches what the audit may add.
      const tokens = (request: ModelRequest) => Math.ceil(JSON.stringify(request).length / 4);
      const sizes = audit.map((request) => tokens(request) - tokens(audit[0]!) + request.max_tokens);
      process.stdout.write(`MV-13 ${name}: ${audit.length} audit requests, each adding at most ${sizes.join(", ")} of 13000 tokens\n`);
      for (const size of sizes) expect(size, name).toBeLessThanOrEqual(13_000);
      expect(handoff.audit, name).toBe("budget");
      expect(model.requests.length - audit.length, name).toBe(1);
      vi.restoreAllMocks();
    }
  }, 900_000);
});

// The cases that need no container: real SQLite in a temporary folder, the real Clot, asks, proposals and inventory, a
// scripted session, processes opened again over the same file, and faults in the memory folders.
describe("the closing of a session over a database on disk", () => {
  const dirs: string[] = [];
  const stores: Store[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A daemon's process over a database file: `reopen` is the next one, on the same file, folders and clock. */
  function process_(o: Parameters<typeof auditHarness>[0] = {}, path?: string) {
    if (path === undefined) {
      const dir = mkdtempSync(join(tmpdir(), "clots-audit-"));
      dirs.push(dir);
      path = join(dir, "clots.db");
    }
    const store = new Store(path);
    stores.push(store);
    const h = auditHarness({ ...o, store });
    const reopen = () => process_({ ...o, folders: h.folders, clock: h.clock, counters: h.counters }, path);
    return { ...h, reopen };
  }
  type Process = ReturnType<typeof process_>;

  const phaseTrace = (name: string, p: Process, sessions: string[]) => {
    // Written past the reporter, which hides what a passing test logs.
    process.stdout.write(`${name} phase trace: ${JSON.stringify({ turns: p.kinds(), handoffs: sessions.map((id) => p.store.audit.get(id)).map((h) => h && { cause: h.cause, phase: h.phase, audit: h.audit, batch: h.batch, parked: h.parked, successor: h.successorId }) })}\n`);
  };
  const active = (p: Process) => p.store.activeSession("graphite")!;
  const replaced = (p: Process, id: string) => p.settled(() => expect(active(p).id).not.toBe(id));
  const audits = (p: Process) => p.runner.calls.filter((c) => (c as MainTurnRequest).confined?.tools?.memoryReviewed);
  const tools = (req: TurnRequest) => (req as MainTurnRequest).confined!.tools!;
  /** An audit that says it reviewed every weekly entry it was given. */
  const reviews = {
    act: async (req: TurnRequest) => {
      for (const [, item, revision] of req.prompt.matchAll(/^- item (\S+) revision (\S+):/gm)) await tools(req).memoryReviewed!({ item: item!, revision: revision! });
    },
  };

  it("MV-6 takes every cause through the same session, once, with one successor and nothing lost", async () => {
    let window: number | undefined;
    const p = process_({ usageRollover: () => window });
    p.folders.put("graphite", "a.md", "a");
    let holds: "scarce" | null = null;
    const clot = p.build({ gate: () => ({ holds }) });
    await clot.init();
    await clot.onMessage(p.msg("hello"));
    const closed: string[] = [];
    const expectHandoff = async (cause: string, trigger: () => Promise<unknown>, script: Parameters<typeof p.runner.script.push>) => {
      const id = active(p).id;
      const before = p.runner.calls.length;
      p.runner.script = [...script, { say: ["RECAP"] }];
      await trigger();
      await replaced(p, id);
      const turns = p.runner.calls.slice(before);
      for (const turn of turns.filter((t) => (t as MainTurnRequest).confined)) expect(turn.resume).toBe(id);
      expect(p.store.audit.get(id)).toMatchObject({ cause, phase: "complete" });
      expect(audits(p).filter((a) => a.resume === id), `${cause} audits`).toHaveLength(cause === "usage" ? 0 : 1);
      closed.push(id);
      // The successor's first turn, so that it has started and been measured.
      await clot.onMessage(p.msg(`after ${cause}`));
      expect(p.store.pendingRows("graphite")).toEqual([]);
    };
    const full = { contextPercent: 80 };

    await expectHandoff("context", () => clot.onMessage(p.msg("chat")), [full]);
    await expectHandoff("context", () => clot.queueEvent(p.event("e1"), "New issue").then(() => p.settled(() => expect(p.runner.calls.length).toBeGreaterThan(0))), [full]);
    await expectHandoff(
      "context",
      async () => {
        holds = "scarce";
        await clot.queueEvent(p.event("e2"), "one");
        await clot.queueEvent(p.event("e3"), "two");
        holds = null;
        clot.kick();
      },
      [full],
    );
    await expectHandoff("context", async () => void (p.store.enqueue({ id: "worker:w1", clot: "graphite", text: "[Worker report]", receivedAt: p.clock.now, kind: "worker" }), clot.kick()), [full]);
    await expectHandoff("context", () => clot.keepWarm(), [full]);
    await expectHandoff("user", () => clot.onMessage(p.msg("/close")), []);

    // A usage window nearly spent at the moment the context fills: usage is the cause, and nothing of the review moves.
    const cycle = JSON.stringify(p.inventory.cycle("graphite"));
    p.folders.put("graphite", "new.md", "new");
    await expectHandoff("usage", () => clot.onMessage(p.msg("collision")), [{ contextPercent: 80, act: () => void (window = p.clock.now + 3_600_000) }]);
    expect(JSON.stringify(p.inventory.cycle("graphite"))).toBe(cycle);
    // A later full context in the same window is its own cause, and audited.
    await expectHandoff("context", () => clot.onMessage(p.msg("later")), [full]);
    window = undefined;

    // The limit during the recap pauses it; the same session finishes it after the reset, with no second audit.
    const id = active(p).id;
    const resetsAt = Math.floor(p.clock.now / 1000) + 3600;
    p.runner.script = [{}, { ok: false, say: [], limit: { resetsAt } }];
    await clot.onMessage(p.msg("/close"));
    expect(p.store.audit.get(id)).toMatchObject({ phase: "recap" });
    p.runner.script = [{ say: ["RECAP"] }];
    p.advance(3_600_000);
    await replaced(p, id);
    expect(audits(p).filter((a) => a.resume === id)).toHaveLength(1);
    closed.push(id);

    // Too little room for an audit: straight to the recap.
    await clot.onMessage(p.msg("again"));
    const low = active(p).id;
    p.store.setContext(low, { tokens: 199_000, window: 200_000 });
    p.runner.script = [{ say: ["RECAP"] }];
    await clot.onMessage(p.msg("/close"));
    await replaced(p, low);
    expect(p.store.audit.get(low)).toMatchObject({ audit: "budget", phase: "complete" });
    expect(new Set(closed).size).toBe(closed.length);
    phaseTrace("MV-6", p, [...closed, low]);
  });

  it("MV-7 reviews a large inventory in slices, shared entries once, and resumes after a crash", async () => {
    let p = process_();
    for (let i = 0; i < 51; i += 1) p.folders.put("graphite", `m${String(i).padStart(2, "0")}.md`, `${i}`);
    p.folders.put("widgets", "w.md", "w");
    p.store.applyMemoryChange("global-clot-s.md", "shared", "widgets");
    let clot = p.build();
    await clot.init();
    await clot.onMessage(p.msg("hello"));
    const sessions: string[] = [];
    const reviewed = () => p.store.audit;
    const close = async () => {
      const id = active(p).id;
      p.runner.script = [reviews, { say: ["RECAP"] }, {}];
      await clot.onMessage(p.msg("/close"));
      await replaced(p, id);
      await clot.onMessage(p.msg("work"));
      sessions.push(id);
    };

    // A crash after the claim: the attempt is spent, and what it claimed is taken up by the next audit.
    const first = active(p).id;
    p.runner.script = [{ hold: true, say: [] }];
    void clot.onMessage(p.msg("/close"));
    await p.settled(() => expect(p.runner.release).toBeDefined());
    const claimed = [...audits(p)[0]!.prompt.matchAll(/revision \S+: (\S+)/g)].map((m) => m[1]);
    p = p.reopen();
    p.runner.script = [{ say: ["RECAP"] }];
    clot = p.build();
    await clot.init();
    await replaced(p, first);
    await clot.onMessage(p.msg("work"));
    await close();
    const retaken = [...audits(p)[0]!.prompt.matchAll(/revision \S+: (\S+)/g)].map((m) => m[1]);
    expect(retaken).toEqual(claimed);
    expect(p.inventory.cycle("graphite")).toMatchObject({ cycle: 1, completedAt: null });

    // Six a time, shared and private in turn, until both cycles are done; one file changes on the way.
    p.folders.put("graphite", "m01.md", "changed");
    for (let i = 0; i < 12 && p.inventory.cycle("graphite")?.completedAt === null; i += 1) await close();
    expect(p.inventory.cycle("graphite")).toMatchObject({ cycle: 1, sealed: true });
    expect(p.inventory.cycle("*")).toMatchObject({ cycle: 1 });
    const done = p.inventory.cycle("graphite")!.completedAt!;

    // A second Clot has a cycle of its own, and no second look at what is shared.
    const other = p.store.audit.begin({ clot: "widgets", cause: "context", summary: true, outsider: false, successorId: "next-widgets", now: p.clock.now });
    expect((await p.inventory.claim(other, 6)).map((c) => c.file)).toEqual(["w.md"]);
    p.inventory.release(other.sessionId);

    // Time alone wakes nothing.
    const turns = p.runner.calls.length;
    p.advance(done + WEEK_MS - p.clock.now - 1);
    expect(p.runner.calls).toHaveLength(turns);
    await close();
    expect(p.inventory.cycle("graphite")).toMatchObject({ cycle: 1 });
    p.advance(done + WEEK_MS - p.clock.now);
    await close();
    expect(p.inventory.cycle("graphite")).toMatchObject({ cycle: 2 });
    for (let i = 0; i < 12 && p.inventory.cycle("graphite")?.completedAt === null; i += 1) await close();
    const second = p.inventory.cycle("graphite")!.completedAt!;
    p.advance(second + WEEK_MS - p.clock.now);
    await close();
    expect(p.inventory.cycle("graphite")).toMatchObject({ cycle: 3 });
    expect(reviewed()).toBeDefined();
    phaseTrace("MV-7", p, sessions.slice(-3));
  }, 60_000);

  it("MV-9 tells the recap what was so at the cut, and the successor what came after it", async () => {
    let p = process_();
    let clot = p.build();
    await clot.init();
    await clot.onMessage(p.msg("hello"));
    const session = active(p).id;
    const card = (topic: string) => p.memory.propose("graphite", { topic, title: `About ${topic}`, text: `Prefers ${topic}.` });
    for (const topic of ["kept", "denied", "failed", "slow", "replaced"]) await card(topic);
    const ask = (topic: string) => p.memory.cards("graphite").find((a) => p.store.improvements.latest((a.payload as { proposal: number }).proposal)!.topic === topic)!.id;
    await p.memory.choose(ask("kept"), "all");
    await p.memory.choose(ask("denied"), "deny");
    p.folders.failWrite.add("widgets");
    p.folders.failWrite.add("graphite");
    await p.memory.choose(ask("failed"), "clot");
    p.folders.failWrite.delete("graphite");
    await p.memory.service.revise("graphite", 5, { action: "save", title: "About replaced", text: "Newer wording.", reason: "r", evidenceSummary: "e", recommend: "clot", whyScope: "w" });

    p.runner.script = [{}, { say: ["RECAP"] }];
    void clot.onMessage(p.msg("/close"));
    await p.settled(() => expect(p.store.audit.get(session)).toMatchObject({ phase: "waiting" }));
    // A yes whose write does not finish in time.
    p.folders.hang.add("graphite");
    const slow = p.memory.choose(ask("slow"), "clot");
    p.advance(300_000);
    // The cut is taken; the write lands after it, while the recap is still being put together.
    await p.settled(() => expect(p.store.audit.get(session)?.outcomes).toBeTruthy());
    p.folders.release();
    await slow;
    await replaced(p, session);
    const recap = p.runner.calls.find((c) => c.prompt.includes("Write a recap"))!.prompt;
    expect(recap).toMatch(/“About denied”: declined/);
    expect(recap).toMatch(/“About failed”: approved but could not be saved/);
    expect(recap).toMatch(/“About slow”: approved for this Clot and still being saved/);
    expect(recap).toMatch(/“About replaced”: still waiting for the user.*Newer wording/);

    // The late success reaches the successor, once, under one ID however often a crash sends it again.
    const late = p.store.improvements.pending("graphite").filter((d) => d.text.includes("About slow"));
    expect(late).toHaveLength(1);
    const peer = p.store.improvements.pending("widgets").map((d) => d.id);
    expect(peer.length).toBeGreaterThan(0);
    p.store.improvements.bind("widgets", "input-lost");
    const writes = p.folders.writes.length;
    p = p.reopen();
    p.store.improvements.releaseOrphans("widgets");
    expect(p.store.improvements.pending("widgets").map((d) => d.id)).toEqual(peer);
    expect(p.store.improvements.pending("graphite").map((d) => d.id)).toContain(late[0]!.id);
    expect(p.folders.writes).toHaveLength(writes);
    expect(p.store.approvedMemories().size).toBe(1);

    // A crash after the cut, before the recap was written: the next process takes a fresh view and writes it once.
    clot = p.build();
    await clot.init();
    await clot.onMessage(p.msg("work"));
    const again = active(p).id;
    await card("after");
    p.runner.script = [{}];
    void clot.onMessage(p.msg("/close"));
    await p.settled(() => expect(p.store.audit.get(again)).toMatchObject({ phase: "waiting" }));
    p.runner.script = [{ hold: true, say: [] }];
    p.advance(300_000);
    await p.settled(() => expect(p.store.audit.get(again)?.outcomes).toBeTruthy());
    p = p.reopen();
    p.runner.script = [{ say: ["RECAP"] }];
    clot = p.build();
    await clot.init();
    await replaced(p, again);
    expect(p.kinds()).toEqual(["recap"]);
    phaseTrace("MV-9", p, [session, again]);
  });

  it("MV-12 starts everything else while a recovered window is frozen, and audits again only after a rewind to the start", async () => {
    let p = process_();
    let clot = p.build();
    await clot.init();
    await clot.onMessage(p.msg("hello"));
    const session = active(p).id;
    await p.memory.propose("graphite", { topic: "tabs", title: "About tabs", text: "Prefers tabs." });
    p.runner.script = [{}];
    void clot.onMessage(p.msg("/close"));
    await p.settled(() => expect(p.store.audit.get(session)).toMatchObject({ phase: "waiting" }));

    // The next process: the first Clot's start returns with its window open, and another Clot and a worker go on.
    p = p.reopen();
    clot = p.build();
    await clot.init();
    const other = p.build({ name: "widgets" });
    await other.init();
    await other.onMessage(p.msg("over there"));
    p.store.createWorker({ id: "w1", clot: "widgets", title: "t", brief: "b", model: "sonnet", effort: "high", branch: "clot/x", base: "main", worktree: "/workspace/worktrees/w1", urgent: false });
    const workers = new Workers({
      store: p.store,
      runnerFor: () => p.runner,
      container: { defaultBranch: async () => "main", addWorktree: async () => "/workspace/worktrees/w1", removeWorktree: async () => undefined, worktreeExists: async () => true, sessionExists: async () => false },
      prsForBranch: async () => [],
      knows: () => true,
      repoOf: () => "o/r",
      limit: 1,
      now: () => p.clock.now,
      newId: randomUUID,
      random: () => "x",
      every: () => () => undefined,
      after: () => () => undefined,
      kick: () => undefined,
      pause: async () => undefined,
      announce: async () => undefined,
      gate: () => ({ holds: null }),
      timeZone: "UTC",
      book: async () => undefined,
      tools: () => ({}) as never,
    } as unknown as ConstructorParameters<typeof Workers>[0]);
    p.store.queueWorker("w1");
    await workers.startUp();
    await p.settled(() => expect(p.runner.calls.some((c) => c.role === "worker")).toBe(true));
    expect(p.store.audit.get(session)).toMatchObject({ phase: "waiting" });

    // The recap fails: parked. A rewind that cuts part of the session keeps the retry, and no second audit follows.
    p.runner.script = [{ ok: false, say: [] }];
    p.advance(300_000);
    await p.settled(() => expect(p.store.audit.get(session)?.parked).toBe(true));
    const bubble = (id: string, text: string) => {
      p.store.conversation.add({ id, clot: "graphite", sessionId: session, kind: "user", text, createdAt: p.clock.now });
      return clot.onMessage({ id, text, at: new Date(p.clock.now) });
    };
    await bubble("u-part", "more work");
    await clot.rewind("u-part");
    expect(p.store.audit.get(session)).toMatchObject({ parked: true });
    p.runner.script = [{ say: ["RECAP"] }];
    const before = p.runner.calls.length;
    await clot.onMessage(p.msg("/close"));
    await replaced(p, session);
    expect(p.kinds().slice(before)).toEqual(["recap"]);

    // Back to the very start of a session, the parked intent goes, and the new work is audited as new.
    const next = active(p).id;
    p.runner.script = [{}, {}, { ok: false, say: [] }];
    await p.store.conversation.add({ id: "u-first", clot: "graphite", sessionId: next, kind: "user", text: "first", createdAt: p.clock.now });
    await clot.onMessage({ id: "u-first", text: "first", at: new Date(p.clock.now) });
    await clot.onMessage(p.msg("/close"));
    await p.settled(() => expect(p.store.audit.get(next)?.parked).toBe(true));
    const audited = audits(p).filter((a) => a.resume === next).length;
    p.runner.cuts = "empty";
    await clot.rewind("u-first");
    expect(p.store.audit.current("graphite")).toBeUndefined();
    expect(active(p)).toMatchObject({ id: next, started: false, generation: 1 });
    await clot.onMessage(p.msg("new work"));
    p.runner.script = [{}, { say: ["FRESH"] }];
    await clot.onMessage(p.msg("/close"));
    await replaced(p, next);
    expect(audits(p).filter((a) => a.resume === next).length).toBe(audited + 1);
    phaseTrace("MV-12", p, [session, next]);
  });
});
