import { z } from "zod";
import type { ProjectEntry, ProjectScan } from "../../audit/inventory.js";
import { RemoteError } from "./github.js";
import { isGuidance, projectIntentSchema } from "./resources.js";
import type { Projects } from "./proposals.js";
import type { ProjectContext, Refusal } from "./types.js";

/**
 * What a Clot is shown of its project's guidance, read from GitHub at one commit and never from a checkout. A file is
 * handed over in parts, and only one that was read whole, at the revision it still has, can be changed.
 */

/** How much of a long file, or of the list, one look returns. */
export const PROJECT_PAGE = 6000;

export interface ProjectLook {
  what: "list" | "read" | "schema" | "guide";
  id?: string;
  offset?: number;
  /** One of the Clot's own open pull requests, to look at its branch. */
  pull?: number;
}

export const PROJECT_GUIDE = `The project's own guidance, for everyone who contributes, is proposed with setup_propose and \`project\` (recommend this_project); the user reviews every file on a card, and the daemon publishes it. You never commit, push or open a pull request for it yourself.
- map (CLAUDE.md, AGENTS.md, at the root or in a folder): where the essential parts are and how they connect, and conventions that are not obvious and always matter. No English copy of code. For example "Tests are in tests/, one file for each module".
- document (docs/**.md): knowledge needed now and then. Add a short link to it from a map or an index in the same proposal.
- skill (.claude/skills/<name>/): a workflow contributors follow, with details in references/. For example how a release is made.
- Documentation that a task needs belongs to that task and its pull request: tell its worker. Propose here only upkeep that stands on its own.
- A personal method, preference or evidence never goes here. What is only for Clots is labelled by the daemon where others can read it.
- One improvement for each proposal, with its links, indexes and removals. Read each file whole first (setup_inspect what=read family=project), and give its revision. Prefer \`replace\` with a few words over writing the whole file.
- \`related\` only for a pull request of one of your own current workers that the change truly belongs to, with the reason.`;

export class ProjectInspector {
  constructor(private p: Projects) {}

  private async at(clot: string, pull?: number, pin?: { sha: string }): Promise<ProjectContext | Refusal> {
    try {
      const bound = await this.p.bind(clot);
      if ("refused" in bound) return bound;
      const related = pull === undefined ? undefined : await this.p.related(clot, bound, { number: pull, reason: "" });
      if (related && "refused" in related) return related;
      return await this.p.context(clot, bound, related, undefined, pin?.sha);
    } catch (error) {
      if (error instanceof RemoteError) return { refused: `GitHub could not be read just now (${error.message})` };
      throw error;
    }
  }

