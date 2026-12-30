import { githubRequest, GithubUnreachable, isRepo, isSha, runState, statusState } from "../../github-api.js";
import type { FileMode, TreeEntry, Visibility } from "./types.js";

/**
 * What the coordinator asks of GitHub, and the few things it may do there. Behind an interface, so that tests and the fake
 * daemon script it. Every write names what it expects to find, and none is ever forced.
 *
 * What GitHub offers, looked up in its schema (December 2026) and held to by `tests/project-github.test.ts`:
 * - `createCommitOnBranch` takes the head it expects, and is one atomic commit of regular files. It can write no link and no
 *   mode, which is why links are left out of a change.
 * - A new branch is made by a request that fails when the name is taken.
 * - Opening a pull request takes only a branch's name, never a commit: neither the REST nor the GraphQL call can pin one. So
 *   it is opened by name, and the coordinator checks what the branch holds right after and at every later look.
 */

export type RemoteFailure =
  /** No answer to a read: nothing is known, and nothing was done. */
  | "unreachable"
  /** No clear answer to a write: it may have happened. */
  | "ambiguous"
  | "throttled"
  /** Turned down: the same request would be again. */
  | "refused"
  /** The head was not the expected one. */
  | "stale"
  /** The repository answers under another name. */
  | "moved"
  /** An answer that is not whole, or not one of the known shapes. */
  | "incomplete";

export class RemoteError extends Error {
  constructor(
    readonly kind: RemoteFailure,
    message: string,
    readonly retryAt?: number,
  ) {
    super(message);
  }
}

export interface RepoFacts {
  id: string;
  slug: string;
  visibility: Visibility;
  defaultBranch: string;
  archived: boolean;
  canPush: boolean;
  actor: { id: string; login: string };
}

export interface Pull {
  number: number;
  title: string;
  url: string;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  branch: string;
  /** The repository its branch is in, lowercased. */
  headRepo: string;
  headSha: string;
  base: string;
}

export interface CommitFacts {
  sha: string;
  parents: string[];
  message: string;
}

export interface Checks {
  /** "none": nothing reports on it. "unknown": not all of it could be read, and nothing read so far failed. */
  state: "passed" | "failed" | "pending" | "none" | "unknown";
  failed: number;
}

/** One path as a commit leaves it: null for one it takes away. */
export interface FileWrite {
  path: string;
  mode: FileMode | null;
  text: string | null;
}

export interface ProjectRemote {
  /** Whether its commits can carry a link. */
  readonly writesLinks: boolean;
  repo(slug: string, signal?: AbortSignal): Promise<RepoFacts>;
  /** A branch's commit; null when there is no such branch. */
  head(slug: string, branch: string, signal?: AbortSignal): Promise<string | null>;
  commit(slug: string, sha: string): Promise<CommitFacts>;
  /** The whole tree of a commit. Throws "incomplete" for one GitHub cuts short. */
  tree(slug: string, sha: string, signal?: AbortSignal): Promise<Map<string, TreeEntry>>;
  blob(slug: string, oid: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
  /** Whether a branch's history holds a commit. */
  contains(slug: string, branch: string, sha: string): Promise<boolean>;
  openPulls(slug: string, base: string): Promise<Pull[]>;
  pull(slug: string, number: number): Promise<Pull>;
  /** Every pull request, open or closed, whose branch in this repository has that name. */
  pullsOf(slug: string, branch: string): Promise<Pull[]>;
  /** Whether the rules in force let this account commit to the branch itself. */
  direct(slug: string, branch: string): Promise<{ state: "allowed" | "blocked" | "unknown"; why: string }>;
  checks(slug: string, sha: string): Promise<Checks>;
  createBranch(slug: string, branch: string, sha: string): Promise<"created" | "exists">;
  /** One commit on top of exactly `expected`. Returns its name. */
  commitOn(slug: string, o: { branch: string; expected: string; headline: string; body: string; files: FileWrite[] }): Promise<string>;
  openPull(slug: string, o: { branch: string; base: string; title: string; body: string }): Promise<Pull>;
}

const PER_PAGE = 100;
/** More pages than this are not read: what is not whole is not known. */
const MAX_PAGES = 20;
/** Rules that do not stand in the way of an ordinary commit that moves a branch forward. */
const HARMLESS = new Set(["deletion", "non_fast_forward", "creation", "required_linear_history"]);

const ref = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

function toPull(body: any): Pull {
  if (!Number.isInteger(body?.number) || typeof body.head?.sha !== "string" || !isSha(body.head.sha) || typeof body.base?.ref !== "string") throw new RemoteError("incomplete", "GitHub gave a pull request that could not be read");
  return {
    number: body.number,
    title: String(body.title ?? ""),
    // Built here: an address in an answer is never followed or shown.
    url: `https://github.com/${String(body.base?.repo?.full_name ?? "")}/pull/${body.number}`,
    state: body.state === "open" ? "open" : "closed",
    merged: body.merged === true || typeof body.merged_at === "string",
    draft: body.draft === true,
    branch: String(body.head.ref ?? ""),
    headRepo: String(body.head.repo?.full_name ?? "").toLowerCase(),
    headSha: body.head.sha,
    base: body.base.ref,
  };
}

export class GithubRemote implements ProjectRemote {
  readonly writesLinks = false;

