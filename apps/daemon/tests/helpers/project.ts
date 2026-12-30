import type { PublicationPolicy } from "../../src/config.js";
import { askPublication, publicationKind } from "../../src/asks/publication.js";
import { Publisher, type PublicationAsk, type PublisherDeps } from "../../src/improvements/project/publisher.js";
import { ProjectInspector } from "../../src/improvements/project/inspector.js";
import { Receipts } from "../../src/improvements/project/receipts.js";
import type { SetupInspector } from "../../src/improvements/setup-tools.js";
import { auditHarness } from "./audit.js";
import { Projects } from "../../src/improvements/project/proposals.js";
import { blobOid } from "../../src/improvements/project/resources.js";
import type { EditRequest, ProjectIntent } from "../../src/improvements/project/types.js";
import type { ProjectSubmission } from "../../src/improvements/service.js";
import { PermissionRules } from "../../src/permissions/rules.js";
import { Store } from "../../src/store.js";
import { FakeGithub } from "./fake-github.js";
import { harness } from "./improvements.js";

export const SLUG = "octo/widgets";
export const GUIDANCE = {
  "CLAUDE.md": "# Widgets\n\nTests are in `tests/`.\n\n## Docs\n\n- [Setup](docs/setup.md)\n- [Deploy](docs/deploy.md)\n",
  "docs/setup.md": "# Setup\n\nRun `pnpm install`.\n",
  "docs/deploy.md": "# Deploy\n\nPush a tag.\n",
  "src/index.ts": "export {};\n",
};
export const HOUR = 60 * 60_000;

export interface ProjectOptions {
  store?: Store;
  github?: FakeGithub;
  clots?: string[];
  clock?: { now: number };
  permissions?: { rule: string; action: string; clot?: string }[];
  policies?: PublicationPolicy[];
  secrets?: () => string[];
}

/** The project side of the daemon over a scripted GitHub: the real proposals, cards and queue, on a clock the test moves. */
export function projectParts(o: ProjectOptions = {}) {
  const store = o.store ?? new Store(":memory:");
  const github = o.github ?? new FakeGithub(GUIDANCE);
  const clots = o.clots ?? ["home", "graphite"];
  const clock = o.clock ?? { now: Date.parse("2026-12-21T08:00:00Z") };
  const state = { permissions: [...(o.permissions ?? [])], policies: [...(o.policies ?? [])], repos: new Map(clots.map((c) => [c, SLUG as string | null])), secrets: [...(o.secrets?.() ?? ["daemon-own-secret-value"])], log: [] as string[] };
  const rules = new PermissionRules(() => state.permissions);
  const wakes: string[] = [];
  const projects = new Projects({
    store,
    remote: github,
    now: () => clock.now,
    repoOf: (clot) => state.repos.get(clot) ?? null,
    workers: () => clots.flatMap((clot) => store.listedWorkers(clot)),
    policy: (repoId, target) => state.policies.find((p) => p.repositoryId === repoId && p.target === target),
    // The list is replaced, never changed in place, so that a new one is read.
    rules: (clot) => rules.forClot(clot),
    secrets: () => state.secrets,
  });
  return { store, github, clots, clock, state, rules, wakes, projects };
}

