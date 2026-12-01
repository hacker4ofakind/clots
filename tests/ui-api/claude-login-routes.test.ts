import type net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeLoginStatusSchema } from "@clots/ui-api-schemas";
import { EventBus } from "../../src/ui-api/events.js";
import { registerClaudeLoginRoutes } from "../../src/ui-api/routes/claude-login.js";
import { UiApi } from "../../src/ui-api/server.js";
import type { ClaudeAccountState } from "../../src/agent/claude-account.js";
import type { LoginAttempt } from "../../src/agent/claude-login.js";

let api: UiApi;
let call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
const attempts: Record<string, LoginAttempt | null> = {};
const accountOf: Record<string, ClaudeAccountState> = {};
const started: [string, string][] = [];
const codes: [string, string, string][] = [];
const cancels: [string, string][] = [];
let ready: Set<string>;
const NAMES = ["Home", "Test", "Stopped"];
const WAITING: LoginAttempt = { id: "a1", state: "waiting", url: "https://claude.ai/oauth/authorize?z-1" };

beforeEach(async () => {
  for (const n of NAMES) {
    attempts[n] = null;
    accountOf[n] = { state: "signed-out" };
  }
  started.length = codes.length = cancels.length = 0;
  ready = new Set(["Home", "Test"]);
  api = new UiApi({ secret: () => "s", bus: new EventBus("b") });
  registerClaudeLoginRoutes(api, {
    names: () => NAMES,
    ready: (c) => ready.has(c),
    containerOf: (c) => `clot-${c.toLowerCase()}`,
    login: {
      attempt: (c) => attempts[c] ?? null,
      start: (c, container) => {
        started.push([c, container]);
        return (attempts[c] ??= { id: "a1", state: "starting" });
      },
      submitCode: (c, id, code) => {
        codes.push([c, id, code]);
        const current = attempts[c];
        if (current?.id === id && current.state === "waiting") attempts[c] = { id, state: "checking" };
        return attempts[c]!;
      },
      cancel: (c, id) => {
        cancels.push([c, id]);
        if (attempts[c]?.id === id) attempts[c] = null;
      },
    },
    accounts: { account: async (c) => accountOf[c]! },
  });
  const server = await api.listen(0);
  const port = (server.address() as net.AddressInfo).port;
  call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, { method, headers: { "x-clots-ui-secret": "s", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
});
afterEach(() => api.close());

describe("the Claude sign-in routes", () => {
  it("lists every Clot's login for General", async () => {
    accountOf.Test = { state: "signed-in", email: "owner@example.com" };
    accountOf.Home = { state: "expired" };
    const res = await call("GET", "/claude-login");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      clots: [
        { name: "Home", account: { state: "expired" } },
        { name: "Test", account: { state: "signed-in", email: "owner@example.com" } },
        { name: "Stopped", account: { state: "signed-out" } },
      ],
    });
  });

  it("gives one Clot's account and attempt", async () => {
    accountOf.Test = { state: "signed-in", email: "owner@example.com" };
    attempts.Test = WAITING;
    const res = await call("GET", "/claude-login/Test");
    expect(claudeLoginStatusSchema.parse(res.body)).toEqual({ account: { state: "signed-in", email: "owner@example.com" }, attempt: WAITING });
    expect((await call("GET", "/claude-login/Home")).body).toEqual({ account: { state: "signed-out" }, attempt: null });
  });

  it("starts an attempt in the Clot's container, and a second start returns the running one", async () => {
    const first = await call("POST", "/claude-login/Home", {});
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ account: { state: "signed-out" }, attempt: { id: "a1", state: "starting" } });
    const second = await call("POST", "/claude-login/Home", {});
    expect(second.body.attempt.id).toBe("a1");
    expect(started[0]).toEqual(["Home", "clot-home"]);
  });

  it("answers 404 for an unknown Clot on every route", async () => {
    expect((await call("GET", "/claude-login/Nobody")).status).toBe(404);
    expect((await call("POST", "/claude-login/Nobody", {})).status).toBe(404);
    expect((await call("POST", "/claude-login/Nobody/code", { attemptId: "a", code: "x#y" })).status).toBe(404);
    expect((await call("POST", "/claude-login/Nobody/cancel", { attemptId: "a" })).status).toBe(404);
  });

  it("answers 409 naming the Clot when it is not running", async () => {
    const res = await call("POST", "/claude-login/Stopped", {});
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "Stopped isn't running yet." });
    expect(started).toEqual([]);
  });

  it("sends the code to the attempt, trimmed, and answers with the new state", async () => {
    attempts.Test = WAITING;
    const res = await call("POST", "/claude-login/Test/code", { attemptId: "a1", code: "  abc#def  " });
    expect(res.status).toBe(200);
    expect(res.body.attempt).toEqual({ id: "a1", state: "checking" });
    expect(codes).toEqual([["Test", "a1", "abc#def"]]);
  });

  it("changes nothing for a code that names another attempt", async () => {
    attempts.Test = WAITING;
    const res = await call("POST", "/claude-login/Test/code", { attemptId: "old", code: "abc#def" });
    expect(res.status).toBe(200);
    expect(res.body.attempt.state).toBe("waiting");
  });

  it.each([
    [{ attemptId: "a1", code: "" }],
    [{ attemptId: "a1", code: "   " }],
    [{ attemptId: "a1", code: "x".repeat(2001) }],
    [{ code: "abc#def" }],
    [{ attemptId: "", code: "abc#def" }],
    [{}],
  ])("answers 400 for the code body %j", async (body) => {
    const res = await call("POST", "/claude-login/Test/code", body);
    expect(res.status).toBe(400);
    expect(codes).toEqual([]);
  });

  it("does not echo the code back in an error", async () => {
    const res = await call("POST", "/claude-login/Test/code", { code: "SECRET#value" });
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
  });

  it("cancels an attempt", async () => {
    attempts.Test = WAITING;
    const res = await call("POST", "/claude-login/Test/cancel", { attemptId: "a1" });
    expect(res.status).toBe(200);
    expect(res.body.attempt).toBeNull();
    expect(cancels).toEqual([["Test", "a1"]]);
    expect((await call("POST", "/claude-login/Test/cancel", {})).status).toBe(400);
  });

  it("never logs the code", async () => {
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" "))));
    attempts.Test = WAITING;
    await call("POST", "/claude-login/Test/code", { attemptId: "a1", code: "SECRETCODE#state" });
    await call("POST", "/claude-login/Test/code", { code: "SECRETCODE#state" });
    spies.forEach((s) => s.mockRestore());
    expect(logged.join("\n")).not.toContain("SECRETCODE");
  });
});
