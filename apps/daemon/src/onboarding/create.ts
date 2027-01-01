import { CLOT_NAME, CLOT_NAME_RULE, sameClot, slugOf } from "../clot-name.js";
import type { ConfigStore } from "../config-store.js";
import { repoSlug } from "../events/github.js";
import { githubRequest, isRepo, repoName } from "../github-api.js";
import { checkRepoAccess, type RepoAccess } from "./repo-access.js";

export { CLOT_NAME } from "../clot-name.js";
const RESERVED = ["global", "daemon", "sweep"];

export interface ClotIconValue {
  phosphor?: string;
  color?: string;
  upload?: string;
}

export type BuildStep = "cloning" | "building" | "starting" | "done" | "failed";

export interface Validation {
  ok: boolean;
  errors: { name?: string; repo?: string };
  /** The machine account cannot reach the repository, and how to give it access. */
  invite?: { login?: string };
  accepted?: boolean;
  /** Something to know that does not stop the Clot from being made. */
  warning?: string;
}

/** The tools connected in New Clot's Tools step, whose entries wait for the Clot to exist. */
export interface HeldTools {
  /** The entries of these jobs, for this Clot, or why they cannot be used. Nothing is consumed yet. */
  claim(jobIds: string[], clot: string): { ok: true; entries: Record<string, unknown>[] } | { ok: false; error: string };
  /** The entries are in the configuration: the jobs are done. */
  committed(jobIds: string[]): void;
}

export interface CreatorDeps {
  config: ConfigStore;
  /** The jobs of connected services that wait for a Clot to be made. Absent when the daemon has no Composio. */
  tools?: HeldTools;
  token: () => string;
  fetchFn?: typeof fetch;
  /** Clones, builds and starts the Clot, calling `step` as it goes. Rejects with the log of what failed. */
  start: (def: { name: string; repoUrl?: string }, step: (s: "cloning" | "building" | "starting") => void) => Promise<void>;
  emit: (e: { clot: string; step: BuildStep; log?: string }) => void;
  /** Called when a Clot is up: puts its onboarding checklist in its chat. */
  onReady: (name: string, repo: string | undefined) => Promise<void>;
  /**
   * Moves a running Clot to another repository: clones into a fresh workspace volume, swaps its container onto it and starts the Clot again,
   * calling `step` as it goes. Rejects with the log of what failed, leaving the Clot on its old workspace. `adopt` is a Clot that had no
   * repository: it also carries its files and memory over and starts a new session from a recap.
   */
  reclone?: (def: { name: string; repoUrl: string; adopt: boolean }, step: (s: "cloning" | "building" | "starting") => void, commit: () => Promise<void>) => Promise<void>;
  /** Why a Clot cannot be moved right now (a turn or a worker is running), or undefined when it can. */
  busy?: (name: string) => string | undefined;
}

type Building = { step: BuildStep; log?: string; repo: string | undefined; about?: string; icon?: ClotIconValue; toolJobs?: string[]; tools?: Record<string, unknown>[]; kind?: "reclone"; adopt?: boolean };

/** The text of a failed step, with the token taken out. */
export function scrub(log: string, secrets: string[]): string {
  let out = log;
  for (const secret of secrets.filter((s) => s.length >= 6)) out = out.split(secret).join("***");
  return out.replace(/(https:\/\/)[^@\s/]+@/g, "$1***@").slice(-4000);
}

/**
 * Creating a Clot from the UI: the name and repository are checked (free name, a valid container name, a repository the machine
 * account can reach, an invitation accepted when one is waiting), then the entry is written through the config store and the Clot is
 * cloned, built and started, with each step sent as it happens. A failure keeps its log, frees the name and can be retried.
 */
/**
 * Why a Clot cannot be moved to another repository right now. Each starts with a capital, not with the Clot's name: the web app
 * shows only what reads as a sentence (`isSentence`), and a name may be lowercase.
 */
export const MOVE_BUSY = {
  working: (name: string) => `The Clot ${name} is working right now. Try again when its turn has ended.`,
  workers: (name: string) => `The Clot ${name} still has workers on branches in its current workspace. Ask it to stop them, then try again.`,
};