/** The coordinator and its permission card, for whichever harness brings the Clots. */
export function publishing(parts: Parts, o: { publish?: boolean; hold?: PublisherDeps["holdBranch"] } = {}) {
  const timers: { at: number; fn: () => void }[] = [];
  const merges: { withdrawn: string[]; busy: boolean } = { withdrawn: [], busy: false };
  const branches = { busy: new Set<string>(), held: [] as string[] };
  let publisher: Publisher | undefined;
  let follow: Receipts["follow"] | undefined;
  let ids = 0;
  const kind = publicationKind({ projects: () => parts.store.projects, now: () => parts.clock.now, answered: () => void publisher?.wakeAll() });
  const extra: NonNullable<Parameters<typeof harness>[6]> = ({ asks, conv, service }) => {
      if (o.publish) {
        const receipts = new Receipts({ store: parts.store, projects: parts.projects, conv });
        follow = (ref, askId) => receipts.follow(ref, askId);
        publisher = new Publisher({
          projects: parts.projects,
          policy: (repoId, target) => parts.state.policies.find((p) => p.repositoryId === repoId && p.target === target),
          clots: () => parts.clots,
          service: { get: (ref) => service().get(ref), replaceProject: (ref, why) => service().replaceProject(ref, why) },
          ask: (clot, ask) => askPublication(asks, kind, clot, ask),
          withdrawAsks: (attempt, reason) => asks.withdrawWhere<PublicationAsk>("publication", (p) => p.attempt === attempt, reason),
          post: (clot, id, text, ref) => receipts.post(clot, id, text, ref),
          holdBranch: o.hold ?? ((_slug, branch) => (branches.busy.has(branch) ? undefined : (branches.held.push(branch), () => undefined))),
          merging: async (_slug, pull) => (merges.busy ? true : (merges.withdrawn.push(String(pull)), false)),
          after: (ms, fn) => {
            const timer = { at: parts.clock.now + ms, fn };
            timers.push(timer);
            return () => void timers.splice(timers.indexOf(timer) >>> 0, timers.includes(timer) ? 1 : 0);
          },
          newId: () => `a${(ids += 1)}-${parts.store.nextCounter("attempt-id")}`,
          log: (text) => parts.state.log.push(text),
        });
      }
      return {
        projects: parts.projects,
        wake: (repoId, target) => {
          parts.wakes.push(`${repoId}:${target}`);
          void publisher?.wake(repoId, target);
        },
        settled: async (repoId, target) => publisher?.settled(repoId, target),
        receipt: (ref, askId) => follow?.(ref, askId),
      };
  };
  /** Lets everything that is under way finish. */
  const idle = async () => {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      await publisher?.wakeAll();
    }
  };
  /** Moves the clock and runs what has come due, as the daemon's timers do. */
  const advance = async (ms: number) => {
    parts.clock.now += ms;
    for (const timer of timers.filter((t) => t.at <= parts.clock.now)) {
      timers.splice(timers.indexOf(timer), 1);
      timer.fn();
    }
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    await publisher?.settled(parts.github.facts.id, "main");
  };
  const notes = (clot = "home") => parts.store.conversation.fromSeq(clot, 0).filter((m) => m.kind === "note").map((m) => m.text);
  return { extra, kinds: [kind], coordinator: () => publisher!, timers, merges, branches, idle, advance, notes };
}

/** `publish`: with the coordinator, whose timers the test runs with `advance`; else only what wakes it is kept. */
export function projectHarness(o: ProjectOptions & { publish?: boolean; hold?: PublisherDeps["holdBranch"] } = {}) {
  const parts = projectParts(o);
  const { extra, kinds, coordinator, ...rest } = publishing(parts, o);
  const h = harness(parts.store, undefined, parts.clock, parts.clots, undefined, () => parts.state.secrets, extra, kinds);
  return { ...h, ...parts, ...asking(parts, h), ...rest, publisher: coordinator() };
}

/** A Clot that closes its session with a real review over the same project, scripted GitHub and all. */
export function projectAudit(o: ProjectOptions & { rolloverPercent?: number } = {}) {
  const clock = o.clock ?? { now: Date.parse("2026-12-21T08:00:00Z") };
  const parts = projectParts({ ...o, clock, clots: ["graphite", "widgets"] });
  const wired = publishing(parts, { publish: true });
  const inspector = new ProjectInspector(parts.projects);
  const h = auditHarness({
    store: parts.store,
    clock,
    ...(o.rolloverPercent === undefined ? {} : { rolloverPercent: o.rolloverPercent }),
    project: { extra: wired.extra, kinds: wired.kinds, secrets: () => parts.state.secrets, whole: (clot, path, revision) => inspector.whole(clot, path, revision) },
    review: () => ({ projects: inspector, inspector: NO_SETUP, projectReadable: (clot, p) => parts.projects.visible(clot, p), projectStatus: (p) => parts.projects.status(p)?.text, projectUndoes: (p) => parts.projects.depth(p) % 2 === 1 }),
  });
  const { extra: _extra, kinds: _kinds, coordinator, ...rest } = wired;
  /** One clock: the Clot's own timers first, then the coordinator's. */
  const advance = async (ms: number) => {
    h.advance(ms);
    await rest.advance(0);
  };
  return { ...h, ...parts, ...asking(parts, h.memory), ...rest, advance, publisher: coordinator(), inspector };
}
/** The setup side of a review, which these tests leave empty. */
const NO_SETUP = { inspect: async () => "Nothing there.", list: () => "", items: () => [] } as unknown as SetupInspector;

