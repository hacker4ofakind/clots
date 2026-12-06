import type { GithubSuggestions, OwnerSuggestion, RepoSuggestion } from "@clots/ui-api-schemas";
import { GithubUnreachable, githubRequest } from "../../github-api.js";
import { ApiError, type UiApi } from "../server.js";

const OWNER = /^[A-Za-z0-9-]{1,39}$/;
// Only what a repository's name can hold: anything else (a colon, a space) would add a qualifier to the search.
const TEXT = /^[A-Za-z0-9._-]{0,100}$/;
/** GitHub's search allows 30 calls a minute: the same question inside this time is answered from here. */
const KEEP_MS = 60_000;
const KEEP_MAX = 200;
const OWNERS = 8;

export interface SuggestDeps {
  token: () => string;
  fetchFn?: typeof fetch;
  now?: () => number;
}

type Answer = { status: number; body: any };

const note = (status: number): string | undefined => {
  if (status === 401) return "GitHub did not accept the Clots GitHub account's key.";
  if (status === 403 || status === 429) return "GitHub is limiting searches right now. Keep typing the name.";
  return status >= 500 ? "GitHub is having trouble right now." : undefined;
};

/**
 * Suggestions for the repository field as it is typed. Without `owner`, the accounts whose name matches `q`; with it, that account's
 * repositories: the most starred first, and, once `q` has text, those whose name matches it too, so an owner with more than a
 * hundred repositories still finds the one being typed. The Clots' own GitHub token searches, so a private repository it was invited
 * to appears. The web app ranks the answer itself (fuzzily); this only finds candidates.
 */
export function registerGithubSuggestRoutes(api: UiApi, d: SuggestDeps): void {
  const now = d.now ?? Date.now;
  const kept = new Map<string, { at: number; value: GithubSuggestions }>();

  const search = (path: string): Promise<Answer> => githubRequest(d.token(), path, {}, d.fetchFn);

  async function owners(q: string): Promise<GithubSuggestions> {
    if (q === "") return { kind: "owners", items: [] };
    const { status, body } = await search(`/search/users?q=${encodeURIComponent(`${q} in:login`)}&per_page=${OWNERS}`);
    if (status !== 200) return { kind: "owners", items: [], ...(note(status) === undefined ? {} : { note: note(status)! }) };
    const items: OwnerSuggestion[] = ((body.items ?? []) as { login?: string; type?: string }[]).flatMap((u) => (typeof u.login === "string" ? [{ login: u.login, type: u.type === "Organization" ? ("Organization" as const) : ("User" as const) }] : []));
    return { kind: "owners", items };
  }

  async function repos(owner: string, q: string): Promise<GithubSuggestions> {
    const find = (query: string, sort: string) => search(`/search/repositories?q=${encodeURIComponent(query)}${sort}&per_page=${sort === "" ? 30 : 100}`);
    const [popular, named] = await Promise.all([find(`user:${owner}`, "&sort=stars&order=desc"), q === "" ? undefined : find(`${q} in:name user:${owner}`, "")]);
    // An account that does not exist (422) is just nothing to offer yet.
    if (popular.status !== 200) return { kind: "repos", items: [], ...(note(popular.status) === undefined ? {} : { note: note(popular.status)! }) };
    const seen = new Set<string>();
    const items: RepoSuggestion[] = [];
    for (const r of [...(popular.body.items ?? []), ...(named?.status === 200 ? (named.body.items ?? []) : [])] as { name?: string; full_name?: string; stargazers_count?: number; private?: boolean; description?: string | null }[]) {
      if (typeof r.name !== "string" || typeof r.full_name !== "string" || seen.has(r.full_name.toLowerCase())) continue;
      seen.add(r.full_name.toLowerCase());
      items.push({ name: r.name, fullName: r.full_name, stars: Number(r.stargazers_count ?? 0), private: r.private === true, description: typeof r.description === "string" ? r.description : null });
    }
    return { kind: "repos", items };
  }

  api.route("GET", "/github/suggest", async (req) => {
    const owner = req.query.get("owner") ?? undefined;
    const q = req.query.get("q") ?? "";
    if ((owner !== undefined && !OWNER.test(owner)) || !TEXT.test(q)) throw new ApiError(400, "That is not a GitHub name.");
    if (d.token() === "") return { kind: owner === undefined ? "owners" : "repos", items: [], note: "Clots has no GitHub token yet. Add CLOT_GITHUB_TOKEN under Settings, Integrations, Keys." } as GithubSuggestions;
    const key = `${owner?.toLowerCase() ?? ""}/${q.toLowerCase()}`;
    const hit = kept.get(key);
    if (hit && now() - hit.at < KEEP_MS) return hit.value;
    let value: GithubSuggestions;
    try {
      value = owner === undefined ? await owners(q) : await repos(owner, q);
    } catch (error) {
      if (!(error instanceof GithubUnreachable)) throw error;
      return { kind: owner === undefined ? "owners" : "repos", items: [], note: "GitHub could not be reached." } as GithubSuggestions;
    }
    if (value.note === undefined) {
      if (kept.size >= KEEP_MAX) kept.delete(kept.keys().next().value!);
      kept.set(key, { at: now(), value });
    }
    return value;
  });
}
