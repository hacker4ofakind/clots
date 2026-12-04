import { describe, expect, it } from "vitest";
import { checkGithubToken } from "../src/onboarding/github-token.js";

/** GitHub's answer to `GET /user`, with the scopes header when one is given; records what token it was sent. */
const github = (status: number, scopes: string | null, sent: string[] = []): typeof fetch =>
  (async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(String((init?.headers as Record<string, string>).authorization));
    return new Response(JSON.stringify(status === 200 ? { login: "clots-dot-dev" } : { message: "no" }), { status, headers: scopes === null ? {} : { "x-oauth-scopes": scopes } });
  }) as typeof fetch;

const check = (token: string, fetchFn: typeof fetch) => checkGithubToken({ token, fetchFn });

describe("checkGithubToken", () => {
  it("takes a classic token with both scopes, trimming what was pasted", async () => {
    const sent: string[] = [];
    expect(await check(" ghp_abc\n", github(200, "gist, repo, workflow", sent))).toEqual({ ok: true, login: "clots-dot-dev" });
    expect(sent).toEqual(["Bearer ghp_abc"]);
  });

  it("does not take public_repo for repo", async () => {
    expect(await check("ghp_abc", github(200, "public_repo, workflow"))).toEqual({ ok: false, kind: "scopes", message: "The token needs the repo and workflow scopes." });
    expect(await check("ghp_abc", github(200, ""))).toMatchObject({ kind: "scopes" });
  });

  it("names a fine-grained token, and an answer with no scopes at all", async () => {
    const fine = { ok: false, kind: "fine-grained", message: "This looks like a fine-grained token. Make a classic one under Tokens (classic)." };
    expect(await check("github_pat_abc", github(200, "repo, workflow"))).toEqual(fine);
    expect(await check("ghp_abc", github(200, null))).toEqual(fine);
  });

  it("says GitHub did not accept a token it refused, or one no header can carry", async () => {
    const rejected = { ok: false, kind: "rejected", message: "GitHub didn't accept this token." };
    expect(await check("ghp_abc", github(401, null))).toEqual(rejected);
    const sent: string[] = [];
    expect(await check("ghp_a bc", github(200, "repo, workflow", sent))).toEqual(rejected);
    expect(await check("", github(200, "repo, workflow", sent))).toEqual(rejected);
    expect(sent).toEqual([]);
  });

  it("says GitHub could not be reached for any other status and for no answer", async () => {
    const unreachable = { ok: false, kind: "unreachable", message: "GitHub could not be reached. Check the internet connection." };
    expect(await check("ghp_abc", github(403, null))).toEqual(unreachable);
    expect(await check("ghp_abc", github(502, null))).toEqual(unreachable);
    expect(
      await check("ghp_abc", (async () => {
        throw new Error("ENOTFOUND");
      }) as typeof fetch),
    ).toEqual(unreachable);
  });
});
