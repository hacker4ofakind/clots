import { describe, expect, it, vi } from "vitest";
import type { EditRequest } from "../src/improvements/project/types.js";
import type { RemoteOp } from "./helpers/fake-github.js";
import { GUIDANCE, HOUR, projectHarness, refIn, worker } from "./helpers/project.js";

const POLICY = { repositoryId: "101", target: "main", paths: ["docs", "CLAUDE.md"], maxFiles: 2, maxChangedBytes: 2000 };
const NEW_SETUP = "# Setup\n\nRun `pnpm install` twice.\n";
type H = ReturnType<typeof projectHarness>;
const make = (o: Parameters<typeof projectHarness>[0] = {}) => projectHarness({ publish: true, ...o });
const housekeeping = (h: H) => h.github.pulls.filter((p) => p.branch.startsWith("clots/housekeeping-"));
const count = (h: H, op: RemoteOp) => h.github.log.filter((l) => l.op === op).length;

describe("publishing an approved change", () => {
  it("opens one housekeeping pull request, and says available only once the branch holds it", async () => {
    const h = make();
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    expect(h.phase(ref)).toBe("pr_open");
    const [pull] = housekeeping(h);
    expect(h.github.writes()).toEqual([`createBranch ${pull!.branch}`, `commitOn ${pull!.branch}: +docs/setup.md`, `openPull ${pull!.branch} into main`]);
    expect(h.github.text("main", "docs/setup.md")).toBe(GUIDANCE["docs/setup.md"]);
    expect(h.store.improvements.get(ref)!.effect).toBe("applying");
    expect(h.notes().at(-1)).toContain("waiting to be merged");
    h.github.merge(pull!.number);
    await h.idle();
    expect(h.phase(ref)).toBe("available");
    expect(h.store.improvements.get(ref)!.effect).toBe("applied");
    expect(h.github.text("main", "docs/setup.md")).toBe(NEW_SETUP);
    expect(h.notes().at(-1)).toContain("A checkout that is already open has it after its next update");
    const said = h.notes().length;
    await h.idle();
    expect(h.notes()).toHaveLength(said);
    expect(h.store.improvements.pending("graphite")).toEqual([]);
  });

  it("publishes nothing of why, or who asked", async () => {
    const h = make();
    await h.approve("home", h.small("home"));
    await h.idle();
    const message = h.github.commits.get(h.github.branches.get(housekeeping(h)[0]!.branch)!)!.message;
    expect(message).toMatch(/^Update docs\/setup\.md\n\nClots-change: a\S+$/);
  });

  it("commits directly only as the setting allows, and takes the other way when GitHub turns that down", async () => {
    const h = make({ policies: [POLICY] });
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    expect(h.phase(ref)).toBe("available");
    expect(h.github.writes()).toEqual(["commitOn main: +docs/setup.md"]);

    const raced = make({ policies: [POLICY] });
    const second = await (async () => {
      raced.github.fail("commitOn", "before", "refused");
      return raced.approve("home", raced.small("home"));
    })();
    await raced.idle();
    expect(raced.phase(second)).toBe("pr_open");
    expect(raced.github.text("main", "docs/setup.md")).toBe(GUIDANCE["docs/setup.md"]);

    const revoked = make({ policies: [POLICY] });
    await revoked.propose("home", revoked.small("home"));
    revoked.state.policies = [];
    await revoked.answer("home");
    await revoked.idle();
    expect(revoked.github.writes().some((w) => w.startsWith("commitOn main"))).toBe(false);
    expect(housekeeping(revoked)).toHaveLength(1);
  });

  it("sends a direct batch that is too much together as a pull request, whole", async () => {
    const h = make({ policies: [{ ...POLICY, maxFiles: 1 }] });
    h.github.open({ branch: "feature" });
    await h.approve("home", h.small("home"));
    await h.approve("graphite", h.small("graphite", "deploy"));
    await h.idle();
    h.github.close(1);
    await h.idle();
    const { branch } = housekeeping(h)[0]!;
    expect(h.github.writes()).toEqual([`createBranch ${branch}`, `commitOn ${branch}: +docs/deploy.md +docs/setup.md`, `openPull ${branch} into main`]);
  });

  it("waits for other work from the first approval that had to, across Clots, restarts and later ones, to the minute", async () => {
    const h = make();
    h.github.open({ branch: "feature" });
    const t0 = h.clock.now;
    const first = await h.approve("home", h.small("home"));
    await h.idle();
    expect(h.phase(first)).toBe("deferred");
    const due = h.store.projects.get(first)!.dueAt!;
    expect(due - t0).toBeLessThan(HOUR * 12 + 10_000);
    await h.advance(11 * HOUR);
    const second = await h.approve("graphite", h.small("graphite", "deploy"));
    await h.idle();
    h.publisher.stop();
    const again = make({ store: h.store, github: h.github, clock: h.clock });
    await again.publisher.start();
    expect(again.store.projects.get(second)).toMatchObject({ phase: "deferred", dueAt: due });
    await again.advance(due - again.clock.now - 1);
    expect(again.github.writes()).toEqual([]);
    again.github.push("main", { "src/newer.ts": "1\n" });
    await again.advance(1);
    expect(housekeeping(again)).toHaveLength(1);
    const { branch } = housekeeping(again)[0]!;
    expect(again.github.text(branch, "src/newer.ts")).toBe("1\n");
    expect([again.github.text(branch, "docs/setup.md"), again.github.text(branch, "docs/deploy.md")]).toEqual([NEW_SETUP, "# Deploy\n\nPush a signed tag.\n"]);
    expect(count(again, "commitOn")).toBe(1);
  });

  it("goes as soon as the other work is over, with or without a delivery saying so", async () => {
    const h = make({ policies: [POLICY] });
    const other = h.github.open({ branch: "feature" });
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    h.github.close(other.number);
    // No webhook: the refresh finds it.
    await h.advance(10 * 60_000);
    expect(h.phase(ref)).toBe("available");
    const unknown = make();
    const pull = unknown.github.open({ branch: "feature" });
    const second = await unknown.approve("home", unknown.small("home"));
    await unknown.idle();
    unknown.github.close(pull.number);
    await unknown.idle();
    expect(unknown.phase(second)).toBe("pr_open");
  });

  it("never takes what it could not read for clear", async () => {
    const h = make({ policies: [POLICY] });
    const ref = refIn(await h.propose("home", h.small("home")));
    for (let i = 0; i < 40; i += 1) h.github.fail("openPulls");
    await h.answer("home");
    await h.idle();
    expect(h.github.writes()).toEqual([]);
    expect(h.phase(ref)).toBe("queued");
    // The second look, a minute later, is what gets a message.
    await h.advance(60_000);
    expect(h.notes().at(-1)).toContain("not known what else is open");
    expect(h.timers.length).toBe(1);
  });

  it("joins the open housekeeping pull request, and leaves one alone that someone else worked on", async () => {
    const h = make();
    await h.approve("home", h.small("home"));
    await h.idle();
    const second = await h.approve("graphite", h.small("graphite", "deploy"));
    await h.idle();
    expect(housekeeping(h)).toHaveLength(1);
    expect(h.store.projects.get(second)!.pull).toBe(housekeeping(h)[0]!.number);
    const first = housekeeping(h)[0]!;
    const foreign = h.github.push(first.branch, { "src/foreign.ts": "1\n" });
    const third = await h.approve("home", { kind: "map", edits: [{ op: "write", path: "src/CLAUDE.md", text: "# Source\n" }] });
    await h.idle();
    expect(h.github.branches.get(first.branch)).toBe(foreign);
    expect(housekeeping(h)).toHaveLength(2);
    expect(h.phase(third)).toBe("pr_open");
  });

  it("adds to its open pull request only what still fits there, and sends the rest another way", async () => {
    const h = make();
    await h.approve("home", h.small("home"));
    await h.idle();
    h.publisher.stop();
    h.github.push("main", { "docs/deploy.md": "# Deploy\n\nPush a tag.\n\nThen wait.\n" });
    const fits = await h.approve("home", { kind: "map", edits: [{ op: "write", path: "src/CLAUDE.md", text: "# Source\n" }] });
    const behind = await h.approve("graphite", h.small("graphite", "deploy"));
    const again = make({ store: h.store, github: h.github, clock: h.clock });
    await again.publisher.start();
    await again.idle();
    const [first, second] = housekeeping(again);
    expect([again.store.projects.get(fits)!.pull, again.store.projects.get(behind)!.pull]).toEqual([first!.number, second!.number]);
    expect(again.github.text(first!.branch, "docs/deploy.md")).toBe(GUIDANCE["docs/deploy.md"]);
    expect(again.github.text(second!.branch, "docs/deploy.md")).toBe("# Deploy\n\nPush a signed tag.\n\nThen wait.\n");
  });

  it("keeps the order of approval where a change cannot join yet and a later one touches the same", async () => {
    const h = make();
    await h.approve("home", h.small("home"));
    await h.idle();
    h.publisher.stop();
    h.github.push("main", { "docs/deploy.md": "# Deploy\n\nPush a tag.\n\nThen wait.\n" });
    const map: EditRequest = { op: "write", path: "src/CLAUDE.md", text: "# Source\n" };
    const older = await h.approve("home", { kind: "document", edits: [h.replace("home", "docs/deploy.md", "Push a tag.", "Push a signed tag."), { op: "write", path: "docs/x.md", text: "# X\n" }, h.replace("home", "CLAUDE.md", "Tests are in `tests/`.", "Tests are in `tests/`. See [x](docs/x.md).")] });
    const newer = await h.approve("graphite", { kind: "map", edits: [h.replace("graphite", "CLAUDE.md", "## Docs", "## Documents")] });
    const apart = await h.approve("home", { kind: "map", edits: [map] });
    const again = make({ store: h.store, github: h.github, clock: h.clock });
    await again.publisher.start();
    await again.idle();
    const [first, second] = housekeeping(again);
    expect([again.store.projects.get(apart)!.pull, again.store.projects.get(older)!.pull]).toEqual([first!.number, second!.number]);
    expect(again.store.projects.get(newer)).toMatchObject({ phase: "queued", reason: "overlap" });
  });

  it("does not commit to a pull request that closed while it waited for the branch", async () => {
    let calls = 0;
    let free = false;
    const h = make({ hold: () => (free || (calls += 1) === 1 ? () => undefined : undefined) });
    const pull = h.github.open({ branch: "clot/w1" });
    worker(h.store, "home", "w1", { pr: pull.number, branch: "clot/w1", status: "idle" });
    const ref = await h.approve("home", { ...h.small("home"), related: { number: pull.number, reason: "It documents the flag this adds." } });
    await h.idle();
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "claimed", reason: "busy_branch" });
    h.github.close(pull.number);
    free = true;
    await h.idle();
    expect(h.phase(ref)).toBe("review");
    expect(h.github.writes()).toEqual([]);
  });

  it("writes a commit down for its change and its worker together, or not at all", async () => {
    const h = make();
    const pull = h.github.open({ branch: "clot/w1" });
    worker(h.store, "home", "w1", { pr: pull.number, branch: "clot/w1", status: "idle" });
    vi.spyOn(h.store.projects, "advance").mockImplementationOnce(() => {
      throw new Error("stopped here");
    });
    const ref = await h.approve("home", { ...h.small("home"), related: { number: pull.number, reason: "It documents the flag this adds." } });
    await h.idle();
    expect(h.store.projects.advanced("101", "clot/w1")).toBe(h.github.branches.get("clot/w1"));
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "pr_open", owned: true, commit: h.github.branches.get("clot/w1") });
    expect(count(h, "commitOn")).toBe(1);
  });

  it("waits out its time after a failure, whatever else wakes the branch", async () => {
    for (const op of ["openPulls", "commitOn"] as const) {
      const h = make();
      const ref = refIn(await h.propose("home", h.small("home")));
      const before = count(h, op);
      h.github.fail(op);
      await h.answer("home");
      await h.idle();
      await h.idle();
      expect(count(h, op) - before).toBe(1);
      await h.advance(60_000);
      expect(h.phase(ref)).toBe("pr_open");
    }
  });

  it("keeps a second change to the same file until the first is in, then shows it again", async () => {
    const h = make();
    await h.approve("home", h.small("home"));
    const second = await h.approve("graphite", h.small("graphite", "setup", "Run `pnpm install`, then test."));
    await h.idle();
    expect(h.phase(second)).toBe("queued");
    expect(h.store.projects.get(second)!.reason).toBe("overlap");
    h.github.merge(housekeeping(h)[0]!.number);
    await h.idle();
    expect(h.phase(second)).toBe("review");
    expect(count(h, "commitOn")).toBe(1);
  });

  it("commits a related change to its pull request between the worker's turns, and touches no checkout", async () => {
    const h = make();
    h.github.push("clot/w1", { "src/flag.ts": "1\n" });
    const pull = h.github.open({ branch: "clot/w1" });
    worker(h.store, "home", "w1", { pr: pull.number, branch: "clot/w1", status: "idle" });
    h.branches.busy.add("clot/w1");
    const ref = await h.approve("home", { ...h.small("home", "setup"), related: { number: pull.number, reason: "It documents the flag this adds." } });
    await h.idle();
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "queued", reason: "busy_branch" });
    expect(h.github.writes()).toEqual([]);
    h.branches.busy.clear();
    await h.idle();
    expect(h.phase(ref)).toBe("pr_open");
    expect(h.github.writes()).toEqual(["commitOn clot/w1: +docs/setup.md"]);
    expect(h.merges.withdrawn).toEqual(["1"]);
    expect(h.store.projects.advanced("101", "clot/w1")).toBe(h.github.branches.get("clot/w1"));
    expect(h.store.getWorker("w1")).toMatchObject({ worktree: "/workspace/worktrees/w1", branch: "clot/w1" });
    h.github.check = { state: "failed", failed: 1 };
    await h.idle();
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "blocked", reason: "checks" });
    h.github.check = { state: "unknown", failed: 0 };
    await h.idle();
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "pr_open", reason: "checks_unknown" });
    h.github.merge(pull.number);
    await h.idle();
    expect(h.phase(ref)).toBe("available");
  });

  it("asks again when the pull request it was for closed, went elsewhere, or lost the commit", async () => {
    const related = async (h: H) => {
      const pull = h.github.open({ branch: "clot/w1" });
      worker(h.store, "home", "w1", { pr: pull.number, branch: "clot/w1", status: "idle" });
      h.branches.busy.add("clot/w1");
      const ref = await h.approve("home", { ...h.small("home"), related: { number: pull.number, reason: "It documents the flag this adds." } });
      await h.idle();
      return { pull, ref };
    };
    const closed = make();
    const one = await related(closed);
    closed.github.close(one.pull.number);
    closed.branches.busy.clear();
    await closed.idle();
    expect(closed.phase(one.ref)).toBe("review");
    expect(closed.github.writes()).toEqual([]);

    const retargeted = make();
    const two = await related(retargeted);
    retargeted.github.pulls[0]!.base = "next";
    retargeted.branches.busy.clear();
    await retargeted.idle();
    expect(retargeted.store.projects.get(two.ref)).toMatchObject({ phase: "review", reason: "route" });

    const rewritten = make();
    const three = await related(rewritten);
    const before = rewritten.github.branches.get("clot/w1")!;
    rewritten.branches.busy.clear();
    await rewritten.idle();
    rewritten.github.move("clot/w1", before);
    await rewritten.idle();
    expect(rewritten.store.projects.get(three.ref)).toMatchObject({ phase: "review", reason: "orphaned" });
    expect(rewritten.store.improvements.latest(three.ref.id)).toMatchObject({ revision: 2, decision: "pending" });
    expect(count(rewritten, "commitOn")).toBe(1);
  });

  it("goes on over an unrelated move of the branch, and asks again over one that matters", async () => {
    const h = make();
    const ref = refIn(await h.propose("home", h.small("home")));
    h.github.push("main", { "src/index.ts": "export const a = 1;\n" });
    await h.answer("home");
    await h.idle();
    expect(h.phase(ref)).toBe("pr_open");
    expect(h.github.text(housekeeping(h)[0]!.branch, "src/index.ts")).toBe("export const a = 1;\n");

    const touched = make();
    const other = refIn(await touched.propose("home", touched.small("home")));
    touched.github.push("main", { "docs/setup.md": `${GUIDANCE["docs/setup.md"]}\nNewer.\n` });
    await touched.answer("home");
    await touched.idle();
    expect(touched.github.writes()).toEqual([]);
    const next = touched.store.improvements.latest(other.id)!;
    expect(next).toMatchObject({ revision: 2, decision: "pending" });
    expect(next.project!.patch.files[0]!.after).toBe(`${NEW_SETUP}\nNewer.\n`);
    expect(touched.cards("home")).toHaveLength(1);
  });

  it.each([
    ["createBranch", "after"],
    ["commitOn", "after"],
    ["openPull", "after"],
    ["createBranch", "before"],
    ["commitOn", "before"],
    ["openPull", "before"],
  ] as const)("makes one of each when %s fails %s its effect and the daemon starts again", async (op, when) => {
    const h = make();
    h.github.fail(op, when);
    const ref = await h.approve("home", h.small("home"));
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
    h.publisher.stop();
    const again = make({ store: h.store, github: h.github, clock: h.clock });
    await again.publisher.start();
    await again.idle();
    expect(again.phase(ref)).toBe("pr_open");
    expect(housekeeping(again)).toHaveLength(1);
    expect([...again.github.branches.keys()].filter((b) => b.startsWith("clots/"))).toHaveLength(1);
    const branch = housekeeping(again)[0]!.branch;
    expect(again.github.commits.get(again.github.branches.get(branch)!)!.parents).toEqual([again.github.branches.get("main")]);
  });

  it("never takes a name that is there, and stops where someone else moved its branch", async () => {
    const h = make();
    const release = h.github.hold("createBranch");
    await h.approve("home", h.small("home"));
    for (let i = 0; i < 50 && count(h, "createBranch") === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const name = h.github.log.find((l) => l.op === "createBranch")!.detail;
    const theirs = h.github.push(name, { "src/theirs.ts": "1\n" });
    release();
    await h.idle();
    expect(h.github.branches.get(name)).toBe(theirs);
    expect(housekeeping(h)).toHaveLength(1);
    expect(housekeeping(h)[0]!.branch).not.toBe(name);

    const raced = make();
    const hold = raced.github.hold("commitOn");
    const ref = await raced.approve("home", raced.small("home"));
    for (let i = 0; i < 80 && count(raced, "commitOn") === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const branch = raced.github.log.find((l) => l.op === "createBranch")!.detail;
    raced.github.push(branch, { "src/theirs.ts": "1\n" });
    hold();
    await raced.idle();
    expect(raced.store.projects.get(ref)).toMatchObject({ phase: "review", reason: "conflict" });
    expect(housekeeping(raced)).toHaveLength(0);
  });

  it("opens its pull request on an ordinary repository, and stops with a new card when its branch held something else", async () => {
    const h = make();
    const shown = refIn(await h.propose("home", h.small("home")));
    expect(h.view(h.cards("home")[0]!.id).proposal!.project!.conditions.join(" ")).toContain("GitHub cannot pin a new pull request to a commit");
    h.github.beforeOpen = (branch) => void h.github.push(branch, { "src/theirs.ts": "1\n" });
    await h.answer("home");
    await h.idle();
    expect(h.store.projects.get(shown)).toMatchObject({ phase: "review", reason: "conflict" });
    expect(h.store.improvements.latest(shown.id)).toMatchObject({ revision: 2, decision: "pending" });
    const [pull] = housekeeping(h);
    expect(pull).toMatchObject({ state: "open" });
    expect(h.github.text(pull!.branch, "src/theirs.ts")).toBe("1\n");
    expect(count(h, "openPull")).toBe(1);
  });

  it("looks at the branch again each time: an update from the target is fine, anything else stops it", async () => {
    const h = make();
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    const [pull] = housekeeping(h);
    h.github.push("main", { "src/newer.ts": "1\n" });
    h.github.update(pull!.number);
    await h.idle();
    expect(h.phase(ref)).toBe("pr_open");
    h.github.update(pull!.number, { "src/smuggled.ts": "1\n" });
    await h.idle();
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "review", reason: "conflict" });
    expect(h.store.improvements.latest(ref.id)!.decision).toBe("pending");
  });

  it("does not ask GitHub again for what it turned down before the owner says so", async () => {
    const h = make();
    h.github.fail("openPull", "before", "refused");
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    await h.advance(HOUR);
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "blocked", reason: "refused" });
    expect(count(h, "openPull")).toBe(1);
    // GitHub that cannot be read meanwhile does not wipe the refusal out.
    h.github.fail("pullsOf");
    h.github.fail("pullsOf");
    await h.advance(HOUR);
    await h.advance(HOUR);
    await h.advance(HOUR);
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "blocked", reason: "refused" });
    expect(count(h, "openPull")).toBe(1);
    expect(h.service.feedback("home", { proposal: ref.id, message: h.owner("home", "Try publishing it again."), feedback: "retry" })).toContain("tried again");
    await h.idle();
    expect(h.phase(ref)).toBe("pr_open");
  });

  it("counts the same change by someone else as there, and not as its own", async () => {
    const h = make();
    const ref = refIn(await h.propose("home", h.small("home")));
    h.github.push("main", { "docs/setup.md": NEW_SETUP });
    await h.answer("home");
    await h.idle();
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "available", owned: false });
    expect(h.github.writes()).toEqual([]);
  });

  it("tells closed from merged, and publishes nothing again by itself", async () => {
    const h = make();
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    h.github.close(housekeeping(h)[0]!.number);
    await h.idle();
    expect(h.phase(ref)).toBe("closed");
    expect(h.notes().at(-1)).toContain("does not publish it again by itself");
    await h.advance(13 * HOUR);
    expect(housekeeping(h)).toHaveLength(1);
  });

  it("waits as long as GitHub asks", async () => {
    const h = make();
    h.github.fail("repo", "before", "throttled", h.clock.now + HOUR);
    const ref = refIn(await h.propose("home", h.small("home")));
    expect(ref).toBeUndefined();
    const later = refIn(await h.propose("home", h.small("home")));
    h.github.fail("repo", "before", "throttled", h.clock.now + HOUR);
    await h.answer("home");
    await h.idle();
    const asked = h.github.log.length;
    await h.idle();
    expect(h.github.log).toHaveLength(asked);
    await h.advance(HOUR);
    expect(h.phase(later)).toBe("pr_open");
  });
});