/** What a checklist case prints when it is run alone: the clock, the queue, what GitHub was asked to change, its files and the chats. */
export function show(h: { clock: { now: number }; store: Store; github: FakeGithub; clots: string[] }, label: string): void {
  const alone = (globalThis as { __vitest_worker__?: { config?: { testNamePattern?: unknown } } }).__vitest_worker__?.config?.testNamePattern;
  if (!alone) return;
  const queue = h.clots.flatMap((clot) => h.store.improvements.recent(clot, 20)).flatMap((p) => h.store.projects.latest(p.id) ?? []);
  const lines = [
    `===== ${label}`,
    `clock    ${new Date(h.clock.now).toISOString()}`,
    ...queue.map((p) => `queue    #${p.id}.${p.revision} ${p.clot} ${p.lane}: ${p.phase}${p.reason ? ` (${p.reason})` : ""}${p.dueAt ? `, due ${new Date(p.dueAt).toISOString()}` : ""}${p.pull ? `, PR #${p.pull}` : ""}${p.owned ? "" : ", nothing of ours out"}`),
    ...(queue.length === 0 ? ["queue    empty"] : []),
    ...(h.github.writes().length === 0 ? ["github   no change asked for"] : h.github.writes().map((w) => `github   ${w}`)),
    ...h.github.pulls.map((p) => `github   PR #${p.number} ${p.branch} -> ${p.base}: ${p.merged ? "merged" : p.state}`),
    ...[...h.github.commits.get(h.github.branches.get("main")!)!.files].map(([path, f]) => `main     ${path}: ${JSON.stringify(f.text.length > 90 ? `${f.text.slice(0, 90)}…` : f.text)}`),
    ...h.clots.flatMap((clot) => h.store.conversation.fromSeq(clot, 0).filter((m) => m.kind === "note" || m.kind === "clot").slice(-4).map((m) => `chat     ${clot}: ${m.text.replace(/\s+/g, " ").slice(0, 260)}`)),
    ...h.clots.flatMap((clot) => h.store.openAsks(clot).map((a) => `card     ${clot}: ${a.kind} "${a.summary}"`)),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

type Parts = ReturnType<typeof projectParts>;

/** What a test says and asks for, as the tools do. */
export function asking(parts: Parts, h: Pick<ReturnType<typeof harness>, "owner" | "service" | "cards" | "asks" | "view" | "store">) {
  const { github, store } = parts;
  /** The Clot reads the whole file, as setup_inspect records it. */
  const inspect = (clot: string, path: string, branch = "main"): string => {
    const text = github.text(branch, path)!;
    const revision = blobOid(text);
    store.projects.inspected(clot, github.facts.id, path, revision, text.length);
    store.setup.acknowledge(clot, `project:${github.facts.id}:${path}`, revision, 0, text.length);
    return revision;
  };
  const replace = (clot: string, path: string, old: string, next: string, branch = "main"): EditRequest => ({ op: "replace", path, revision: inspect(clot, path, branch), replace: [{ old, new: next }] });
  const propose = async (clot: string, project: ProjectIntent, over: Partial<ProjectSubmission> = {}, replaces?: { id: number }) => {
    const result = await h.service.submitProject(
      clot,
      { topic: "project-docs", title: "Say how it is done", reason: "You corrected this twice.", evidenceSummary: "Two corrections.", why: "Every contributor needs it.", project, ...over, evidence: over.evidence ?? (replaces ? [] : [h.owner(clot, `Write that down (${store.nextCounter("t")}).`)]) },
      undefined,
      replaces,
    );
    await new Promise((resolve) => setImmediate(resolve));
    return result;
  };
  /** One small edit of one document, which fits with one of another. */
  const small = (clot: string, file: "setup" | "deploy" = "setup", next?: string): ProjectIntent => ({ kind: "document", edits: [file === "setup" ? replace(clot, "docs/setup.md", "Run `pnpm install`.", next ?? "Run `pnpm install` twice.") : replace(clot, "docs/deploy.md", "Push a tag.", next ?? "Push a signed tag.")] });
  /** Confirms or denies the newest proposal card, as the user's click does. */
  const answer = (clot: string, yes = true) => {
    const card = h.cards(clot).at(-1)!;
    const revision = h.view(card.id).proposal!.revision;
    return h.asks.answer(card.id, yes ? { action: "apply", scope: "project", revision } : { action: "deny", revision });
  };
  const approve = async (clot: string, intent: ProjectIntent, over: Partial<ProjectSubmission> = {}) => {
    const made = await propose(clot, intent, over);
    if ("refused" in made) throw new Error(made.refused);
    await answer(clot);
    return made.ref;
  };
  const phase = (ref: { id: number }) => store.projects.latest(ref.id)?.phase;
  return { inspect, replace, propose, small, answer, approve, phase };
}

export const refusal = (result: unknown): string => (result as { refused?: string }).refused ?? "";
export const refIn = (result: unknown) => (result as { ref: { id: number; revision: number } }).ref;
/** An ordinary worker of a Clot, with its pull request when it has one. */
export function worker(store: Store, clot: string, id: string, o: { status?: "queued" | "running" | "idle"; branch?: string; pr?: number; base?: string } = {}) {
  store.createWorker({ id, clot, title: `Worker ${id}`, brief: "b", model: "sonnet", effort: "low", branch: o.branch ?? `clot/${id}`, base: o.base ?? "main", worktree: `/workspace/worktrees/${id}`, urgent: false });
  store.setWorker(id, { status: o.status ?? "running", ...(o.pr === undefined ? {} : { prNumber: o.pr, prRepo: SLUG, prUrl: `https://github.com/${SLUG}/pull/${o.pr}` }) });
}