  constructor(
    private d: { token: () => string; fetchFn?: typeof fetch; now?: () => number },
  ) {}

  private async send(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}, writes = false): Promise<{ status: number; headers: Headers; body: any }> {
    const lost = writes ? "ambiguous" : "unreachable";
    let answer;
    try {
      answer = await githubRequest(this.d.token(), path, { ...init, redirect: "manual" }, this.d.fetchFn);
    } catch (error) {
      throw new RemoteError(lost, error instanceof GithubUnreachable ? error.message : "GitHub could not be reached");
    }
    const { status, headers } = answer;
    if (status === 0 || (status >= 300 && status < 400)) throw new RemoteError("moved", "GitHub answered with a redirect: the repository may have been renamed or moved");
    if (status === 429 || (status === 403 && (headers.get("retry-after") !== null || headers.get("x-ratelimit-remaining") === "0"))) {
      const now = this.d.now?.() ?? Date.now();
      const after = Number(headers.get("retry-after"));
      const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
      throw new RemoteError("throttled", "GitHub asked to wait before the next request", after > 0 ? now + after * 1000 : reset > now ? reset : now + 60_000);
    }
    if (status >= 500) throw new RemoteError(lost, `GitHub answered ${status}`);
    return answer;
  }

  /** A read that has to be there. */
  private async get(path: string, signal?: AbortSignal): Promise<any> {
    const { status, body } = await this.send(path, signal ? { signal } : {});
    if (status !== 200) throw new RemoteError(status === 404 || status === 403 || status === 401 ? "refused" : "incomplete", `GitHub answered ${status}`);
    return body;
  }

  /** Every page of a list, or an error: part of a list proves nothing about the rest. */
  private async pages(path: string, pick: (body: any) => unknown = (body) => body): Promise<any[]> {
    const all: any[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const list = pick(await this.get(`${path}${path.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`));
      if (!Array.isArray(list)) throw new RemoteError("incomplete", "GitHub gave a list that could not be read");
      all.push(...list);
      if (list.length < PER_PAGE) return all;
    }
    throw new RemoteError("incomplete", "GitHub has more of these than can be read");
  }

  private at(slug: string): string {
    if (!isRepo(slug)) throw new RemoteError("refused", "that is not a repository's name");
    return `/repos/${slug}`;
  }

  async repo(slug: string, signal?: AbortSignal): Promise<RepoFacts> {
    const [body, user] = await Promise.all([this.get(this.at(slug), signal), this.get("/user", signal)]);
    if (!Number.isInteger(body.id) || typeof body.full_name !== "string" || typeof body.default_branch !== "string" || !Number.isInteger(user.id) || typeof user.login !== "string") throw new RemoteError("incomplete", "GitHub gave a repository that could not be read");
    return {
      id: String(body.id),
      slug: body.full_name.toLowerCase(),
      visibility: body.private === true && body.visibility !== "public" ? "private" : body.private === false ? "public" : "unknown",
      defaultBranch: body.default_branch,
      archived: body.archived === true,
      canPush: body.permissions?.push === true,
      actor: { id: String(user.id), login: user.login },
    };
  }