describe("the owner's rules at publication", () => {
  const ASK = { rule: "Clots(project_publish_*)", action: "ask" };
  const question = (h: H, clot = "home") => h.store.openAsks(clot).find((a) => a.kind === "publication");

  it("asks once more for a rule that asks, without a turn, and goes on once", async () => {
    const h = make({ permissions: [ASK] });
    const ref = refIn(await h.propose("home", h.small("home")));
    expect(h.view(h.cards("home")[0]!.id).proposal!.choices[0]!.consequence).toBe("Publishes exactly the files shown for `main`, once you allow it again as your rule `Clots(project_publish_*)` asks. Nothing is merged by this.");
    await h.answer("home");
    await h.idle();
    expect(h.phase(ref)).toBe("asking");
    expect(h.github.writes()).toEqual([]);
    const ask = question(h)!;
    expect(h.view(ask.id).rows.map((r) => r.value).join(" ")).toMatch(/pull request into `main`.*octo\/widgets.*docs\/setup\.md/);
    await h.asks.answer(ask.id, { action: "allow" });
    await h.idle();
    expect(h.phase(ref)).toBe("pr_open");
    expect(h.store.openAsks("home")).toEqual([]);
    expect(h.store.pendingRows("home")).toEqual([]);
    expect(h.store.notes("home")).toEqual([]);
    expect(count(h, "commitOn")).toBe(1);
  });

  it("stays unpublished after a no or no answer, until the owner says to try again", async () => {
    const h = make({ permissions: [ASK] });
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    await h.asks.answer(question(h)!.id, { action: "block" });
    await h.idle();
    expect(h.phase(ref)).toBe("declined");
    await h.advance(HOUR);
    expect(question(h)).toBeUndefined();
    expect(h.service.feedback("home", { proposal: ref.id, message: h.owner("home", "Try publishing it again."), feedback: "retry" })).toContain("tried again");
    await h.idle();
    h.clock.now = question(h)!.deadline! + 1;
    await h.asks.sweep(false);
    await h.idle();
    expect(h.phase(ref)).toBe("expired");
    expect(question(h)).toBeUndefined();
    expect(h.github.writes()).toEqual([]);
  });

  it("takes back its question when the change is cancelled, and no yes is recorded for it", async () => {
    const h = make({ permissions: [ASK] });
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    const ask = question(h)!;
    expect(h.store.projects.cancel(ref, h.clock.now)).toBe(true);
    await h.idle();
    expect(question(h)).toBeUndefined();
    expect(await h.asks.answer(ask.id, { action: "allow" })).toMatchObject({ status: "closed" });
  });

  it("asks nothing for a batch cancelled while its question was being made ready, and keeps the others queued", async () => {
    const h = make({ permissions: [ASK] });
    const one = refIn(await h.propose("home", h.small("home")));
    const two = refIn(await h.propose("graphite", h.small("graphite", "deploy")));
    h.publisher.stop();
    await h.answer("home");
    await h.answer("graphite");
    const again = make({ store: h.store, github: h.github, clock: h.clock, permissions: [ASK] });
    const head = again.github.head.bind(again.github);
    vi.spyOn(again.github, "head").mockImplementation(async (slug, branch) => {
      const attempt = again.store.projects.get(one)!.attempt;
      if (attempt !== null && again.store.projects.get(two)!.attempt === attempt) again.store.projects.cancel(one, again.clock.now);
      return head(slug, branch);
    });
    await again.publisher.start();
    await again.idle();
    expect(again.phase(one)).toBe("cancelled");
    expect(again.store.openAsks("home")).toEqual([]);
    expect(again.store.projects.get(two)).toMatchObject({ phase: "asking" });
    expect(again.store.projects.get(two)!.attempt).not.toBeNull();
    await again.asks.answer(question(again, "graphite")!.id, { action: "allow" });
    await again.idle();
    expect(again.phase(two)).toBe("pr_open");
  });

  it("keeps a question whose cancellation was rolled back", async () => {
    const h = make({ permissions: [ASK] });
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    expect(() =>
      h.store.inTransaction(() => {
        h.store.projects.cancel(ref, h.clock.now);
        throw new Error("a later write failed");
      }),
    ).toThrow("a later write failed");
    await h.idle();
    expect(question(h)).toBeDefined();
  });

  it("does not use a yes for anything but what it was given for", async () => {
    const h = make({ permissions: [ASK] });
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    const old = question(h)!;
    h.github.push("main", { "src/index.ts": "export const b = 1;\n" });
    await h.asks.answer(old.id, { action: "allow" });
    await h.idle();
    expect(h.github.writes()).toEqual([]);
    expect(h.phase(ref)).toBe("asking");
    expect(question(h)!.id).not.toBe(old.id);
  });

  it("lets a deny win over a yes given before, and covers deletions and both ends of a move", { timeout: 20_000 }, async () => {
    const h = make({ permissions: [ASK] });
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    h.state.permissions = [ASK, { rule: "Edit(//workspace/repo/docs/**)", action: "deny" }];
    await h.asks.answer(question(h)!.id, { action: "allow" });
    await h.idle();
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "blocked", reason: "denied" });
    expect(h.github.writes()).toEqual([]);

    const moved = make({ permissions: [{ rule: "Delete(/workspace/repo/docs/**)", action: "deny" }] });
    const intent = { kind: "document" as const, edits: [{ op: "move" as const, path: "docs/setup.md", to: "docs/start.md", revision: moved.inspect("home", "docs/setup.md") }, moved.replace("home", "CLAUDE.md", "docs/setup.md", "docs/start.md")] };
    const second = await moved.approve("home", intent);
    await moved.idle();
    expect(moved.store.projects.get(second)).toMatchObject({ phase: "blocked", reason: "denied" });
    for (const rule of ["Bash(git push*)", "Bash(gh pr create*)", "Clots(project_publish_pull_request)", "Write"]) {
      const one = make({ permissions: [{ rule, action: "deny" }] });
      const held = await one.approve("home", one.small("home"));
      await one.idle();
      expect(one.store.projects.get(held), rule).toMatchObject({ phase: "blocked", reason: "denied" });
      expect(one.github.writes()).toEqual([]);
    }
  });

  it("reads rules written from the project's folder as a session there does", async () => {
    for (const [rule, action] of [["Read(docs/setup.md)", "deny"], ["Read(docs/setup.md)", "ask"], ["Bash(cat /workspace/repo/docs/setup.md)", "deny"], ["Bash(cat docs/setup.md)", "deny"], ["Read(workspace/repo/docs/setup.md)", "deny"]]) {
      const h = make({ permissions: [{ rule: rule!, action: action! }] });
      const said = await h.propose("home", h.small("home"));
      expect("refused" in said ? said.refused : "").toContain("permission rules");
      expect("ref" in (await h.propose("home", h.small("home", "deploy")))).toBe(true);
    }
  });

  it("holds a direct commit to the setting, the protection and the account as they are when it is sent", async () => {
    const cases: ((h: H) => void)[] = [(h) => void (h.state.policies = []), (h) => void (h.github.directState = { state: "blocked", why: "" }), (h) => void (h.github.facts.actor = { id: "8", login: "someone" })];
    for (const change of cases) {
      const h = make({ policies: [POLICY] });
      // The last look at the branch before the commit: everything was checked, and then it changes.
      const head = h.github.head.bind(h.github);
      let looks = 0;
      h.github.head = async (slug, branch) => {
        const at = await head(slug, branch);
        const frozen = h.store.projects.attempts("101", "main").some((a) => a.phase === "commit");
        if (frozen && (looks += 1) === 1) change(h);
        return at;
      };
      await h.approve("home", h.small("home"));
      await h.idle();
      expect(looks).toBeGreaterThan(0);
      expect(h.github.writes().some((w) => w.startsWith("commitOn main"))).toBe(false);
    }
  });

  it("asks for a rule that was added after everything was checked, before the commit and before the pull request", async () => {
    for (const phase of ["commit", "pull"]) {
      const h = make();
      const head = h.github.head.bind(h.github);
      h.github.head = async (slug, branch) => {
        const at = await head(slug, branch);
        if (h.store.projects.attempts("101", "main").some((a) => a.phase === phase)) h.state.permissions = [ASK];
        return at;
      };
      const ref = await h.approve("home", h.small("home"));
      await h.idle();
      expect(count(h, "openPull"), phase).toBe(0);
      expect(count(h, "commitOn"), phase).toBe(phase === "commit" ? 0 : 1);
      if (phase === "commit") {
        expect(h.phase(ref)).toBe("asking");
        await h.asks.answer(question(h)!.id, { action: "allow" });
        await h.idle();
        expect(h.phase(ref)).toBe("pr_open");
      } else expect(h.store.projects.get(ref)).toMatchObject({ phase: "blocked", reason: "permission" });
    }
  });

  it("stops for a secret, a hidden file, another repository or another account, and does not hold others up", async () => {
    const cases: [string, (h: H) => void][] = [
      ["secret", (h) => void h.state.secrets.push("pnpm install` twice")],
      ["unreadable", (h) => void (h.state.permissions = [{ rule: "Read(//workspace/repo/docs/setup.md)", action: "deny" }])],
      ["detached", (h) => void h.state.repos.set("home", "octo/other")],
    ];
    for (const [reason, change] of cases) {
      const h = make();
      h.github.open({ branch: "feature" });
      const bad = await h.approve("home", h.small("home"));
      const good = await h.approve("graphite", h.small("graphite", "deploy"));
      await h.idle();
      change(h);
      h.github.close(1);
      await h.idle();
      expect(h.store.projects.get(bad), reason).toMatchObject({ phase: "blocked", reason });
      expect(h.phase(good), reason).toBe("pr_open");
      expect(h.github.writes().join(" ")).not.toContain("setup.md");
      if (reason === "secret") expect(h.notes().join(" ")).not.toContain("twice");
    }
    const h = make();
    h.github.open({ branch: "feature" });
    const ref = await h.approve("home", h.small("home"));
    await h.idle();
    h.github.facts.actor = { id: "8", login: "someone" };
    h.github.close(1);
    await h.idle();
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "blocked", reason: "account" });
  });
});