  async inspect(clot: string, a: ProjectLook, o: { pin?: { sha: string }; ack?: (path: string, revision: string, from: number, to: number) => void } = {}): Promise<string> {
    if (a.what === "guide") return PROJECT_GUIDE;
    if (a.what === "schema") return JSON.stringify({ project: z.toJSONSchema(projectIntentSchema), note: "revision is what setup_inspect what=read gives for the file. write takes a whole new text; replace takes words that occur once." });
    const ctx = await this.at(clot, a.pull, o.pin);
    if ("refused" in ctx) return `Not read: ${ctx.refused}.`;
    if (a.what === "list") {
      const { binding, audience } = ctx;
      const paths = [...ctx.tree.values()].filter((e) => e.type === "blob" && e.mode === "100644" && isGuidance(e.path) && ctx.readable(e.path));
      const open = this.p.d.workers().filter((w) => w.clot === clot && w.prNumber !== null).map((w) => `#${w.prNumber}`);
      const head = [
        `${binding.slug}, branch ${binding.target}, commit ${ctx.tip.slice(0, 12)}. ${audience.labelled ? "Others can read it: what is only for Clots gets a label." : "What is only for Clots needs no label here."}`,
        ...(open.length > 0 ? [`Your workers' pull requests: ${open.join(", ")}. Look at one's files with pull.`] : []),
      ];
      const all = [...head, ...paths.map((e) => `- project ${e.path} | ${e.size} bytes, revision ${e.oid}`)].join("\n");
      const from = Math.max(0, Math.min(a.offset ?? 0, all.length));
      const end = all.length - from <= PROJECT_PAGE ? all.length : all.lastIndexOf("\n", from + PROJECT_PAGE) + 1 || from + PROJECT_PAGE;
      return end < all.length ? `${all.slice(from, end)}(more: list again with offset ${end})` : all.slice(from);
    }
    const path = a.id ?? "";
    const entry = ctx.tree.get(path);
    // One answer for what is not there and what may not be read, so that neither is told from the other.
    const none = `There is no guidance of the project at \`${path.slice(0, 120)}\`.`;
    if (!entry || !isGuidance(path) || entry.mode !== "100644" || !ctx.readable(path)) return none;
    const text = await ctx.read(path).catch((error) => (error instanceof RemoteError ? { refused: `GitHub could not be read just now (${error.message})` } : Promise.reject(error)));
    if (typeof text !== "string") return `Not read: ${text.refused}.`;
    // The rules, and what counts as a secret, may have changed while it was fetched.
    if (!this.p.pathReadable(clot, path)) return none;
    if (ctx.secret(text)) return "Not shown: it holds what looks like a password, token or key. Tell the user, so that they can remove it.";
    const from = Math.max(0, Math.min(a.offset ?? 0, text.length));
    const to = Math.min(text.length, from + PROJECT_PAGE);
    this.p.d.store.projects.inspected(clot, ctx.binding.repoId, path, entry.oid, text.length);
    o.ack?.(path, entry.oid, from, to);
    return `revision ${entry.oid}, characters ${from}-${to} of ${text.length}${to < text.length ? ` (read on with offset ${to})` : ""}\n${text.slice(from, to)}`;
  }

  /** Records that a part of a file reached the Clot. */
  acknowledge(clot: string, path: string, revision: string, from: number, to: number): void {
    const slug = this.p.d.repoOf(clot);
    const repoId = slug === null ? undefined : this.p.d.store.projects.repoId(slug);
    if (repoId !== undefined) this.p.d.store.setup.acknowledge(clot, `project:${repoId}:${path}`, revision, from, to);
  }

  /** Whether all of a file's revision reached the Clot, and it may still be read. */
  whole(clot: string, path: string, revision: string): boolean {
    const slug = this.p.d.repoOf(clot);
    const repoId = slug === null ? undefined : this.p.d.store.projects.repoId(slug);
    if (repoId === undefined || !this.p.pathReadable(clot, path)) return false;
    const seen = this.p.d.store.projects.inspection(clot, repoId, path);
    const [first] = this.p.d.store.setup.read(clot, `project:${repoId}:${path}`, revision);
    return seen?.revision === revision && first !== undefined && first[0] === 0 && first[1] >= seen.size;
  }

  /**
   * What the weekly review takes of a project: its guidance at one commit, shared by every Clot of the repository. Undefined
   * when it could not be read whole, which proves nothing about what is there.
   */
  async scan(clot: string, signal?: AbortSignal): Promise<ProjectScan | undefined> {
    if (this.p.d.repoOf(clot) === null) return undefined;
    try {
      const bound = await this.p.bind(clot, signal);
      if ("refused" in bound) return undefined;
      const ctx = await this.p.context(clot, bound, undefined, signal);
      if (signal?.aborted) return undefined;
      const known = this.p.d.store.projects.repo(bound.binding.repoId);
      const entries = new Map<string, ProjectEntry>();
      for (const e of ctx.tree.values()) if (e.type === "blob" && e.mode === "100644" && isGuidance(e.path)) entries.set(`project:${e.path}`, { path: e.path, revision: e.oid, readable: ctx.readable(e.path) });
      return { owner: `project:${bound.binding.repoId}:${bound.binding.target}`, sha: ctx.tip, entries, ...(known?.reviewSince != null && known.reviewWhy !== null ? { flag: { since: known.reviewSince, why: known.reviewWhy } } : {}) };
    } catch (error) {
      if (error instanceof RemoteError || signal?.aborted) return undefined;
      throw error;
    }
  }
}