  async head(slug: string, branch: string, signal?: AbortSignal): Promise<string | null> {
    const { status, body } = await this.send(`${this.at(slug)}/git/ref/heads/${ref(branch)}`, signal ? { signal } : {});
    if (status === 404) return null;
    if (status !== 200 || body?.ref !== `refs/heads/${branch}` || body.object?.type !== "commit" || !isSha(String(body.object?.sha))) throw new RemoteError("incomplete", "GitHub gave a branch that could not be read");
    return body.object.sha;
  }

  private async rawCommit(slug: string, sha: string, signal?: AbortSignal): Promise<{ facts: CommitFacts; tree: string }> {
    const body = await this.get(`${this.at(slug)}/git/commits/${sha}`, signal);
    if (body.sha !== sha || !isSha(String(body.tree?.sha)) || !Array.isArray(body.parents)) throw new RemoteError("incomplete", "GitHub gave a commit that could not be read");
    return { facts: { sha, parents: body.parents.map((p: any) => String(p.sha)), message: String(body.message ?? "") }, tree: body.tree.sha };
  }

  async commit(slug: string, sha: string): Promise<CommitFacts> {
    return (await this.rawCommit(slug, sha)).facts;
  }

  async tree(slug: string, sha: string, signal?: AbortSignal): Promise<Map<string, TreeEntry>> {
    const { tree } = await this.rawCommit(slug, sha, signal);
    const body = await this.get(`${this.at(slug)}/git/trees/${tree}?recursive=1`, signal);
    if (body.truncated !== false || !Array.isArray(body.tree)) throw new RemoteError("incomplete", "the repository has too many files for its list to be read whole");
    return new Map(body.tree.map((e: any) => [String(e.path), { path: String(e.path), mode: String(e.mode), type: e.type, oid: String(e.sha), size: Number(e.size ?? 0) }]));
  }

  async blob(slug: string, oid: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    const body = await this.get(`${this.at(slug)}/git/blobs/${oid}`, signal);
    if (body.encoding !== "base64" || typeof body.content !== "string" || Number(body.size) > maxBytes) throw new RemoteError("incomplete", "the file is too large to be read here");
    return Buffer.from(body.content, "base64");
  }

  async contains(slug: string, branch: string, sha: string): Promise<boolean> {
    const { status, body } = await this.send(`${this.at(slug)}/compare/${sha}...${ref(branch)}?per_page=1`);
    if (status === 404) return false;
    if (status !== 200 || typeof body?.status !== "string") throw new RemoteError("incomplete", "GitHub could not compare the branch");
    return body.status === "ahead" || body.status === "identical";
  }

  async openPulls(slug: string, base: string): Promise<Pull[]> {
    return (await this.pages(`${this.at(slug)}/pulls?state=open&base=${encodeURIComponent(base)}`)).map(toPull);
  }

  async pull(slug: string, number: number): Promise<Pull> {
    return toPull(await this.get(`${this.at(slug)}/pulls/${number}`));
  }

  async pullsOf(slug: string, branch: string): Promise<Pull[]> {
    const all = (await this.pages(`${this.at(slug)}/pulls?state=all&head=${encodeURIComponent(`${slug.split("/")[0]}:${branch}`)}`)).map(toPull);
    return all.filter((p) => p.branch === branch && p.headRepo === slug);
  }

  private async rules(slug: string, branch: string): Promise<string[]> {
    return (await this.pages(`${this.at(slug)}/rules/branches/${ref(branch)}`)).map((r) => String(r.type));
  }

  async direct(slug: string, branch: string): Promise<{ state: "allowed" | "blocked" | "unknown"; why: string }> {
    const body = await this.get(`${this.at(slug)}/branches/${ref(branch)}`);
    const rules = await this.rules(slug, branch);
    if (typeof body.protected !== "boolean") return { state: "unknown", why: "whether the branch is protected could not be read" };
    // A protected branch's own settings can only be read by an administrator, so what they ask for is not guessed at.
    if (body.protected || rules.some((type) => !HARMLESS.has(type))) return { state: "blocked", why: "the branch is protected" };
    return { state: "allowed", why: "" };
  }