export class ClotCreator {
  /** Clots whose create is in progress or failed, with where they are. The reload handler skips them: they are started here, once. */
  readonly building = new Map<string, Building>();

  constructor(private d: CreatorDeps) {}

  async validate(o: { name: string; repo?: string }): Promise<Validation & { access?: RepoAccess }> {
    const errors: Validation["errors"] = {};
    const name = o.name.trim();
    if (!CLOT_NAME.test(name)) errors.name = CLOT_NAME_RULE;
    else if (RESERVED.includes(slugOf(name))) errors.name = `The name ${name} is reserved. Pick another one.`;
    // A create that failed has given its name back: only one that is still being built holds it.
    else if (this.d.config.current.clots.some((c) => sameClot(c.name, name)) || [...this.building].some(([b, state]) => state.step !== "failed" && sameClot(b, name))) errors.name = `There is a Clot named ${name} already.`;
    // The repository is optional: without one the Clot works outside any project, in an empty workspace.
    const repo = repoName(o.repo ?? "");
    if (repo !== "" && !isRepo(repo)) errors.repo = "Write the repository as owner/name, or leave it empty.";
    if (errors.name || errors.repo) return { ok: false, errors };
    if (repo === "") return { ok: true, errors: {} };
    const access = await checkRepoAccess({ token: this.d.token(), repo, fetchFn: this.d.fetchFn });
    if (!access.ok) return { ok: false, errors: { repo: access.again ? `${access.message} Then press Check again.` : access.message }, ...(access.invite ? { invite: { login: access.login } } : {}), access };
    const warning = await this.ownTokenWarning(repo);
    return { ok: true, errors: {}, accepted: access.accepted, access, ...(warning === undefined ? {} : { warning }) };
  }

  /**
   * A token of the account that owns the repository is likely the user's own, and what that account does is taken for the Clots' own
   * doing, so their pushes and comments would be dropped. It is said, and does not block.
   */
  private async ownTokenWarning(repo: string): Promise<string | undefined> {
    const who = await githubRequest(this.d.token(), "/user", {}, this.d.fetchFn).catch(() => undefined);
    const login: unknown = who?.status === 200 ? who.body?.login : undefined;
    if (typeof login !== "string" || login.toLowerCase() !== repo.split("/")[0]!.toLowerCase()) return undefined;
    return `This token is for ${login}, who owns this repository. Use a separate account, or Clots will ignore your own pushes and comments.`;
  }

  async create(o: { name: string; repo?: string; about?: string; icon?: ClotIconValue; toolJobs?: string[]; tools?: Record<string, unknown>[] }): Promise<{ ok: true } | { ok: false; errors: Record<string, string> }> {
    const checked = await this.validate(o);
    if (!checked.ok) return { ok: false, errors: checked.errors as Record<string, string> };
    const name = o.name.trim();
    const repo = repoName(o.repo ?? "") || undefined;
    const repoUrl = repo === undefined ? undefined : `https://github.com/${repo}.git`;
    const about = o.about?.trim() === "" || o.about === undefined ? (repoUrl === undefined ? undefined : `the project in the repository ${repo}`) : o.about.trim();
    const entry = { name, ...(repoUrl === undefined ? {} : { repoUrl }), ...(about === undefined ? {} : { about }), ...(o.icon === undefined ? {} : { icon: o.icon }) };
    // The tools connected before the Clot existed: their entries name the Clot, so they are written in the same save as the Clot's own,
    // and the configuration never holds one without the other. A retry after a failed build has them from the first try.
    let tools = o.tools;
    if (tools === undefined && o.toolJobs !== undefined && o.toolJobs.length > 0) {
      if (this.d.tools === undefined) return { ok: false, errors: { toolJobs: "Connecting services is not set up." } };
      const claimed = this.d.tools.claim(o.toolJobs, name);
      if (!claimed.ok) return { ok: false, errors: { toolJobs: claimed.error } };
      tools = claimed.entries;
    }
    // A Clot with no repository has nothing to clone: its build starts at the container.
    this.building.set(name, { step: repoUrl === undefined ? "building" : "cloning", repo, icon: o.icon, ...(o.about === undefined ? {} : { about: o.about }), ...(o.toolJobs === undefined ? {} : { toolJobs: o.toolJobs }), ...(tools === undefined ? {} : { tools }) });
    const sources = (this.d.config.json().sources ?? {}) as { composio?: unknown[] };
    const saved = await this.d.config.save({
      clots: [...(this.d.config.json().clots as unknown[]), entry],
      ...(tools === undefined || tools.length === 0 ? {} : { sources: { ...sources, composio: [...(sources.composio ?? []), ...tools] } }),
    });
    if (!saved.ok) {
      this.building.delete(name);
      return { ok: false, errors: saved.errors };
    }
    if (o.toolJobs !== undefined && o.toolJobs.length > 0) this.d.tools?.committed(o.toolJobs);
    void this.run(name, repoUrl, repo);
    return { ok: true };
  }

