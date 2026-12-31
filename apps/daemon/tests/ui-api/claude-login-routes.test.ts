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
let attempt: LoginAttempt | null;
let account: ClaudeAccountState;
let starts: number;
let dockerDown: boolean;
const codes: [string, string][] = [];
const cancels: string[] = [];
const WAITING: LoginAttempt = { id: "a1", state: "waiting", url: "https://claude.ai/oauth/authorize?z-1" };

beforeEach(async () => {
  attempt = null;
  account = { state: "signed-out" };
  starts = 0;
  dockerDown = false;
  codes.length = cancels.length = 0;
  api = new UiApi({ secret: () => "s", bus: new EventBus("b") });
  registerClaudeLoginRoutes(api, {
    login: {
      attempt: () => attempt,
      start: () => {
        starts++;
        return (attempt ??= { id: "a1", state: "starting" });
      },
      submitCode: (id, code) => {
        codes.push([id, code]);
        if (attempt?.id === id && attempt.state === "waiting") attempt = { id, state: "checking" };
        return attempt!;
      },
      whileClosed: async (job) => {
        if (attempt) {
          cancels.push(attempt.id);
          attempt = null;
        }
        return job();
      },
      cancel: (id) => {
        cancels.push(id);
        if (attempt?.id === id) attempt = null;
      },
    },
    account: {
      state: () => account,
      prepare: async () => {
        if (dockerDown) throw new Error("no docker");
      },
      signOut: async () => {
        if (dockerDown) throw new Error("no docker");
        account = { state: "signed-out" };
        return "Signed out. More.";
      },
    },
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
  it("sign out, ending a sign-in under way, and say so when that failed", async () => {
    account = { state: "signed-in", email: "a@b.c" };
    attempt = { id: "a1", state: "starting" };
    dockerDown = true;
    expect(await call("POST", "/claude-login/sign-out", {})).toMatchObject({ status: 502, body: { error: "Couldn't sign out. Try again." } });
    dockerDown = false;
    expect(await call("POST", "/claude-login/sign-out", {})).toMatchObject({ status: 200, body: { account: { state: "signed-out" }, attempt: null, notice: "Signed out. More." } });
    expect(cancels).toEqual(["a1"]);
  });

  it("gives the one account and attempt", async () => {
    expect((await call("GET", "/claude-login")).body).toEqual({ account: { state: "signed-out" }, attempt: null });
    account = { state: "signed-in", email: "owner@example.com" };
    attempt = WAITING;
    const res = await call("GET", "/claude-login");
    expect(claudeLoginStatusSchema.parse(res.body)).toEqual({ account, attempt: WAITING });
  });

  it("starts an attempt, and a second start returns the running one", async () => {
    const first = await call("POST", "/claude-login", {});
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ account: { state: "signed-out" }, attempt: { id: "a1", state: "starting" } });
    expect((await call("POST", "/claude-login", {})).body.attempt.id).toBe("a1");
  });

  it("answers 503 when the sign-in's container cannot be started", async () => {
    dockerDown = true;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await call("POST", "/claude-login", {});
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "The sign-in couldn't start. Check that Docker is running on the server." });
    expect(starts).toBe(0);
  });

  it("sends the code to the attempt, trimmed, and answers with the new state", async () => {
    attempt = WAITING;
    const res = await call("POST", "/claude-login/code", { attemptId: "a1", code: "  abc#def  " });
    expect(res.status).toBe(200);
    expect(res.body.attempt).toEqual({ id: "a1", state: "checking" });
    expect(codes).toEqual([["a1", "abc#def"]]);
  });

  it("changes nothing for a code that names another attempt", async () => {
    attempt = WAITING;
    const res = await call("POST", "/claude-login/code", { attemptId: "old", code: "abc#def" });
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
    const res = await call("POST", "/claude-login/code", body);
    expect(res.status).toBe(400);
    expect(codes).toEqual([]);
  });

  it("does not echo the code back in an error", async () => {
    const res = await call("POST", "/claude-login/code", { code: "SECRET#value" });
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
  });

  it("cancels an attempt", async () => {
    attempt = WAITING;
    const res = await call("POST", "/claude-login/cancel", { attemptId: "a1" });
    expect(res.status).toBe(200);
    expect(res.body.attempt).toBeNull();
    expect(cancels).toEqual(["a1"]);
    expect((await call("POST", "/claude-login/cancel", {})).status).toBe(400);
  });

  it("never logs the code", async () => {
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" "))));
    attempt = WAITING;
    await call("POST", "/claude-login/code", { attemptId: "a1", code: "SECRETCODE#state" });
    await call("POST", "/claude-login/code", { code: "SECRETCODE#state" });
    spies.forEach((s) => s.mockRestore());
    expect(logged.join("\n")).not.toContain("SECRETCODE");
  });
});
