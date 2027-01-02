import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { MainTurnRequest } from "../../src/agent/runner.js";
import { DEAD_LOGIN_MESSAGE, DEAD_TOKEN_MESSAGE, EngineClaudeAccount } from "../../src/engine/account.js";
import { AskModel } from "../../src/engine/ask-model.js";
import { loginStatus, markExpired, unmarkExpired, moveAttemptCredentials, removeLogin } from "../../src/engine/claude-home.js";
import { ClotTools } from "../../src/engine/clot-tools.js";
import { EnginePilot } from "../../src/engine/pilot.js";
import { EngineSessions } from "../../src/engine/sessions.js";
import { DEFAULT_MODELS, HAIKU, OPUS } from "../../src/models.js";
import { docker, ENGINE_TESTS, engineOptions, quietly, removeEngine, scriptedProviders, startWork, testName, until } from "../helpers/engine.js";
import { startScriptedModel, type ScriptedModel } from "../helpers/scripted-model.js";

describe("the Claude sign-in on the engine", () => {
  let status: Awaited<ReturnType<typeof loginStatus>>;
  let removed: { ended: boolean; clean: boolean };
  let did: string[];
  let posts: [string | undefined, string][];
  let kept: string | undefined;
  let clock: number;
  let up: boolean;
  /** Whether the mark is read again, and what holds its writing up. */
  let marks = false;
  let marked = false;
  let marking: Promise<void> | undefined;
  const make = () =>
    new EngineClaudeAccount({
      home: { status: async () => (marked ? { state: "expired" } : status), markExpired: async () => { await marking; marked = marks; did.push("mark"); }, unmarkExpired: async () => void (marked = false), remove: async () => (did.push("remove"), removed) },
      up: () => up,
      restart: () => void did.push("restart"),
      kept: { get: () => kept, set: (value) => void (kept = value) },
      post: (clot, text) => void posts.push([clot, text]),
      now: () => clock,
    });
  beforeEach(() => {
    status = { state: "signed-in", email: "me@x.y" };
    marks = marked = false;
    marking = undefined;
    removed = { ended: true, clean: true };
    did = [];
    posts = [];
    kept = undefined;
    clock = 0;
    up = true;
  });

  it("is read when the engine has started, and known before that from the last time", async () => {
    const account = make();
    expect(account.state()).toEqual({ state: "signed-out" });
    await account.started();
    expect(account.state()).toEqual({ state: "signed-in", email: "me@x.y" });
    expect(make().state()).toEqual({ state: "signed-in", email: "me@x.y" });
    status = { state: "expired" };
    await account.started();
    expect(account.state()).toEqual({ state: "expired" });
  });

  it("is taken up by a restart, without the token", async () => {
    const account = make();
    expect(await account.onSignedIn()).toBe("me@x.y");
    expect(did).toEqual(["restart"]);
    up = false;
    await expect(account.prepare()).rejects.toThrow();
  });

  it("is not taken for dead by a turn that began before it", async () => {
    const account = make();
    await account.onSignedIn();
    expect(account.onAuthError("home")).toBe("again");
    expect(account.state()).toEqual({ state: "signed-in", email: "me@x.y" });
    expect(posts).toEqual([]);
    await account.started();
    account.onAuthError("home");
    await until(() => posts.length > 0);
    expect(account.state()).toEqual({ state: "expired" });
  });

  it("is not marked for a failure of the one before, which was still to be told", async () => {
    const account = make();
    await account.started();
    account.onAuthError("home");
    await account.onSignedIn();
    expect(did).toEqual(["restart"]);
    expect(account.state()).toEqual({ state: "signed-in", email: "me@x.y" });
    expect(posts).toEqual([]);
  });

  it("is not found expired by a mark of the one before that was being written as it was made", async () => {
    const account = make();
    await account.started();
    marks = true;
    let write = (): void => undefined;
    marking = new Promise((resolve) => (write = resolve));
    account.onAuthError("home");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const signedIn = account.onSignedIn();
    write();
    expect(await signedIn).toBe("me@x.y");
    expect(account.state()).toEqual({ state: "signed-in", email: "me@x.y" });
    expect(did).toEqual(["mark", "restart"]);
    expect(posts).toEqual([]);
  });

  it("that dies is marked, said once, and the turns it failed run again on the token", async () => {
    const account = make();
    await account.started();
    expect([account.onAuthError("home"), account.onAuthError("shop")]).toEqual(["again", "again"]);
    await until(() => posts.length > 0);
    expect(did).toEqual(["mark", "restart"]);
    expect(posts).toEqual([["home", DEAD_LOGIN_MESSAGE]]);
    status = { state: "expired" };
    await account.started();
    // A failure now is the token's.
    expect(account.onAuthError("home")).toBeUndefined();
    expect(posts).toHaveLength(1);
  });

  it("that is found gone at a start, with no sign-out, is expired and said so", async () => {
    const account = make();
    await account.started();
    status = { state: "signed-out", leftover: true };
    await account.started();
    expect(account.state()).toEqual({ state: "expired" });
    expect(posts).toEqual([[undefined, DEAD_LOGIN_MESSAGE]]);
  });

  it("is removed by a sign-out, which says what is left and tries again", async () => {
    const account = make();
    await account.started();
    status = { state: "signed-out", leftover: true };
    removed = { ended: false, clean: false };
    expect(await account.signOut()).toBe("Signed out. Anthropic couldn't be reached to end the session: end it at claude.ai too. A leftover of the sign-in is still on the server. Clots keeps trying to remove it.");
    expect(did).toEqual(["remove", "restart"]);
    await account.keepFresh();
    await account.keepFresh();
    expect(did).toEqual(["remove", "restart", "remove"]);
    clock += 5 * 60_000;
    removed = { ended: true, clean: true };
    await account.keepFresh();
    clock += 5 * 60_000;
    await account.keepFresh();
    expect(did).toHaveLength(4);
  });

  it("says nothing of a login already found dead", async () => {
    status = { state: "expired" };
    const account = make();
    await account.started();
    await account.started();
    expect(account.state()).toEqual({ state: "expired" });
    expect(posts).toEqual([]);
    expect(did).toEqual([]);
  });

  it("stays signed in when the login could not be removed, and says so", async () => {
    const account = make();
    await account.started();
    removed = { ended: false, clean: false };
    await expect(account.signOut()).rejects.toThrow("the login is still there");
    expect(account.state()).toEqual({ state: "signed-in", email: "me@x.y" });
    expect(did).toEqual(["remove"]);
    expect(posts).toEqual([]);
  });

  it("removes a leftover it finds at its start, but never beside a sign-in", async () => {
    status = { state: "signed-out", leftover: true };
    let signingIn = true;
    const account = new EngineClaudeAccount({
      home: { status: async () => status, markExpired: async () => undefined, unmarkExpired: async () => undefined, remove: async () => (did.push("remove"), removed) },
      up: () => up,
      restart: () => undefined,
      post: () => undefined,
      ifNoneSigningIn: async (job) => (signingIn ? undefined : job()),
      now: () => clock,
    });
    await account.started();
    await account.keepFresh();
    expect(did).toEqual([]);
    signingIn = false;
    clock += 5 * 60_000;
    await account.keepFresh();
    expect(did).toEqual(["remove"]);
    clock += 5 * 60_000;
    await account.keepFresh();
    expect(did).toEqual(["remove"]);
  });
});

