import fs from "node:fs";
import { statusOf } from "../src/improvements/project/status.js";
import type { Publication } from "../src/improvements/project/store.js";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { check } from "../src/config-edit.js";
import { policyProblem } from "../src/improvements/project/routes.js";
import { UNSENT } from "../src/improvements/project/types.js";
import { Store } from "../src/store.js";
import { GUIDANCE, projectHarness, refIn, refusal, worker } from "./helpers/project.js";

const POLICY = { repositoryId: "101", target: "main", paths: ["docs", "CLAUDE.md"], maxFiles: 2, maxChangedBytes: 2000 };

describe("a project decision", () => {
  it("shows the route, both cases and the exact files, and offers only Deny and this project", async () => {
    const h = projectHarness();
    await h.propose("home", h.small("home"));
    const view = h.view(h.cards("home")[0]!.id).proposal!;
    expect(view.recommended).toBe("project");
    expect(view.choices.map((c) => [c.scope, c.label])).toEqual([["project", "Apply to this project"]]);
    expect(view.project).toMatchObject({ repository: "octo/widgets", target: "main", gates: [], labels: [] });
    expect(view.project!.files).toEqual([{ op: "edit", path: "docs/setup.md", beforeMode: "100644", afterMode: "100644", before: GUIDANCE["docs/setup.md"], after: "# Setup\n\nRun `pnpm install` twice.\n" }]);
    expect(view.project!.conditions.join(" ")).toMatch(/no other work is open: a separate housekeeping pull request.*at most 12 hours/s);
    expect(JSON.stringify(view.project)).not.toContain("corrected");
    expect(h.github.writes()).toEqual([]);
  });

  it("offers a direct commit only on the owner's own setting, an open branch and a small enough change", async () => {
    const offer = async (o: Parameters<typeof projectHarness>[0], set?: (h: ReturnType<typeof projectHarness>) => void) => {
      const h = projectHarness(o);
      set?.(h);
      const made = refIn(await h.propose("home", h.small("home")));
      return h.store.improvements.get(made)!.project!.offer;
    };
    expect(await offer({ policies: [POLICY] })).toMatchObject({ primary: "direct", allowed: ["direct", "housekeeping"] });
    expect((await offer({})).allowed).toEqual(["housekeeping"]);
    expect((await offer({ policies: [{ ...POLICY, target: "next" }] })).allowed).toEqual(["housekeeping"]);
    expect((await offer({ policies: [{ ...POLICY, maxChangedBytes: 10 }] })).allowed).toEqual(["housekeeping"]);
    expect((await offer({ policies: [{ ...POLICY, paths: ["doc"] }] })).allowed).toEqual(["housekeeping"]);
    for (const state of ["blocked", "unknown"] as const) expect((await offer({ policies: [POLICY] }, (h) => void (h.github.directState = { state, why: "" }))).allowed).toEqual(["housekeeping"]);
    expect(policyProblem(undefined, [])).toBeDefined();
  });

  it("calls other work busy, and work it could not read unknown, never clear", async () => {
    const busy = async (set: (h: ReturnType<typeof projectHarness>) => void) => {
      const h = projectHarness();
      set(h);
      return h.store.improvements.get(refIn(await h.propose("home", h.small("home"))))!.project!.offer.busy;
    };
    expect(await busy(() => undefined)).toEqual({ state: "clear", what: [] });
    expect(await busy((h) => void h.github.open({ branch: "feature" }))).toEqual({ state: "busy", what: ["pull request #1"] });
    expect(await busy((h) => worker(h.store, "graphite", "w1", { status: "queued" }))).toEqual({ state: "busy", what: ["the worker “Worker w1”"] });
    expect(await busy((h) => worker(h.store, "graphite", "w1", { status: "idle" }))).toEqual({ state: "clear", what: [] });
    expect(await busy((h) => h.github.fail("openPulls"))).toEqual({ state: "unknown", what: [] });
  });

  it("names all the other work on the card, and past ten says how much more there is", async () => {
    for (const open of [6, 10, 11, 13]) {
      const h = projectHarness();
      for (let i = 0; i < open; i += 1) h.github.open({ branch: `feature-${i}` });
      const { offer } = h.store.improvements.get(refIn(await h.propose("home", h.small("home"))))!.project!;
      const said = offer.busy.what;
      expect(said).toHaveLength(Math.min(open, 11));
      const words = `${said.slice(0, -1).join(", ")} and ${said.at(-1)}`;
      expect(offer.timing).toContain(`Waits for ${words}, at most`);
      expect(offer.conditions.join()).toContain(`(now: ${words})`);
      expect(new Set([...words.matchAll(/#(\d+)/g)].map((m) => m[1])).size).toBe(Math.min(open, 10));
      if (open > 10) expect(said.at(-1)).toBe(`${open - 10} more`);
    }
  });

  it("never words an undo as the change itself, whatever became of it", () => {
    const at = { slug: "octo/widgets", target: "main" };
    for (const phase of ["queued", "claimed", "deferred", "asking", "declined", "expired", "blocked", "committed", "pr_open", "merged", "available", "closed", "cancelled", "review"] as const) {
      for (const [pull, owned, reason] of [[7, true, null], [null, false, null], [7, true, "unknown"], [7, true, "undone"]] as const) {
        for (const inPull of [true, false]) {
          const p = { id: 2, revision: 1, phase, reason, pull, owned, dueAt: 0, branch: "clots/housekeeping-1" } as unknown as Publication;
          const said = statusOf(p, at, { depth: 1, inPull, undone: false });
          expect(said.text, phase).toMatch(/undo|gone from/i);
          expect(said.label, phase).toMatch(/^(Und|Gone|Taken back)/);
          expect(said.text, phase).not.toMatch(/holds it now|holds this/);
        }
      }
    }
  });

  it("queues a yes once in one commit, and the card says approved and not published", async () => {
    const h = projectHarness();
    const ref = refIn(await h.propose("home", h.small("home")));
    const [first, second] = await Promise.all([h.answer("home"), h.answer("home")]);
    expect([first.status, second.status].sort()).toEqual(["answered", "busy"]);
    expect(h.store.improvements.get(ref)).toMatchObject({ decision: "approved", effect: "applying", chosen: "project" });
    expect(h.store.projects.open()).toHaveLength(1);
    expect(h.store.projects.get(ref)).toMatchObject({ phase: "queued", lane: "batch", clot: "home" });
    expect(h.wakes).toEqual(["101:main"]);
    expect(h.store.conversation.askOutcome(1)?.outcome).toBe("Approved “Say how it is done” for octo/widgets, and queued it.");
    expect(h.store.improvements.pending("home").at(-1)?.text).toContain("Nothing is published yet");
    expect(h.github.writes()).toEqual([]);
    expect(h.store.improvements.pending("graphite")).toEqual([]);
  });

  it("only repairs the card when it stops between the yes and closing it, and never publishes in the start-up of a Clot", async () => {
    const h = projectHarness();
    const ref = refIn(await h.propose("home", h.small("home")));
    const card = h.cards("home")[0]!;
    h.store.moveAsk(card.id, "open", "busy");
    await h.service.approveProject(ref, h.clock.now);
    await h.service.reconcile("home");
    await h.service.resume();
    await h.asks.sweep(true);
    expect(h.cards("home")).toEqual([]);
    expect(h.store.conversation.askOutcome(card.id)).toMatchObject({ result: "approved" });
    expect(h.store.projects.open()).toHaveLength(1);
    expect(h.store.improvements.get(ref)!.effect).toBe("applying");
  });

  it("refuses a forged scope both ways, and an answer to an older card", async () => {
    const h = projectHarness();
    const ref = refIn(await h.propose("home", h.small("home")));
    const card = h.cards("home")[0]!;
    for (const scope of ["all", "clot"] as const) expect((await h.asks.answer(card.id, { action: "apply", scope, revision: 1 })).status).toBe("invalid");
    const memory = await h.service.submit("home", { topic: "tabs", action: "save", title: "Tabs", text: "Use tabs.", reason: "r", evidence: [h.owner("home", "Use tabs.")], evidenceSummary: "e", recommend: "all", whyScope: "w" });
    expect((await h.asks.answer(h.cards("home").at(-1)!.id, { action: "apply", scope: "project", revision: 1 })).status).toBe("invalid");
    expect("ref" in memory).toBe(true);
    await h.propose("home", h.small("home", "setup", "Run it."), {}, { id: ref.id });
    expect((await h.asks.answer(card.id, { action: "apply", scope: "project", revision: 1 })).status).not.toBe("answered");
    expect(h.store.improvements.latest(ref.id)).toMatchObject({ revision: 2, decision: "pending" });
    expect(h.store.projects.open()).toEqual([]);
  });

  it("puts the same change to the user once, whichever Clot asks, and says nothing of the other's evidence", async () => {
    const h = projectHarness();
    const [a, b] = await Promise.all([h.propose("home", h.small("home")), h.propose("graphite", h.small("graphite"))]);
    expect([refusal(a), refusal(b)].filter((r) => r !== "")).toEqual(["Not proposed: another Clot has the same change with the user, or on its way."]);
    expect(h.cards()).toHaveLength(1);
    expect(h.service.history("graphite")).not.toContain("Write that down (1)");
  });

  it("keeps a no and a stop for the project whichever Clot asks, and lifts a stop only on the owner's word", async () => {
    const h = projectHarness();
    const old = h.owner("graphite", "An older remark.");
    const ref = refIn(await h.propose("home", h.small("home")));
    await h.answer("home", false);
    expect(refusal(await h.propose("graphite", h.small("graphite", "setup", "Run it."), { evidence: [old] }))).toContain("turned this down for the project");
    expect(refusal(await h.propose("graphite", h.small("graphite", "deploy")))).toBe("");
    expect(h.service.feedback("home", { proposal: ref.id, message: h.owner("home", "Stop suggesting that."), feedback: "stop" })).toContain("no Clot suggests");
    expect(refusal(await h.propose("graphite", h.small("graphite", "setup", "Something else.")))).toContain("no more suggestions");
    expect(h.service.feedback("home", { proposal: ref.id, message: h.owner("home", "Write that down (1)."), feedback: "resume" })).toContain("said again");
    expect(h.service.feedback("home", { proposal: ref.id, message: h.owner("home", "You may suggest changes there again."), feedback: "resume" })).toContain("may be suggested again");
    expect(refusal(await h.propose("graphite", h.small("graphite", "setup", "Something else.")))).toBe("");
  });

  it("asks again when the policy or the audience it was offered under changes", async () => {
    const h = projectHarness({ policies: [POLICY] });
    const ref = refIn(await h.propose("home", h.small("home")));
    await h.service.refreshProjects();
    expect(h.store.improvements.latest(ref.id)!.revision).toBe(1);
    h.state.policies = [];
    await h.service.refreshProjects();
    expect(h.store.improvements.latest(ref.id)).toMatchObject({ revision: 2, decision: "pending" });
    expect(h.store.improvements.latest(ref.id)!.project!.offer.allowed).toEqual(["housekeeping"]);
    expect(h.cards("home")).toHaveLength(1);
    // GitHub not answering takes no card away.
    h.github.fail("repo");
    await h.service.refreshProjects();
    expect(h.cards("home")).toHaveLength(1);
  });

  it("drops the label only on the owner's word for it, and puts it back on their correction", async () => {
    const h = projectHarness();
    const intent = () => ({ kind: "document" as const, edits: [h.replace("home", "docs/setup.md", "Run `pnpm install`.", "Clots run `pnpm install`.")] });
    const ref = refIn(await h.propose("home", intent()));
    const text = () => h.store.improvements.latest(ref.id)!.project!.patch.files[0]!.after!;
    expect(text()).toContain("**For Clots:** Clots run");
    expect(h.service.feedback("home", { proposal: ref.id, message: h.owner("home", "Looks good."), feedback: "everyone_uses_clots" })).toContain("Not recorded");
    h.service.feedback("home", { proposal: ref.id, message: h.owner("home", "Everyone on this project uses Clots."), feedback: "everyone_uses_clots" });
    await h.service.refreshProjects();
    expect(text()).not.toContain("For Clots");
    h.service.feedback("home", { proposal: ref.id, message: h.owner("home", "Not all of them do, actually."), feedback: "not_everyone_uses_clots" });
    await h.service.refreshProjects();
    expect(text()).toContain("For Clots");
    expect(h.store.projects.repo("101")!.reviewWhy).toContain("not every contributor");
  });

  it("joins a pull request only of the Clot's own current work, on a card that says why", async () => {
    const h = projectHarness();
    const pull = h.github.open({ branch: "clot/w1" });
    const intent = () => ({ ...h.small("home"), related: { number: pull.number, reason: "It documents the flag this adds." } });
    expect(refusal(await h.propose("home", intent()))).toContain("not one of your current workers'");
    worker(h.store, "graphite", "w1", { pr: pull.number, status: "idle" });
    expect(refusal(await h.propose("home", intent()))).toContain("not one of your current workers'");
    worker(h.store, "home", "w2", { pr: pull.number, status: "idle", branch: "clot/w1" });
    const ref = refIn(await h.propose("home", intent()));
    const { project } = h.view(h.cards("home")[0]!.id).proposal!;
    expect(project).toMatchObject({ pull: { number: 1, reason: "It documents the flag this adds.", url: "https://github.com/octo/widgets/pull/1" } });
    await h.answer("home");
    expect(h.store.projects.get(ref)!.lane).toBe("pr:1");
  });

  it("binds to the attached repository, and to nothing a model or a redirect names", async () => {
    const h = projectHarness();
    h.state.repos.set("home", null);
    expect(refusal(await h.propose("home", h.small("home")))).toContain("attached to no repository");
    h.state.repos.set("home", "octo/old-name");
    expect(refusal(await h.propose("home", h.small("home")))).toContain("another name now");
    h.state.repos.set("home", "octo/widgets");
    h.github.facts.canPush = false;
    expect(refusal(await h.propose("home", h.small("home")))).toContain("cannot push");
    h.github.facts.canPush = true;
    h.github.facts.archived = true;
    expect(refusal(await h.propose("home", h.small("home")))).toContain("archived");
  });

  it("holds to the limits every proposal has", async () => {
    const h = projectHarness();
    const next = (i: number) => ({ kind: "map" as const, edits: [{ op: "write" as const, path: `a${i}/CLAUDE.md`, text: `# A${i}\n` }] });
    for (let i = 0; i < 5; i += 1) expect(refusal(await h.propose("home", next(i)))).toBe("");
    expect(refusal(await h.propose("home", next(6)))).toContain("5 proposals already wait");
  });

  it("opens a database of the stage before and keeps what it holds", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clots-project-")), "clots.db");
    const old = new Store(file);
    old.upsertClot("home");
    old.createSession({ id: "s", clot: "home", seed: null });
    const ref = old.improvements.create({ clot: "home", sessionId: "s", topic: "t", action: "save" }, { text: { title: "T", reason: "r", evidence: "e", recommendedWhy: "w" }, recommended: "all", sources: [], variants: [], createdAt: 1 });
    old.close();
    const db = new Database(file);
    db.exec("ALTER TABLE improvement_revisions DROP COLUMN project");
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'project_%'").all() as { name: string }[]) db.exec(`DROP TABLE ${name}`);
    db.close();
    const store = new Store(file);
    expect(store.improvements.get(ref)).toMatchObject({ recommended: "all", project: null, decision: "pending" });
    expect(store.projects.open()).toEqual([]);
    store.close();
  });

  it("holds everything unfinished back in a database restored from a backup", async () => {
    const h = projectHarness();
    const ref = await h.approve("home", h.small("home"));
    h.store.projects.asked("k", ref, "a", 1);
    h.store.projects.answer("k", "granted", 2);
    h.store.setState("project:restored", "1");
    const { ProjectStore } = await import("../src/improvements/project/store.js");
    const again = new ProjectStore((h.store as unknown as { db: Database.Database }).db, h.store);
    expect(again.get(ref)).toMatchObject({ phase: "blocked", reason: "restored" });
    expect(again.grant("k")).toBeUndefined();
    // Not the owner's words either let it go on before it was looked at.
    expect(h.service.feedback("home", { proposal: ref.id, message: h.owner("home", "Try publishing it again."), feedback: "retry" })).toContain("still being checked");
    expect(again.get(ref)).toMatchObject({ phase: "blocked", reason: "restored" });
    expect(h.store.getState("project:restored")).toBeUndefined();
    expect(UNSENT).toContain("blocked");
  });
});

describe("the setting for direct changes", () => {
  const base = { timeZone: "UTC", image: "i", clots: [{ name: "home" }] };
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "c", CLOT_GITHUB_TOKEN: "g", GITHUB_WEBHOOK_SECRET: "w" };
  const load = (projectPublication: unknown) => () => loadConfig({ ...base, ...(projectPublication === undefined ? {} : { projectPublication }) }, env).projectPublication;

  it("is empty unless written, and refused when it is unclear", () => {
    expect(load(undefined)()).toEqual([]);
    expect(load([POLICY])()).toEqual([POLICY]);
    expect(load([POLICY, { ...POLICY, maxFiles: 1 }])).toThrow(/two entries/);
    for (const wrong of [{ repositoryId: "octo/widgets" }, { paths: [] }, { paths: ["../x"] }, { paths: ["/docs"] }, { paths: ["docs/*"] }, { maxFiles: 0 }, { maxChangedBytes: 1e9 }, { target: "a b" }, { target: "" }, { extra: true }]) expect(load([{ ...POLICY, ...wrong }]), JSON.stringify(wrong)).toThrow();
  });

  it("is not a session's to change", () => {
    expect(check(base, "projectPublication", [POLICY])).toContain("cannot be changed by a Clot");
  });
});