  async checks(slug: string, sha: string): Promise<Checks> {
    const states: ("passed" | "failed" | "pending")[] = [];
    let whole = true;
    const add = async (path: string, pick: (body: any) => unknown, read: (one: any) => "passed" | "failed" | "pending" | undefined) => {
      try {
        for (const one of await this.pages(path, pick)) {
          const state = read(one);
          if (state === undefined) whole = false;
          else states.push(state);
        }
      } catch (error) {
        if (error instanceof RemoteError && error.kind === "throttled") throw error;
        whole = false;
      }
    };
    // Both are asked of this very commit; one that names another is not about it.
    await add(`${this.at(slug)}/commits/${sha}/check-runs`, (b) => b?.check_runs, (r) => (r?.head_sha === sha && typeof r.status === "string" ? runState(r) : undefined));
    await add(`${this.at(slug)}/commits/${sha}/status`, (b) => (b?.sha === sha ? b.statuses : undefined), (s) => (typeof s?.state === "string" ? statusState(s) : undefined));
    const failed = states.filter((s) => s === "failed").length;
    return { failed, state: failed > 0 ? "failed" : !whole ? "unknown" : states.includes("pending") ? "pending" : states.length === 0 ? "none" : "passed" };
  }

  async createBranch(slug: string, branch: string, sha: string): Promise<"created" | "exists"> {
    const { status, body } = await this.send(`${this.at(slug)}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha } }, true);
    if (status === 201) return "created";
    if (status === 422 && /already exists/i.test(String(body?.message))) return "exists";
    throw new RemoteError("refused", "GitHub did not let the branch be made");
  }

  async commitOn(slug: string, o: { branch: string; expected: string; headline: string; body: string; files: FileWrite[] }): Promise<string> {
    if (o.files.some((f) => f.mode === "120000")) throw new RemoteError("refused", "a link cannot be written through GitHub's commits");
    const input = {
      branch: { repositoryNameWithOwner: slug, branchName: o.branch },
      expectedHeadOid: o.expected,
      message: { headline: o.headline, body: o.body },
      fileChanges: {
        additions: o.files.filter((f) => f.text !== null).map((f) => ({ path: f.path, contents: Buffer.from(f.text!).toString("base64") })),
        deletions: o.files.filter((f) => f.text === null).map((f) => ({ path: f.path })),
      },
    };
    const { status, body } = await this.send("/graphql", { method: "POST", body: { query: "mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid}}}", variables: { input } } }, true);
    const errors = Array.isArray(body?.errors) ? (body.errors as { type?: string; message?: string }[]) : [];
    if (errors.some((e) => e.type === "STALE_DATA" || /expected branch to point to/i.test(String(e.message)))) throw new RemoteError("stale", "the branch moved");
    const sha = body?.data?.createCommitOnBranch?.commit?.oid;
    if (status === 200 && errors.length === 0 && typeof sha === "string" && isSha(sha)) return sha;
    if (errors.length > 0 || status === 401 || status === 403) throw new RemoteError("refused", "GitHub refused the commit: the branch's rules or the account's access do not allow it");
    throw new RemoteError("ambiguous", "GitHub did not answer clearly");
  }

  async openPull(slug: string, o: { branch: string; base: string; title: string; body: string }): Promise<Pull> {
    const { status, body } = await this.send(`${this.at(slug)}/pulls`, { method: "POST", body: { title: o.title, body: o.body, head: o.branch, base: o.base, maintainer_can_modify: false } }, true);
    if (status === 201) return toPull(body);
    throw new RemoteError(status === 422 && /already exists/i.test(JSON.stringify(body?.errors ?? "")) ? "ambiguous" : "refused", "GitHub did not open the pull request");
  }
}

/** The files that differ between two trees: what a commit really did. */
export function treeDelta(before: ReadonlyMap<string, TreeEntry>, after: ReadonlyMap<string, TreeEntry>): Map<string, TreeEntry | undefined> {
  const out = new Map<string, TreeEntry | undefined>();
  for (const [path, entry] of after) if (entry.type !== "tree" && (before.get(path)?.oid !== entry.oid || before.get(path)?.mode !== entry.mode)) out.set(path, entry);
  for (const [path, entry] of before) if (entry.type !== "tree" && !after.has(path)) out.set(path, undefined);
  return out;
}
