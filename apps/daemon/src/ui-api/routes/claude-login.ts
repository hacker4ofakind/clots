import { claudeLoginCancelSchema, claudeLoginCodeSchema, type ClaudeLoginStatus } from "@clots/ui-api-schemas";
import type { EngineClaudeAccount } from "../../engine/account.js";
import { LoginClosedError, type ClaudeLogin } from "../../agent/claude-login.js";
import { ApiError, parseBody, type UiApi } from "../server.js";

export interface ClaudeLoginRouteDeps {
  login: Pick<ClaudeLogin, "attempt" | "start" | "submitCode" | "cancel" | "whileClosed">;
  account: Pick<EngineClaudeAccount, "state" | "prepare" | "signOut">;
}

/** Signing in to Claude, once for every Clot: one attempt at a time, driven by the Sign-in card. The code in a request body is never logged (the server logs no bodies). */
export function registerClaudeLoginRoutes(api: UiApi, d: ClaudeLoginRouteDeps): void {
  const status = (): ClaudeLoginStatus => ({ account: d.account.state(), attempt: d.login.attempt() });

  api.route("GET", "/claude-login", () => status());

  api.route("POST", "/claude-login", async () => {
    // The login's own container has to be up for the CLI to run in.
    await d.account.prepare().catch((error) => {
      console.error("[claude] the sign-in could not be started:", error);
      throw new ApiError(503, "The sign-in couldn't start. Check that Docker is running on the server.");
    });
    try {
      d.login.start();
    } catch (error) {
      if (error instanceof LoginClosedError) throw new ApiError(409, "It is still signing out. Try again in a moment.");
      throw error;
    }
    return status();
  });

  api.route("POST", "/claude-login/code", (req) => {
    const body = parseBody(claudeLoginCodeSchema, req.body);
    d.login.submitCode(body.attemptId, body.code);
    return status();
  });

  api.route("POST", "/claude-login/sign-out", async () => {
    const notice = await d.login.whileClosed(() => d.account.signOut()).catch((error) => {
      console.error("[claude] signing out failed:", error instanceof Error ? error.message : error);
      throw new ApiError(502, "Couldn't sign out. Try again.");
    });
    return { ...status(), ...(notice === undefined ? {} : { notice }) };
  });

  api.route("POST", "/claude-login/cancel", (req) => {
    const body = parseBody(claudeLoginCancelSchema, req.body);
    d.login.cancel(body.attemptId);
    return status();
  });
}
