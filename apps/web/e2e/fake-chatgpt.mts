/**
 * The ChatGPT plan for the end-to-end tests: the real sign-in and routes over a stand-in for the engine's API. No Clot is on the plan
 * until a test says so with `/chatgpt/set` ({ state: "signed-in" | "signed-out" | "starting" | "failed" | "unused", reason? }).
 * `/chatgpt/usage` ({ percent }) is a turn telling how much of the plan is used. An attempt gets a code of its own and waits until
 * `/chatgpt/finish` ({ status: "complete" | "expired" | "failed" }).
 */
import { ChatGptLogin } from "@clots/daemon/engine/chatgpt-login.js";
import { registerModelRoutes, type ModelRouteDeps } from "@clots/daemon/ui-api/routes/models.js";
import type { UiApi } from "@clots/daemon/ui-api/server.js";

type State = "signed-in" | "signed-out" | "starting" | "failed" | "unused";

export function registerFakeChatGpt(api: UiApi, d: Pick<ModelRouteDeps, "config">, changed: (engine: { state: "ready" | "signed-out" }) => Promise<void>, usageRead: () => void) {
  let state: State = "unused";
  let reason: string | undefined;
  let logins: string[] = [];
  let attempts = 0;
  let percent = 8;
  let status = "pending";
  const make = () =>
    new ChatGptLogin({
      api: async <T,>(method: string, at: string): Promise<T> => {
        if (method === "POST") {
          status = "pending";
          attempts += 1;
          return { data: { attemptID: `con_${attempts}`, url: "https://auth.openai.com/codex/device", instructions: `Enter code: ABCD-${String(attempts).padStart(5, "0")}` } } as T;
        }
        if (method === "DELETE") logins = logins.filter((id) => !at.endsWith(`/${id}`));
        else if (at.includes("/connect/")) {
          if (status === "complete") logins.push(`cred_${attempts}`);
          return { data: { status } } as T;
        }
        return { data: { connections: logins.map((id) => ({ type: "credential", id, method: "oauth" })) } } as T;
      },
      onSignedIn: () => {
        state = "signed-in";
        void changed({ state: "ready" });
      },
      log: () => undefined,
      pollMs: 100,
    });
  let login = make();
  registerModelRoutes(api, {
    config: d.config,
    announce: () => undefined,
    claudeWindows: () => [{ minutes: 300, percent: 23.4, resetsAt: 4_000_000_000 }, { minutes: 10_080, percent: 41, resetsAt: 4_000_000_000 }],
    chatgpt: () =>
      state === "unused"
        ? undefined
        : {
            clot: "Truecast",
            state: () => (state === "failed" ? { state: "failed", reason } : { state: state === "signed-out" ? "signed-out" : "ready" }),
            up: () => state === "signed-in" || state === "signed-out",
            ready: () => state === "signed-in",
            email: () => "owner@example.com",
            windows: () => (state === "signed-in" ? [{ minutes: 300, percent, resetsAt: 4_000_000_000 }] : []),
            login: { attempt: () => login.attempt(), start: () => login.start() },
            signOut: async () => {
              await login.signOut();
              state = "signed-out";
              await changed({ state: "signed-out" });
            },
          },
  });
  return {
    control: (url: string, data: { state?: State; reason?: string; status?: string; percent?: number }) => {
      if (url === "/chatgpt/set") {
        state = data.state ?? "unused";
        reason = data.reason;
        logins = state === "signed-in" ? ["cred_0"] : [];
        login = make();
        percent = 8;
      } else if (url === "/chatgpt/usage") {
        percent = data.percent ?? 8;
        usageRead();
      } else if (url === "/chatgpt/finish") status = data.status ?? "complete";
      else return { error: "no such control" };
      return { ok: true };
    },
  };
}