  /** Where a build is now, for a page reloaded mid-build: the step and, for a failed one, its log. Undefined when none is kept. */
  buildOf(name: string): { step: BuildStep; log?: string } | undefined {
    const state = this.building.get(name);
    return state === undefined ? undefined : { step: state.step, ...(state.log === undefined ? {} : { log: state.log }) };
  }

  /** Whether the Clot is being made or moved right now: it cannot be deleted or moved again until that ends. */
  isBuilding(name: string): boolean {
    const state = this.building.get(name);
    return state !== undefined && state.step !== "failed";
  }

  /**
   * Edit on an existing Clot: another repository, or a first one for a Clot that has none (a one-way move: it never goes back to none). The
   * new one is checked as a new Clot's is, then the Clot is moved in the background (progress as `clot.build` events). The configuration
   * entry changes only once the move has worked; a move that fails leaves the Clot on its old workspace and its entry as it was.
   */
  async changeRepo(name: string, repoInput: string, icon?: ClotIconValue): Promise<{ ok: true; moving: boolean } | { ok: false; status: 400 | 404 | 409 | 501; errors: Record<string, string> }> {
    const entry = this.d.config.current.clots.find((c) => c.name === name);
    if (entry === undefined) return { ok: false, status: 404, errors: { clot: "No such Clot." } };
    const repo = repoInput.trim();
    // The field left empty on a Clot that has none: it stays as it is.
    if (repo === "" && entry.repoUrl === undefined) return { ok: true, moving: false };
    if (!isRepo(repo)) return { ok: false, status: 400, errors: { repo: "Write the repository as owner/name." } };
    // A Clot with no repository takes its first one: it moves onto a project workspace like any other move, and brings its files along.
    const adopt = entry.repoUrl === undefined;
    if (entry.repoUrl !== undefined && repoSlug(entry.repoUrl)?.toLowerCase() === repo.toLowerCase()) return { ok: true, moving: false };
    if (this.d.reclone === undefined) return { ok: false, status: 501, errors: { repo: "Changing the repository is not set up." } };
    if (this.isBuilding(name)) return { ok: false, status: 409, errors: { repo: `The Clot ${name} is being set up already. Wait for it to finish.` } };
    const busy = this.d.busy?.(name);
    if (busy !== undefined) return { ok: false, status: 409, errors: { repo: busy } };
    const access = await checkRepoAccess({ token: this.d.token(), repo, fetchFn: this.d.fetchFn });
    if (!access.ok) return { ok: false, status: 400, errors: { repo: access.again ? `${access.message} Then press Save again.` : access.message } };
    this.building.set(name, { step: "cloning", repo, kind: "reclone", ...(adopt ? { adopt } : {}), ...(icon === undefined ? {} : { icon }) });
    void this.runReclone(name, repo);
    return { ok: true, moving: true };
  }