describe("a database from a backup", () => {
  const ASK = { rule: "Clots(project_publish_*)", action: "ask" };
  const question = (h: H, clot = "home") => h.store.openAsks(clot).find((a) => a.kind === "publication");

  it("sends nothing while GitHub cannot say what went out before it", async () => {
    const h = make();
    h.github.fail("commitOn", "before");
    const ref = await h.approve("home", h.small("home"));
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    h.publisher.stop();
    expect(h.store.projects.attempt(h.store.projects.get(ref)!.attempt!)!.phase).toBe("commit");
    h.store.setState("project:restored", "1");
    const { ProjectStore } = await import("../src/improvements/project/store.js");
    new ProjectStore((h.store as unknown as { db: never }).db, h.store);
    const before = count(h, "commitOn");
    const again = make({ store: h.store, github: h.github, clock: h.clock });
    // The look back fails; everything after it would answer.
    for (let i = 0; i < 30; i += 1) again.github.fail("pullsOf");
    await again.publisher.start();
    await again.idle();
    expect(count(again, "commitOn")).toBe(before);
    expect(again.store.projects.get(ref)).toMatchObject({ phase: "blocked", reason: "restored" });
  });

  it("opens no pull request on a yes from before it, and does where no rule asks", async () => {
    for (const asks of [true, false]) {
      const h = make({ permissions: asks ? [ASK] : [] });
      h.github.fail("openPull", "before");
      const ref = await h.approve("home", h.small("home"));
      // One look only without a rule: another would open the pull request this is about.
      if (asks) await h.publisher.settled("101", "main");
      if (asks) await h.asks.answer(question(h)!.id, { action: "allow" });
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
      h.publisher.stop();
      const attempt = () => h.store.projects.attempt(h.store.projects.get(ref)!.attempt!)!;
      expect(attempt().phase).toBe("pull");
      expect(attempt().allowed.length > 0).toBe(asks);
      expect(h.github.pulls).toHaveLength(0);
      h.store.setState("project:restored", "1");
      const { ProjectStore } = await import("../src/improvements/project/store.js");
      new ProjectStore((h.store as unknown as { db: never }).db, h.store);
      const again = make({ store: h.store, github: h.github, clock: h.clock, permissions: asks ? [ASK] : [] });
      await again.publisher.start();
      await again.idle();
      expect(count(again, "commitOn")).toBe(1);
      expect(h.github.pulls).toHaveLength(asks ? 0 : 1);
      expect(again.store.projects.get(ref)).toMatchObject(asks ? { phase: "blocked", reason: "permission" } : { phase: "pr_open" });
    }
  });

  it("sends nothing it finds queued, takes up what went out, and shows the rest again", async () => {
    const h = make();
    h.github.open({ branch: "feature" });
    const queued = await h.approve("home", h.small("home"));
    await h.idle();
    h.publisher.stop();
    h.store.setState("project:restored", "1");
    const { ProjectStore } = await import("../src/improvements/project/store.js");
    new ProjectStore((h.store as unknown as { db: never }).db, h.store);
    h.github.close(1);
    const again = make({ store: h.store, github: h.github, clock: h.clock });
    await again.publisher.start();
    await again.idle();
    expect(again.github.writes()).toEqual([]);
    expect(again.store.projects.get(queued)).toMatchObject({ phase: "review" });
    expect(again.store.improvements.latest(queued.id)).toMatchObject({ revision: 2, decision: "pending" });
  });
});
