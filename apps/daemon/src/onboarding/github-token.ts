import { githubRequest, GithubUnreachable } from "../github-api.js";
import { GITHUB_UNREACHABLE } from "./script.js";

/** The scopes the Clots' classic token needs: pushing branches and opening pull requests, workflow files included. */
const NEEDED = ["repo", "workflow"];

const REJECTED = "GitHub didn't accept this token.";
const SCOPES = "The token needs the repo and workflow scopes.";
const FINE_GRAINED = "This looks like a fine-grained token. Make a classic one under Tokens (classic).";

export type TokenCheck = { ok: true; login: string } | { ok: false; kind: "rejected" | "scopes" | "fine-grained" | "unreachable"; message: string };

const refused = (kind: Exclude<TokenCheck, { ok: true }>["kind"], message: string): TokenCheck => ({ ok: false, kind, message });

/** Whether a token reads a GitHub account and has the scopes the Clots need. */
export async function checkGithubToken(o: { token: string; fetchFn?: typeof fetch }): Promise<TokenCheck> {
  const token = o.token.trim();
  // A character no header can carry would fail as if GitHub were away.
  if (!/^[\x21-\x7e]+$/.test(token)) return refused("rejected", REJECTED);
  let answer: Awaited<ReturnType<typeof githubRequest>>;
  try {
    answer = await githubRequest(token, "/user", {}, o.fetchFn);
  } catch (error) {
    if (error instanceof GithubUnreachable) return refused("unreachable", GITHUB_UNREACHABLE);
    throw error;
  }
  if (answer.status === 401) return refused("rejected", REJECTED);
  const login: unknown = answer.body?.login;
  if (answer.status !== 200 || typeof login !== "string") return refused("unreachable", GITHUB_UNREACHABLE);
  // A classic token's scopes come with every answer; a fine-grained token has none to name.
  const header = answer.headers.get("x-oauth-scopes");
  if (token.startsWith("github_pat_") || header === null) return refused("fine-grained", FINE_GRAINED);
  // Each scope by its whole name: `public_repo` is not `repo`.
  const scopes = header.split(",").map((scope) => scope.trim());
  return NEEDED.every((scope) => scopes.includes(scope)) ? { ok: true, login } : refused("scopes", SCOPES);
}