  private async runReclone(name: string, repo: string): Promise<void> {
    const state = this.building.get(name)!;
    const set = (step: BuildStep, log?: string) => {
      this.building.set(name, { ...this.building.get(name)!, step, ...(log === undefined ? {} : { log }) });
      this.d.emit({ clot: name, step, ...(log === undefined ? {} : { log }) });
    };
    set("cloning");
    try {
      // The entry is saved by `commit`, which the move calls once the Clot runs on its new workspace: a save that fails undoes the move.
      const commit = async () => {
        const entry = this.d.config.current.clots.find((c) => c.name === name)!;
        // A description made from the repository follows it; one the user wrote is kept as it is, and a Clot's first repository never changes it.
        const currentAbout = entry.repoUrl === undefined ? undefined : `the project in the repository ${repoSlug(entry.repoUrl)}`;
        const clots = (this.d.config.json().clots as { name: string; about?: string }[]).map((c) =>
          c.name !== name ? c : { ...c, repoUrl: `https://github.com/${repo}.git`, ...(currentAbout !== undefined && c.about === currentAbout ? { about: `the project in the repository ${repo}` } : {}), ...(state.icon === undefined ? {} : { icon: state.icon }) },
        );
        const saved = await this.d.config.save({ clots });
        if (!saved.ok) throw new Error(`its entry could not be saved: ${Object.values(saved.errors)[0]}`);
      };
      await this.d.reclone!({ name, repoUrl: `https://github.com/${repo}.git`, adopt: state.adopt === true }, (s) => set(s), commit);
      set("done");
      this.building.delete(name);
      // A Clot that has just got its first repository has the setup steps of any new one still to do (the webhook, the branch).
      if (state.adopt === true) await this.d.onReady(name, repo).catch(() => undefined);
    } catch (error) {
      set("failed", scrub(error instanceof Error ? error.message : String(error), [this.d.token()]));
    }
  }

  /** Tries a failed create, or a failed move to another repository, again. */
  async retry(name: string): Promise<boolean> {
    const state = this.building.get(name);
    if (!state || state.step !== "failed") return false;
    this.building.delete(name);
    if (state.kind === "reclone" && state.repo !== undefined) return (await this.changeRepo(name, state.repo, state.icon)).ok;
    const result = await this.create({ name, repo: state.repo, ...(state.about === undefined ? {} : { about: state.about }), icon: state.icon, ...(state.tools === undefined ? {} : { tools: state.tools }), ...(state.toolJobs === undefined ? {} : { toolJobs: state.toolJobs }) });
    return result.ok;
  }

  private async run(name: string, repoUrl: string | undefined, repo: string | undefined): Promise<void> {
    const set = (step: BuildStep, log?: string) => {
      const state = this.building.get(name);
      if (state) this.building.set(name, { ...state, step, ...(log === undefined ? {} : { log }) });
      this.d.emit({ clot: name, step, ...(log === undefined ? {} : { log }) });
    };
    set(repoUrl === undefined ? "building" : "cloning");
    try {
      await this.d.start({ name, repoUrl }, (s) => set(s));
      set("done");
      this.building.delete(name);
      await this.d.onReady(name, repo).catch(() => undefined);
    } catch (error) {
      const log = scrub(error instanceof Error ? error.message : String(error), [this.d.token()]);
      // The name is free again: the entry goes, and a retry writes it anew. The tools bound to it go in the same save, since an entry
      // naming a Clot that is not there would not load; the retry has their entries from the failed build's record.
      await this.d.config
        .update<never>((raw) => {
          const current = raw.clots as { name: string }[];
          const sources = (raw.sources ?? {}) as { composio?: { clot?: string }[] };
          const kept = (sources.composio ?? []).filter((e) => e.clot !== name);
          const dropTools = kept.length !== (sources.composio ?? []).length;
          return { patch: { clots: current.filter((c) => c.name !== name), ...(dropTools ? { sources: { ...sources, composio: kept } } : {}) } };
        })
        .catch(() => undefined);
      set("failed", log);
    }
  }
}

/**
 * The Clot's first message: one line, and the data the chat draws its setup checklist from. The checklist is a card that keeps
 * its steps up to date. The webhook's secret is never in the message (it would sit in the chat history and in a push preview):
 * the card asks the daemon for it when the user copies it.
 */
export function onboardingMessage(o: { name: string; repo: string; webhookUrl: string }): { text: string; data: { repo: string; webhookUrl: string } } {
  return { text: `${o.name} is ready. Four steps finish its setup.`, data: { repo: o.repo, webhookUrl: o.webhookUrl } };
}

/** The first message of a Clot with no repository: no webhook to set up and no branch to push, so its checklist is the sign-in and its tools. */
export const noRepoReadyText = (name: string): string => `${name} is ready. It has no repository, so it works from an empty workspace. Add one from Edit in Settings > Manage Clots if it should work on a project. Two steps finish its setup.`;
