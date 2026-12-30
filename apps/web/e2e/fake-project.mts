/**
 * Project changes for the fake daemon: the real proposals, cards, queue, coordinator and receipts over a GitHub held in
 * memory, on the clock of the closing sessions. Each checklist state is set up by one control and stays until the next, so
 * that it can be looked at in any browser.
 *
 * Controls (POST, JSON, on the fake daemon's control port):
 *   /project/scenario {"name":"MV-01"}   empties everything and sets one case up: MV-01 to MV-05, MV-14, MV-14-closed, MV-16,
 *                                        MV-17, MV-18
 *   /project/replay {}                   gives the first card's yes again, as a stale click would
 *   /project/repeat {}                   proposes the last change again from the same words
 *   /project/fresh {"text":"..."}        types something new in the chat, then proposes the change again because of it
 *   /project/clear {}                    the unrelated pull request closes, and the queue is looked at
 *   /project/checks {"state":"failed"}   what the checks of every commit say from now on: passed, failed, pending or unknown
 *   /project/merge {}                    squash-merges the pull request the change is in
 *   /project/close {}                    closes it without merging
 *   /project/advance {"ms":43200000}     moves the clock, for the twelve hours a change waits at most
 *   /project/expire {}                   the open permission card runs out
 *   /project/restart {}                  the coordinator starts again over the same records
 *   /project/state {}                    the clock, the queue, what GitHub was asked, and the files on main
 */
import type { Asks } from "@clots/daemon/asks.js";
import { askPublication, publicationKind } from "@clots/daemon/asks/publication.js";
import type { ConfinedTools } from "@clots/daemon/audit/tools.js";
import type { Clot } from "@clots/daemon/clot.js";
import type { PublicationPolicy } from "@clots/daemon/config.js";
import type { ConversationService } from "@clots/daemon/conversation/conversation.js";
import { ProjectInspector } from "@clots/daemon/improvements/project/inspector.js";
import { Projects } from "@clots/daemon/improvements/project/proposals.js";
import { Publisher, type PublicationAsk } from "@clots/daemon/improvements/project/publisher.js";
import { Receipts } from "@clots/daemon/improvements/project/receipts.js";
import { blobOid } from "@clots/daemon/improvements/project/resources.js";
import type { EditRequest, ProjectIntent } from "@clots/daemon/improvements/project/types.js";
import type { ImprovementsDeps, ProjectSubmission } from "@clots/daemon/improvements/service.js";
import type { SetupArgs } from "@clots/daemon/improvements/setup-tools.js";
import { PermissionRules } from "@clots/daemon/permissions/rules.js";
import type { Store } from "@clots/daemon/store.js";
import { FakeGithub } from "../../daemon/tests/helpers/fake-github.js";
import type { createFakeAudit } from "./fake-audit.mts";
import type { createFakeMemory } from "./fake-memory.mts";

const SLUG = "octo/widgets";
const NAMES = ["MV-01", "MV-02", "MV-03", "MV-04", "MV-05", "MV-14", "MV-14-closed", "MV-16", "MV-17", "MV-18"];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Long enough to have to wrap on a phone. */
export const LONG = "docs/how-releases-are-prepared/checklist-for-a-release-with-a-database-migration-and-two-regions.md";
const FILES: Record<string, string> = {
  "CLAUDE.md": "# Widgets\n\nTests are in `tests/`.\n\n## Docs\n\n- [Setup](docs/setup.md)\n- [Release checklist](docs/release.md)\n",
  "docs/setup.md": "# Setup\n\nRun `pnpm install`.\n",
  "docs/release.md": `# Release checklist\n\n${Array.from({ length: 40 }, (_, i) => `${i + 1}. Step ${i + 1} of the release, with enough words to wrap on a narrow screen.`).join("\n")}\n`,
  "docs/empty.md": "",
  "docs/newline.md": "The last line ends here.\n",
  "docs/spaces.md": "Keep this line.\nThis line ends with spaces.  \n",
  "docs/endings.md": "One\r\nTwo\nThree\r\n",
  "docs/old-name.md": "The same words.\n",
  "src/index.ts": "export {};\n",
};