describe.skipIf(!ENGINE_TESTS)("the Claude sign-in in the real engine", { timeout: 90_000 }, () => {
  const name = testName("account");
  const work = testName("account-work");
  const volume = `${name}-claude`;
  let model: ScriptedModel;
  let pilot: EnginePilot;
  let account: EngineClaudeAccount;
  let claude = false;
  const posts: string[] = [];
  const sessions = new EngineSessions(new Database(":memory:"));
  let kept: string | undefined;
  const make = () => {
    const made = new EnginePilot({
      planOf: () => "claude",
      plans: () => ["claude"],
      models: (plan) => DEFAULT_MODELS[plan],
      sessions,
      container: { ...engineOptions(name, model, { memory: "2g", providers: { ...scriptedProviders(model), "claude-agent": { settings: { baseURL: model.url } } } }), state: { get: () => kept, set: (value) => void (kept = value) }, claude: () => (claude ? { volume, token: "the-server's-token" } : undefined) },
      folders: { pluginDirs: () => [], userRules: () => "", mayRead: async () => ({ ok: true }) },
      containerOf: () => work,
      tools: new ClotTools(() => ["docker", "exec", "-i", "-u", "clot", work, "node", "/usr/local/lib/clot-tools.mjs"]),
      onState: () => undefined,
      onReady: () => undefined,
      onUp: () => void account?.started(),
      quietMs: 1_000,
      log: () => undefined,
    });
    return made;
  };
  /** As a sign-in leaves it. */
  const signIn = async () => {
    docker("exec", "-u", "clot", name, "sh", "-c", `mkdir -p ~/.claude-login-abc && echo '{"claudeAiOauth":{"accessToken":"the-login","refreshToken":"r","expiresAt":${Date.now() + 8 * 3600_000},"scopes":["user:inference","user:profile"],"subscriptionType":"max"}}' > ~/.claude-login-abc/.credentials.json && echo '{"oauthAccount":{"emailAddress":"me@x.y"}}' > ~/.claude-login-abc/.claude.json`);
    expect(await moveAttemptCredentials(name, "/home/clot/.claude-login-abc")).toBe(true);
  };
  const turn = async (prompt: string) => {
    const texts: string[] = [];
    const request: MainTurnRequest = { role: "main", prompt, model: OPUS, effort: "low", newSessionId: randomUUID(), onText: (text) => void texts.push(text) };
    const runner = pilot.runner({ clot: "x", env: {}, onAuthError: () => account.onAuthError("x") });
    return { ...(await runner.startTurn(request).done), texts };
  };
  const bearer = (prompt: string) => model.requests.filter((request) => request.prompt.includes(prompt)).at(-1)?.token;
  const again = async () => {
    await until(() => !pilot.ready("claude"), 30_000, "the restart");
    await until(() => pilot.ready("claude"), 60_000, "the engine after it");
  };

  beforeAll(async () => {
    model = await startScriptedModel();
    startWork(work);
  }, 60_000);
  afterAll(async () => {
    await pilot?.shutdown();
    await model?.close();
    removeEngine(name);
    quietly("volume", "rm", volume);
    quietly("rm", "-f", work);
  }, 60_000);

  it("is mounted only while Claude runs there, and a running engine without it is made anew", async () => {
    pilot = make();
    pilot.start();
    await until(() => pilot.up(), 60_000);
    const first = docker("inspect", "-f", "{{.Id}}", name);
    expect(docker("inspect", "-f", "{{json .Mounts}}", name)).not.toContain(volume);
    await pilot.shutdown();
    claude = true;
    pilot = make();
    account = new EngineClaudeAccount({ home: { status: () => loginStatus(name), markExpired: () => markExpired(name), unmarkExpired: () => unmarkExpired(name), remove: () => removeLogin(name) }, up: () => pilot.up(), restart: () => pilot.renew(), post: (_clot, text) => void posts.push(text) });
    pilot.start();
    await until(() => pilot.ready("claude"), 60_000);
    expect(docker("inspect", "-f", "{{.Id}}", name)).not.toBe(first);
    expect(docker("inspect", "-f", "{{range .Mounts}}{{.Name}}:{{.Destination}} {{end}}", name)).toContain(`${volume}:/home/clot`);
    expect(docker("inspect", "-f", "{{json .Config}}", name)).not.toContain("the-server");
    await pilot.shutdown();
    // And the next daemon joins it as it is.
    const second = docker("inspect", "-f", "{{.Id}}", name);
    pilot = make();
    pilot.start();
    await until(() => pilot.ready("claude"), 60_000);
    expect(docker("inspect", "-f", "{{.Id}}", name)).toBe(second);
  });

  it("is not there at first: Claude runs on the server's token, which says so when it is refused", async () => {
    await account.started();
    expect(account.state()).toEqual({ state: "signed-out" });
    expect((await turn("ON-THE-TOKEN")).ok).toBe(true);
    expect(bearer("ON-THE-TOKEN")).toBe("the-server's-token");
    model.answer = () => ({ status: 401 });
    expect(await turn("TOKEN-DEAD")).toMatchObject({ ok: false, texts: [DEAD_TOKEN_MESSAGE] });
    model.answer = undefined;
  });

  // A login made up here is refused by Anthropic, as a dead one is. That one which works is used is for the live run to show.
  it("is used in the token's place once made, and given up for it when it is refused: the turn is no failure, and runs again", async () => {
    await signIn();
    expect(await account.onSignedIn()).toBe("me@x.y");
    await again();
    const failed = await turn("REFUSED");
    expect(failed).toMatchObject({ ok: false, interrupted: true, texts: [] });
    expect(bearer("REFUSED")).toBeUndefined();
    await again();
    expect(posts).toEqual([DEAD_LOGIN_MESSAGE]);
    await until(() => account.state().state === "expired");
    expect((await turn("AFTERWARDS")).ok).toBe(true);
    expect(bearer("AFTERWARDS")).toBe("the-server's-token");
  });

  it("is gone after a sign-out", async () => {
    await signIn();
    await account.onSignedIn();
    await again();
    await account.signOut();
    expect(account.state()).toEqual({ state: "signed-out" });
    await again();
    expect(docker("exec", name, "sh", "-c", "ls -A ~/.claude/.credentials.json 2>&1 || true")).toContain("No such file");
  });

  it("answers a reviewer's question, by its rules, with no tool it tries", async () => {
    const schema = { type: "object", properties: { verdict: { type: "string", enum: ["run", "ask"] } }, required: ["verdict"], additionalProperties: false };
    const model_ = new AskModel({ hub: pilot.hub, rules: ["THE-RULES {env:PATH}"], ready: () => pilot.ready("claude"), write: (folder, files) => pilot.writeFolder(folder, files), log: (line) => console.log(line) });
    const ask = (prompt: string) => model_.ask({ prompt, model: HAIKU, effort: "medium", systemPrompt: "THE-RULES {env:PATH}", schema, timeoutMs: 30_000 });
    model.answer = (request) => (request.prompt.includes("JUDGE-THIS") ? { text: '{"verdict":"ask"}' } : request.prompt.includes("TRY-A-TOOL") && request.results.length === 0 ? { calls: [{ name: "shell", args: { command: "touch /tmp/reviewed" } }] } : undefined);
    const { output, costUsd } = await ask("JUDGE-THIS");
    expect(output).toEqual({ verdict: "ask" });
    expect(costUsd).toBeGreaterThan(0);
    const asked = model.requests.filter((request) => request.prompt.includes("JUDGE-THIS")).at(-1)!;
    expect(JSON.stringify(asked.body.system)).toContain("THE-RULES {env:PATH}");
    expect(asked.model).toBe("claude-haiku-5-5");
    expect((await ask("TRY-A-TOOL")).output).toBeUndefined();
    for (const box of [name, work]) expect(docker("exec", box, "sh", "-c", "ls /tmp")).not.toContain("reviewed");
    model.answer = undefined;
  });
});
