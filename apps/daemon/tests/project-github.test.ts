import { describe, expect, it } from "vitest";
import { GithubRemote, RemoteError, treeDelta } from "../src/improvements/project/github.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const T = "c".repeat(40);

type Answer = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

/** GitHub at the level of HTTP: answers by method and path, and keeps what was sent. */
function http(answers: Record<string, Answer | ((body: any) => Answer)>) {
  const sent: { key: string; init: RequestInit; body?: any }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const key = `${init.method ?? "GET"} ${url.replace("https://api.github.com", "")}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ key, init, body });
    const found = answers[key];
    const answer = typeof found === "function" ? found(body) : found;
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer?.body ?? {}), { status: answer?.status ?? 404, headers: answer?.headers });
  }) as unknown as typeof fetch;
  return { sent, remote: new GithubRemote({ token: () => "secret-token", fetchFn, now: () => 1_000_000 }) };
}
const kind = async (run: Promise<unknown>) => run.then(() => "ok", (error) => (error instanceof RemoteError ? error.kind : String(error)));
const COMMIT = { branch: "clots/x", expected: A, headline: "Update CLAUDE.md", body: "marker", files: [{ path: "CLAUDE.md", mode: "100644" as const, text: "é\n" }, { path: "docs/a.md", mode: null, text: null }] };

describe("GitHub, for project changes", () => {
  it("commits on the head it expects, and tells a moved branch, a refusal and a lost answer apart", async () => {
    const ok = http({ "POST /graphql": { status: 200, body: { data: { createCommitOnBranch: { commit: { oid: B } } } } } });
    expect(await ok.remote.commitOn("o/r", COMMIT)).toBe(B);
    expect(ok.sent[0]!.body.variables.input).toEqual({
      branch: { repositoryNameWithOwner: "o/r", branchName: "clots/x" },
      expectedHeadOid: A,
      message: { headline: "Update CLAUDE.md", body: "marker" },
      fileChanges: { additions: [{ path: "CLAUDE.md", contents: Buffer.from("é\n").toString("base64") }], deletions: [{ path: "docs/a.md" }] },
    });
    expect(ok.sent[0]!.init.redirect).toBe("manual");
    const answer = (a: Answer) => kind(http({ "POST /graphql": a }).remote.commitOn("o/r", COMMIT));
    expect(await answer({ status: 200, body: { data: { createCommitOnBranch: null }, errors: [{ type: "STALE_DATA", message: "Expected branch to point to" }] } })).toBe("stale");
    expect(await answer({ status: 200, body: { errors: [{ type: "FORBIDDEN", message: "protected" }] } })).toBe("refused");
    expect(await answer({ status: 200, body: {} })).toBe("ambiguous");
    expect(await answer({ status: 502 })).toBe("ambiguous");
    expect(await answer(new Error("socket hang up"))).toBe("ambiguous");
    expect(await kind(http({}).remote.commitOn("o/r", { ...COMMIT, files: [{ path: ".agents/skills/x", mode: "120000", text: "y" }] }))).toBe("refused");
  });

  it("never follows a redirect with the token, and never says what it was", async () => {
    const { remote, sent } = http({ "GET /repos/o/r": { status: 301, headers: { location: "https://evil.example/" } }, "GET /user": { status: 200, body: { id: 7, login: "c" } } });
    const error = (await remote.repo("o/r").catch((e) => e)) as RemoteError;
    expect(error.kind).toBe("moved");
    expect(error.message).not.toMatch(/secret-token|evil/);
    expect(sent.every((s) => s.key.startsWith("GET /"))).toBe(true);
    const lost = (await http({ "GET /repos/o/r": new Error("bad secret-token") , "GET /user": { status: 200 } }).remote.repo("o/r").catch((e) => e)) as RemoteError;
    expect(lost.message).not.toContain("secret-token");
  });

  it("makes a branch only where there is none", async () => {
    const made = http({ "POST /repos/o/r/git/refs": { status: 201 } });
    expect(await made.remote.createBranch("o/r", "clots/x", A)).toBe("created");
    expect(made.sent[0]!.body).toEqual({ ref: "refs/heads/clots/x", sha: A });
    expect(await http({ "POST /repos/o/r/git/refs": { status: 422, body: { message: "Reference already exists" } } }).remote.createBranch("o/r", "clots/x", A)).toBe("exists");
    expect(await kind(http({ "POST /repos/o/r/git/refs": { status: 403 } }).remote.createBranch("o/r", "clots/x", A))).toBe("refused");
    expect(await kind(http({ "POST /repos/o/r/git/refs": { status: 403, headers: { "retry-after": "30" } } }).remote.createBranch("o/r", "clots/x", A))).toBe("throttled");
  });

  it("reads every page of the open pull requests, or says it could not", async () => {
    const pr = (n: number) => ({ number: n, title: "t", state: "open", html_url: "https://evil.example", head: { ref: "b", sha: A, repo: { full_name: "O/R" } }, base: { ref: "main", repo: { full_name: "o/r" } } });
    const page = (n: number) => `GET /repos/o/r/pulls?state=open&base=main&per_page=100&page=${n}`;
    const full = Array.from({ length: 100 }, (_, i) => pr(i + 1));
    const both = http({ [page(1)]: { status: 200, body: full }, [page(2)]: { status: 200, body: [pr(101)] } });
    const pulls = await both.remote.openPulls("o/r", "main");
    expect(pulls).toHaveLength(101);
    expect(pulls[100]).toMatchObject({ number: 101, url: "https://github.com/o/r/pull/101", headRepo: "o/r" });
    expect(await kind(http({ [page(1)]: { status: 200, body: full }, [page(2)]: { status: 500 } }).remote.openPulls("o/r", "main"))).toBe("unreachable");
    expect(await kind(http({ [page(1)]: { status: 200, body: { message: "no list" } } }).remote.openPulls("o/r", "main"))).toBe("incomplete");
  });

  it("reads a tree with its modes, and refuses one cut short", async () => {
    const answers = (truncated: boolean) => ({
      [`GET /repos/o/r/git/commits/${A}`]: { status: 200, body: { sha: A, tree: { sha: T }, parents: [{ sha: B }], message: "m" } },
      [`GET /repos/o/r/git/trees/${T}?recursive=1`]: { status: 200, body: { truncated, tree: [{ path: "CLAUDE.md", mode: "100644", type: "blob", sha: B, size: 3 }, { path: "l", mode: "120000", type: "blob", sha: T, size: 1 }] } },
    });
    const tree = await http(answers(false)).remote.tree("o/r", A);
    expect([...tree.values()].map((e) => [e.path, e.mode])).toEqual([["CLAUDE.md", "100644"], ["l", "120000"]]);
    expect(await kind(http(answers(true)).remote.tree("o/r", A))).toBe("incomplete");
    expect([...treeDelta(tree, new Map([["CLAUDE.md", { ...tree.get("CLAUDE.md")!, mode: "100755" }]])).keys()]).toEqual(["CLAUDE.md", "l"]);
  });

  it("holds direct commits to the branch's protection, and to every rule on it", async () => {
    const rules = (list: unknown[]) => ({ "GET /repos/o/r/rules/branches/main?per_page=100&page=1": { status: 200, body: list } });
    const direct = async (isProtected: unknown, list: unknown[]) => (await http({ "GET /repos/o/r/branches/main": { status: 200, body: { protected: isProtected } }, ...rules(list) }).remote.direct("o/r", "main")).state;
    expect(await direct(false, [{ type: "deletion" }])).toBe("allowed");
    expect(await direct(false, [{ type: "pull_request" }])).toBe("blocked");
    expect(await direct(true, [])).toBe("blocked");
    expect(await direct(undefined, [])).toBe("unknown");
  });

  it("counts the checks of one commit, and calls what it could not read unknown", async () => {
    const runs = (p: number) => `GET /repos/o/r/commits/${A}/check-runs?per_page=100&page=${p}`;
    const status = `GET /repos/o/r/commits/${A}/status?per_page=100&page=1`;
    const run = (over: object = {}) => ({ head_sha: A, status: "completed", conclusion: "success", ...over });
    const state = async (one: Answer, two: Answer = { status: 200, body: { sha: A, statuses: [] } }, more: Answer = { status: 200, body: { check_runs: [] } }) => (await http({ [runs(1)]: one, [runs(2)]: more, [status]: two }).remote.checks("o/r", A)).state;
    const list = (...check_runs: unknown[]): Answer => ({ status: 200, body: { check_runs } });
    expect(await state(list(run()))).toBe("passed");
    expect(await state(list())).toBe("none");
    expect(await state(list(run({ status: "queued" })))).toBe("pending");
    expect(await state(list(run()), { status: 500 })).toBe("unknown");
    expect(await state(list(run({ head_sha: B })))).toBe("unknown");
    expect(await state(list(run()), { status: 200, body: { sha: B, statuses: [] } })).toBe("unknown");
    expect(await state(list(run({ conclusion: "failure" })), { status: 500 })).toBe("failed");
    expect(await state(list(...Array.from({ length: 100 }, () => run())), undefined, list(run({ conclusion: "failure" })))).toBe("failed");
  });

  it("opens a pull request by its branch alone and reads back what it opened", async () => {
    const body = { number: 4, state: "open", title: "t", head: { ref: "clots/x", sha: B, repo: { full_name: "o/r" } }, base: { ref: "main", repo: { full_name: "o/r" } } };
    const { remote, sent } = http({ "POST /repos/o/r/pulls": { status: 201, body } });
    expect(await remote.openPull("o/r", { branch: "clots/x", base: "main", title: "t", body: "b" })).toMatchObject({ number: 4, headSha: B, base: "main" });
    expect(sent[0]!.body).toEqual({ title: "t", body: "b", head: "clots/x", base: "main", maintainer_can_modify: false });
    expect(await kind(http({ "POST /repos/o/r/pulls": { status: 422, body: { errors: [{ message: "A pull request already exists for o:clots/x." }] } } }).remote.openPull("o/r", { branch: "clots/x", base: "main", title: "t", body: "b" }))).toBe("ambiguous");
  });
});
