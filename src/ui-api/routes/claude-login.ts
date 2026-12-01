import { claudeLoginCancelSchema, claudeLoginCodeSchema, type ClaudeLoginList, type ClaudeLoginStatus } from "@clots/ui-api-schemas";
import type { ClaudeAccounts } from "../../agent/claude-account.js";
import type { ClaudeLogin } from "../../agent/claude-login.js";
import { ApiError, parseBody, type UiApi } from "../server.js";

export interface ClaudeLoginRouteDeps {
  names: () => string[];
  /** Whether the Clot has started: its container is the one to sign in. */
  ready: (clot: string) => boolean;
  containerOf: (clot: string) => string;
  login: Pick<ClaudeLogin, "attempt" | "start" | "submitCode" | "cancel">;
  accounts: Pick<ClaudeAccounts, "account">;
}

/** Signing a Clot in to Claude: one attempt per Clot, driven by the Sign-in card. The code in a request body is never logged (the server logs no bodies). */
export function registerClaudeLoginRoutes(api: UiApi, d: ClaudeLoginRouteDeps): void {
  const known = (name: string): string => {
    if (!d.names().includes(name)) throw new ApiError(404, "That Clot could not be found.");
    return name;
  };
  const status = async (clot: string): Promise<ClaudeLoginStatus> => ({ account: await d.accounts.account(clot), attempt: d.login.attempt(clot) });

  api.route("GET", "/claude-login", async (): Promise<ClaudeLoginList> => ({ clots: await Promise.all(d.names().map(async (name) => ({ name, account: await d.accounts.account(name) }))) }));

  api.route("GET", "/claude-login/:clot", (req) => status(known(req.params.clot!)));

  api.route("POST", "/claude-login/:clot", async (req) => {
    const clot = known(req.params.clot!);
    if (!d.ready(clot)) throw new ApiError(409, `${clot} isn't running yet.`);
    d.login.start(clot, d.containerOf(clot));
    return status(clot);
  });

  api.route("POST", "/claude-login/:clot/code", async (req) => {
    const clot = known(req.params.clot!);
    const body = parseBody(claudeLoginCodeSchema, req.body);
    d.login.submitCode(clot, body.attemptId, body.code);
    return status(clot);
  });

  api.route("POST", "/claude-login/:clot/cancel", async (req) => {
    const clot = known(req.params.clot!);
    const body = parseBody(claudeLoginCancelSchema, req.body);
    d.login.cancel(clot, body.attemptId);
    return status(clot);
  });
}
