import type net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../../src/ui-api/events.js";
import { registerGithubSuggestRoutes } from "../../src/ui-api/routes/github-suggest.js";
import { UiApi } from "../../src/ui-api/server.js";

let api: UiApi;
let call: (query: string) => Promise<Response>;
let urls: string[];
let answers: (url: URL) => { status: number; body: unknown } | "down";
let token: string;
let clock: number;

beforeEach(async () => {
  urls = [];
  token = "ghp_secret";
  clock = 0;
  answers = () => ({ status: 200, body: { items: [] } });
  const fetchFn = (async (input: string | URL | Request) => {
    urls.push(String(input));
    const answer = answers(new URL(String(input)));
    if (answer === "down") throw new Error("offline");
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  api = new UiApi({ secret: () => "s", bus: new EventBus("b") });
  registerGithubSuggestRoutes(api, { token: () => token, fetchFn, now: () => clock });
  const server = await api.listen(0);
  const port = (server.address() as net.AddressInfo).port;
  call = (query) => fetch(`http://127.0.0.1:${port}/api/v1/github/suggest?${query}`, { headers: { "x-clots-ui-secret": "s" } });
});

afterEach(() => api.close());

const repo = (name: string, stars: number, extra: object = {}) => ({ name, full_name: `octo/${name}`, stargazers_count: stars, private: false, description: null, ...extra });

describe("GET /github/suggest", () => {
  it("offers the accounts whose name matches what is typed", async () => {
    answers = () => ({ status: 200, body: { items: [{ login: "octo", type: "User" }, { login: "octo-labs", type: "Organization" }, { type: "User" }] } });
    expect(await (await call("q=oc")).json()).toEqual({ kind: "owners", items: [{ login: "octo", type: "User" }, { login: "octo-labs", type: "Organization" }] });
    const url = new URL(urls[0]!);
    expect(url.pathname).toBe("/search/users");
    expect(url.searchParams.get("q")).toBe("oc in:login");
  });

  it("offers nothing for no text and asks GitHub nothing", async () => {
    expect(await (await call("q=")).json()).toEqual({ kind: "owners", items: [] });
    expect(urls).toEqual([]);
  });

  it("lists an account's most starred repositories while nothing follows the slash", async () => {
    answers = () => ({ status: 200, body: { items: [repo("big", 90), repo("small", 2, { private: true, description: "Notes" })] } });
    expect(await (await call("owner=octo&q=")).json()).toEqual({
      kind: "repos",
      items: [
        { name: "big", fullName: "octo/big", stars: 90, private: false, description: null },
        { name: "small", fullName: "octo/small", stars: 2, private: true, description: "Notes" },
      ],
    });
    expect(urls).toHaveLength(1);
    const url = new URL(urls[0]!);
    expect(url.searchParams.get("q")).toBe("user:octo");
    expect(url.searchParams.get("sort")).toBe("stars");
  });

  it("adds the repositories named like the text, once, so an account with many still finds the one typed", async () => {
    answers = (url) => ({ status: 200, body: { items: url.searchParams.get("sort") === "stars" ? [repo("big", 90)] : [repo("big", 90), repo("keeper", 1)] } });
    const body = (await (await call("owner=octo&q=kee")).json()) as { items: { name: string }[] };
    expect(body.items.map((r) => r.name)).toEqual(["big", "keeper"]);
    expect(urls.map((u) => new URL(u).searchParams.get("q")).sort()).toEqual(["kee in:name user:octo", "user:octo"]);
  });

  it("answers the same question from what it kept for a minute, then asks again", async () => {
    answers = () => ({ status: 200, body: { items: [repo("big", 90)] } });
    await call("owner=Octo&q=");
    await call("owner=octo&q=");
    expect(urls).toHaveLength(1);
    clock = 61_000;
    await call("owner=octo&q=");
    expect(urls).toHaveLength(2);
  });

  it("refuses text that could add a qualifier to the search", async () => {
    expect((await call("q=a%20user:other")).status).toBe(400);
    expect((await call("owner=octo&q=a%3Ab")).status).toBe(400);
    expect((await call("owner=oc%2Fto&q=")).status).toBe(400);
    expect(urls).toEqual([]);
  });

  it("says why when it cannot search, and keeps no such answer", async () => {
    token = "";
    expect(await (await call("q=oc")).json()).toMatchObject({ kind: "owners", items: [], note: expect.stringContaining("CLOT_GITHUB_TOKEN") });
    token = "ghp_secret";
    answers = () => ({ status: 403, body: { message: "rate limit" } });
    expect(await (await call("owner=octo&q=")).json()).toMatchObject({ kind: "repos", items: [], note: expect.stringContaining("limiting") });
    answers = () => "down";
    const down = JSON.stringify(await (await call("owner=octo&q=x")).json());
    expect(down).toContain("could not be reached");
    expect(down).not.toContain("ghp_secret");
    answers = () => ({ status: 200, body: { items: [repo("big", 90)] } });
    expect(await (await call("owner=octo&q=")).json()).toMatchObject({ items: [{ name: "big" }] });
  });

  it("offers nothing, without a note, for an account that does not exist", async () => {
    answers = () => ({ status: 422, body: { message: "Validation Failed" } });
    expect(await (await call("owner=nobody-here&q=")).json()).toEqual({ kind: "repos", items: [] });
  });
});
