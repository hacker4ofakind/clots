import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EngineApiError } from "../../src/engine/api.js";
import { ChatGptLogin, LEFT_BEHIND, LOGIN_EXPIRED, LOGIN_FAILED, SigningOutError } from "../../src/engine/chatgpt-login.js";
import { until } from "../helpers/engine.js";

let logins: string[];
let status: string;
let answer: { attemptID: string; url: string; instructions: string };
let asked: string[];
let signedIn: number;
let login: ChatGptLogin;
let broken: Error | undefined;
/** How many deletions of a login fail before one works. */
let stuck: number;
/** Holds the engine's answer to a new attempt back until it is called. */
let slow: Promise<void> | undefined;

beforeEach(() => {
  logins = ["old"];
  status = "pending";
  answer = { attemptID: "con_1", url: "https://auth.openai.com/codex/device", instructions: "Enter code: ABCD-12345" };
  asked = [];
  signedIn = 0;
  broken = undefined;
  stuck = 0;
  slow = undefined;
  login = new ChatGptLogin({
    api: async <T,>(method: string, at: string): Promise<T> => {
      asked.push(`${method} ${at}`);
      if (broken) throw broken;
      if (method === "POST") await slow;
      if (method === "DELETE" && at.startsWith("/api/credential/") && stuck-- > 0) throw new Error("busy");
      if (method === "DELETE" && at.startsWith("/api/credential/")) logins = logins.filter((id) => !at.endsWith(`/${id}`));
      if (at === "/api/integration/openai") return { data: { connections: [{ type: "env", id: "OPENAI_API_KEY" }, { type: "credential", id: "api-key", method: "key" }, ...logins.map((id) => ({ type: "credential", id, method: "oauth" }))] } } as T;
      return { data: method === "POST" ? answer : { status } } as T;
    },
    onSignedIn: () => void (signedIn += 1),
    log: () => undefined,
    pollMs: 5,
    codeMs: 200,
  });
});
// None goes on into the next test.
afterEach(() => login.lost());
const state = () => login.attempt()?.state;

describe("signing in to ChatGPT", () => {
  it("shows the code, and the new login takes the place of the one before", async () => {
    const first = login.start();
    expect(first.state).toBe("starting");
    expect(login.start().id).toBe(first.id);
    await until(() => state() === "waiting");
    expect(login.attempt()).toEqual({ id: first.id, state: "waiting", url: answer.url, code: "ABCD-12345" });
    logins.push("new");
    status = "complete";
    await until(() => state() === "done");
    expect(logins).toEqual(["new"]);
    expect(signedIn).toBe(1);
  });

  it("keeps the login when the same one was renewed", async () => {
    login.start();
    status = "complete";
    await until(() => state() === "done");
    expect(logins).toEqual(["old"]);
  });

  it.each([["expired", LOGIN_EXPIRED], ["failed", LOGIN_FAILED]])("that %s leaves the login from before", async (ended, error) => {
    login.start();
    status = ended;
    await until(() => state() === "failed");
    expect(login.attempt()).toMatchObject({ error });
    expect(logins).toEqual(["old"]);
    expect(signedIn).toBe(0);
  });

  it("is never sent to another site", async () => {
    answer.url = "https://auth.openai.com.example.com/";
    login.start();
    await until(() => state() === "failed");
    expect(asked).toContain("DELETE /api/integration/openai/connect/oauth/con_1");
  });

  it("goes on when one look at it fails, and ends when the engine no longer knows it", async () => {
    login.start();
    await until(() => state() === "waiting");
    broken = new Error("fetch failed");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(state()).toBe("waiting");
    broken = new EngineApiError(404, "no such attempt");
    await until(() => state() === "failed");
  });

  it("runs out by itself when the engine cannot be asked, and gives way to a new code", async () => {
    const { id } = login.start();
    await until(() => state() === "waiting");
    broken = new Error("fetch failed");
    await until(() => state() === "failed");
    expect(login.attempt()).toMatchObject({ error: LOGIN_EXPIRED });
    broken = undefined;
    expect(login.start().id).not.toBe(id);
    login.lost();
  });

  it("is dropped by a sign-out, and ends with the engine", async () => {
    login.start();
    await until(() => state() === "waiting");
    await login.signOut();
    expect(login.attempt()).toBeNull();
    expect(asked).toContain("DELETE /api/integration/openai/connect/oauth/con_1");
    login.start();
    login.lost();
    expect(login.attempt()).toMatchObject({ state: "failed", error: LOGIN_FAILED });
    // Its code may still be on the way: it stays ended.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(state()).toBe("failed");
  });

  it("tries again to remove the login from before, and says so when it cannot", async () => {
    login.start();
    logins.push("new");
    status = "complete";
    stuck = 2;
    await until(() => state() === "done");
    expect(logins).toEqual(["new"]);
    login.start();
    logins.push("newer");
    stuck = 100;
    await until(() => state() === "failed");
    expect(login.attempt()).toMatchObject({ error: LEFT_BEHIND });
    // It is signed in all the same.
    expect(signedIn).toBe(2);
  });

  it("does not say it signed out while a login is left", async () => {
    stuck = 100;
    await expect(login.signOut()).rejects.toThrow("still there");
  });

  it("is not signed in again by an attempt that ends during a sign-out", async () => {
    login.start();
    await until(() => state() === "waiting");
    logins.push("new");
    status = "complete";
    await login.signOut();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect([logins, signedIn, login.attempt()]).toEqual([[], 0, null]);
  });

  it("ends an attempt whose code comes only after the sign-out began, and starts none meanwhile", async () => {
    let answerNow!: () => void;
    slow = new Promise((resolve) => (answerNow = resolve));
    login.start();
    await until(() => asked.some((one) => one.startsWith("POST")));
    const out = login.signOut();
    expect(() => login.start()).toThrow(SigningOutError);
    answerNow();
    await out;
    expect(asked).toContain("DELETE /api/integration/openai/connect/oauth/con_1");
    expect(login.start().state).toBe("starting");
  });

  it("stays closed to a new sign-in until every sign-out asked for is over", async () => {
    let answerNow!: () => void;
    slow = new Promise((resolve) => (answerNow = resolve));
    login.start();
    await until(() => asked.some((one) => one.startsWith("POST")));
    const outs = [login.signOut(), login.signOut()];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(() => login.start()).toThrow(SigningOutError);
    answerNow();
    await Promise.all(outs);
    expect(login.signingOut).toBe(false);
    expect(logins).toEqual([]);
  });

  it("tries again to end an attempt that a failed sign-out left", async () => {
    login.start();
    await until(() => state() === "waiting");
    broken = new Error("busy");
    await expect(login.signOut()).rejects.toThrow("busy");
    broken = undefined;
    asked = [];
    await login.signOut();
    expect(asked).toContain("DELETE /api/integration/openai/connect/oauth/con_1");
  });

  it("signs out of every login, and leaves an API key alone", async () => {
    logins = ["a", "b"];
    await login.signOut();
    expect(logins).toEqual([]);
    expect(asked).not.toContain("DELETE /api/credential/api-key");
  });
});