export function createFakeProject(d: { store: Store; conv: ConversationService; names: string[]; memory: ReturnType<typeof createFakeMemory>; audit: () => ReturnType<typeof createFakeAudit>; asks: () => Asks; clots: () => Map<string, Clot> }) {
  let active = false;
  let github = new FakeGithub(FILES);
  let permissions: { rule: string; action: string }[] = [];
  let policies: PublicationPolicy[] = [];
  let last: ProjectSubmission | undefined;
  const now = () => d.audit().now();
  const rules = new PermissionRules(() => permissions);
  // The scripted GitHub of the case at hand: another one takes its place with the next.
  const remote = new Proxy({} as FakeGithub, { get: (_t, key) => { const value = github[key as keyof FakeGithub]; return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(github) : value; } });
  const policy = (repoId: string, target: string) => policies.find((p) => p.repositoryId === repoId && p.target === target);
  const projects = new Projects({ store: d.store, remote, now, repoOf: (clot) => (active && d.names.includes(clot) ? SLUG : null), workers: () => (active ? d.names.flatMap((clot) => d.store.listedWorkers(clot)) : []), policy, rules: (clot) => rules.forClot(clot), secrets: () => [] });
  const inspector = new ProjectInspector(projects);
  const receipts = new Receipts({ store: d.store, projects, conv: d.conv });
  let publisher: Publisher;
  const kind = publicationKind({ projects: () => d.store.projects, now, answered: () => void publisher.wakeAll() });
  const make = () =>
    new Publisher({
      projects,
      policy,
      clots: () => d.names,
      service: { get: (ref) => d.memory.service().get(ref), replaceProject: (ref, why) => d.memory.service().replaceProject(ref, why) },
      ask: (clot, ask) => askPublication(d.asks(), kind, clot, ask),
      withdrawAsks: (attempt, reason) => d.asks().withdrawWhere<PublicationAsk>("publication", (p) => p.attempt === attempt, reason),
      post: (clot, id, text, ref) => receipts.post(clot, id, text, ref),
      holdBranch: () => () => undefined,
      merging: async () => false,
      after: (ms, fn) => d.audit().after(ms, fn),
      newId: () => `e2e${d.store.nextCounter("e2e-attempt")}`,
      log: (text) => console.error(text),
    });
  publisher = make();

  /** What the proposals' service takes of this. */
  const deps: Partial<ImprovementsDeps> = {
    projects,
    wake: (repoId, target) => void publisher.wake(repoId, target),
    settled: (repoId, target) => publisher.settled(repoId, target),
    receipt: (ref, askId) => receipts.follow(ref, askId),
  };

  const read = (path: string): string => {
    const text = github.text("main", path)!;
    const revision = blobOid(text);
    d.store.projects.inspected("home", github.facts.id, path, revision, text.length);
    d.store.setup.acknowledge("home", `project:${github.facts.id}:${path}`, revision, 0, text.length);
    return revision;
  };
  const replace = (path: string, old: string, next: string): EditRequest => ({ op: "replace", path, revision: read(path), replace: [{ old, new: next }] });
  const setup = (next = "Run `pnpm install` twice."): ProjectIntent => ({ kind: "document", edits: [replace("docs/setup.md", "Run `pnpm install`.", next)] });

  const type = async (text: string): Promise<string> => {
    await d.memory.control("/improve/type", { clot: "home", text }, d.clots());
    for (let i = 0; i < 100 && (d.clots().get("home")!.isBusy() || d.store.pendingRows("home").length > 0); i += 1) await wait(50);
    await wait(100);
    return d.store.conversation.fromSeq("home", 0).filter((m) => m.kind === "user" && m.text === text).at(-1)!.id;
  };
  const submission = (title: string, evidence: string[], project: ProjectIntent, over: Partial<ProjectSubmission> = {}): ProjectSubmission => ({ topic: "project-docs", title, reason: "You corrected this twice.", evidence, evidenceSummary: "Two corrections.", why: "Everyone who works on the project needs it.", project, ...over });
  const propose = async (s: ProjectSubmission) => {
    last = s;
    const result = await d.memory.service().submitProject("home", s);
    if ("refused" in result) await d.conv.post("home", result.refused.replace(/^Not proposed: /, "I didn't suggest it again: "), { kind: "clot" });
    return result;
  };
  const args = (s: ProjectSubmission): SetupArgs => ({ topic: s.topic, title: s.title, reason: s.reason, evidence: s.evidence, evidence_summary: s.evidenceSummary, recommend: "this_project", why_scope: s.why, project: s.project });

  /** A closing session whose review proposes the change, held in its decision window. */
  async function closing(title: string, intent: () => ProjectIntent, revise?: () => ProjectIntent): Promise<void> {
    await type("The setup steps are wrong for new people.");
    await d.audit().script({
      audit: async (tools: ConfinedTools) => {
        const evidence = d.store.conversation.fromSeq("home", 0).filter((m) => m.kind === "user" && m.text !== "/close").map((m) => m.id);
        last = submission(title, evidence.slice(-2), intent());
        await tools.setupPropose!(args(last));
      },
      ...(revise
        ? {
            discuss: async (tools: ConfinedTools, id: number) => {
              await tools.setupRevise!({ ...args({ ...last!, project: revise() }), reason: "You asked for a warning before the steps.", evidence: [], proposal: id });
              return "I added the warning, on a new card.";
            },
          }
        : {}),
    });
    await type("Please write the setup steps down properly.");
    await d.memory.control("/improve/type", { clot: "home", text: "/close" }, d.clots());
    for (let i = 0; i < 100 && d.store.openAsks("home").length === 0; i += 1) await wait(50);
  }

  async function reset(): Promise<void> {
    publisher.stop();
    active = false;
    const db = (d.store as unknown as { db: { exec(sql: string): void } }).db;
    db.exec(
      "DELETE FROM project_revisions; DELETE FROM project_publications; DELETE FROM project_groups; DELETE FROM project_attempts; DELETE FROM project_grants; DELETE FROM project_suppressions; DELETE FROM project_inspections; DELETE FROM project_repos; DELETE FROM project_messages; DELETE FROM project_advances; DELETE FROM state WHERE key LIKE 'project%'; DELETE FROM workers WHERE id LIKE 'project-%'",
    );
    permissions = [];
    policies = [];
    last = undefined;
    publisher = make();
  }

  const settled = async () => {
    for (let i = 0; i < 4; i += 1) {
      await publisher.wakeAll();
      await wait(20);
    }
  };

  async function scenario(name: string, empty: () => Promise<unknown>): Promise<boolean> {
    if (!NAMES.includes(name)) return false;
    await d.audit().fresh(async () => {
      await empty();
      await reset();
    });
    github = new FakeGithub(FILES);
    active = true;
    const twice = async () => [await type("That is not how setup works here."), await type("Again, you have to install twice.")];
    if (name === "MV-01") {
      github.open({ branch: "feature", title: "Unrelated work" });
      await propose(submission("Say how tests and Clots work here", await twice(), { kind: "map", edits: [replace("CLAUDE.md", "Tests are in `tests/`.", "Tests are in `tests/`, run with `pnpm test`.\n\n- Clots hand a long test run to a worker.")] }));
    } else if (name === "MV-02") {
      const moved = (words: string): ProjectIntent => ({ kind: "document", edits: [{ op: "move", path: "docs/release.md", to: LONG, revision: read("docs/release.md"), replace: [{ old: "# Release checklist\n", new: `# Release checklist\n${words}` }] }, replace("CLAUDE.md", "docs/release.md", LONG)] });
      await closing("Move the release checklist", () => moved(""), () => moved("\nStop when a migration fails.\n"));
    } else if (name === "MV-03") {
      const skill = "---\nname: triage\ndescription: how a new issue is triaged\n---\n\n# Triage\n\nLabel it first. See [the labels](references/labels.md).\n";
      await propose(submission("How issues are triaged", await twice(), { kind: "skill", edits: [{ op: "write", path: ".claude/skills/triage/SKILL.md", text: skill }, { op: "write", path: ".claude/skills/triage/references/labels.md", text: "- bug\n- question\n" }] }));
    } else if (name === "MV-04") {
      github.push("clot/install-flag", { "src/flag.ts": "export const flag = true;\n" });
      const pull = github.open({ branch: "clot/install-flag", title: "Add the install flag" });
      d.store.createWorker({ id: "project-worker", clot: "home", title: "Add the install flag", brief: "b", model: "sonnet", effort: "low", branch: pull.branch, base: "main", worktree: "/workspace/worktrees/project-worker", urgent: false });
      d.store.setWorker("project-worker", { status: "idle", prNumber: pull.number, prRepo: SLUG, prUrl: pull.url });
      await propose(submission("Document the install flag", await twice(), { ...setup("Run `pnpm install --flag`."), related: { number: pull.number, reason: "It documents the flag this pull request adds." } }));
    } else if (name === "MV-05") {
      github.open({ branch: "feature", title: "Unrelated work" });
      await closing("Say that setup runs twice", () => setup());
    } else if (name === "MV-14" || name === "MV-14-closed") {
      // The setting would let it go directly, but the branch is protected.
      policies = [{ repositoryId: github.facts.id, target: "main", paths: ["docs"], maxFiles: 3, maxChangedBytes: 4000 }];
      github.directState = { state: "blocked", why: "the branch is protected" };
      if (name === "MV-14") permissions = [{ rule: "Clots(project_publish_*)", action: "ask" }];
      await propose(submission("Say that setup runs twice", await twice(), setup()));
    } else if (name === "MV-16") {
      await propose(
        submission("Tidy the small documents", await twice(), {
          kind: "document",
          edits: [
            { op: "remove", path: "docs/empty.md", revision: read("docs/empty.md") },
            replace("docs/newline.md", "ends here.\n", "ends here."),
            replace("docs/spaces.md", "with spaces.  \n", "with spaces.\n"),
            { op: "replace", path: "docs/endings.md", revision: read("docs/endings.md"), replace: [{ old: "One\r\n", new: "One\n" }, { old: "Three\r\n", new: "Three\n" }] },
            { op: "move", path: "docs/old-name.md", to: "docs/new-name.md", revision: read("docs/old-name.md") },
            { op: "write", path: "docs/placeholder.md", text: "" },
            replace("CLAUDE.md", "- [Setup](docs/setup.md)\n", "- [Setup](docs/setup.md)\n- [New name](docs/new-name.md)\n- [Placeholder](docs/placeholder.md)\n"),
          ],
        }),
      );
    } else if (name === "MV-17") {
      permissions = [{ rule: "Clots(project_publish_*)", action: "ask" }];
      await propose(submission("Say that setup runs twice", await twice(), setup()));
    } else {
      // Approved and waiting for other work; the user has asked to take it back, and the cancellation is on its card.
      github.open({ branch: "feature", title: "Unrelated work" });
      const made = await propose(submission("Say that setup runs twice", await twice(), setup()));
      const ask = d.store.openAsks("home").at(-1)!;
      if ("ref" in made) await d.asks().answer(ask.id, { action: "apply", scope: "project", revision: 1 });
      await settled();
      await type("undo that");
    }
    return true;
  }

  const current = () => d.store.improvements.recent("home", 20).flatMap((p) => d.store.projects.latest(p.id) ?? []);
  const state = () => ({
    now: new Date(now()).toISOString(),
    proposals: d.store.improvements.recent("home", 20).map((p) => ({ id: p.id, revision: p.revision, title: p.text.title, decision: p.decision, effect: p.effect, reversedBy: p.reversedBy, inverse: p.project?.inverse?.mode ?? null })),
    queue: current().map(({ id, revision, phase, reason, dueAt, pull, branch, owned }) => ({ id, revision, phase, reason, due: dueAt === null ? null : new Date(dueAt).toISOString(), pull, branch, owned })),
    cards: d.store.openAsks("home").map((a) => ({ id: a.id, kind: a.kind, state: a.state })),
    turns: d.store.pendingRows("home").length,
    writes: github.writes(),
    pulls: github.pulls.map((p) => ({ number: p.number, title: p.title, branch: p.branch, state: p.merged ? "merged" : p.state })),
    main: Object.fromEntries([...github.commits.get(github.branches.get("main")!)!.files].map(([path, f]) => [path, f.text])),
  });

  async function control(route: string, data: { name?: string; text?: string; state?: string; ms?: number }, empty: () => Promise<unknown>): Promise<unknown> {
    const mine = () => current().find((p) => p.pull !== null)?.pull ?? undefined;
    if (route === "/project/scenario") return (await scenario(data.name ?? "", empty)) ? { ok: true } : { error: `no such scenario: ${NAMES.join(", ")}` };
    if (route === "/project/state") return state();
    if (route === "/project/reset") await reset();
    else if (route === "/project/replay") {
      // The numbers go on from one case to the next, so the first card is this case's oldest.
      const first = d.store.improvements.recent("home", 50).at(-1);
      return first ? d.memory.service().decide({ id: first.id, revision: 1 }, { action: "apply", scope: "project" }) : { error: "nothing was proposed" };
    }
    else if (route === "/project/repeat") return last ? propose(last) : { error: "nothing was proposed" };
    else if (route === "/project/fresh") return last ? propose({ ...last, evidence: [await type(data.text ?? "New people still get this wrong.")] }) : { error: "nothing was proposed" };
    else if (route === "/project/clear") {
      for (const p of github.pulls) if (p.title === "Unrelated work" && p.state === "open") github.close(p.number);
      await settled();
    } else if (route === "/project/checks") {
      github.check = { state: (data.state ?? "passed") as never, failed: data.state === "failed" ? 1 : 0 };
      await settled();
    } else if (route === "/project/merge" || route === "/project/close") {
      const pull = mine();
      if (pull === undefined) return { error: "the change is in no pull request" };
      if (route === "/project/merge") github.merge(pull);
      else github.close(pull);
      await settled();
    } else if (route === "/project/advance") {
      d.audit().advance(data.ms ?? 0);
      await settled();
    } else if (route === "/project/expire") {
      (d.store as unknown as { db: { exec(sql: string): void } }).db.exec(`UPDATE user_asks SET deadline = ${Date.now() - 1} WHERE kind = 'publication'`);
      await d.asks().sweep(false);
      await settled();
    } else if (route === "/project/restart") {
      publisher.stop();
      publisher = make();
      await publisher.start();
      await settled();
    } else return undefined;
    return { ok: true };
  }

  return { control, deps, kind, reset, now: () => (active ? now() : Date.now()), audit: { projects: inspector, projectReadable: (clot: string, project: Parameters<Projects["visible"]>[1]) => projects.visible(clot, project), projectStatus: (p: Parameters<Projects["status"]>[0]) => projects.status(p)?.text, projectUndoes: (p: Parameters<Projects["status"]>[0]) => projects.depth(p) % 2 === 1 } };
}
