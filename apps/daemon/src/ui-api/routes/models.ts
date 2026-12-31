import { type ChatGptStatus, type EngineStateView, type ModelsPage, type UsageWindowView } from "@clots/ui-api-schemas";
import { AllModelsSchema } from "../../config.js";
import type { ConfigStore } from "../../config-store.js";
import { EFFORTS, MODEL_NAMES, MODELS } from "../../models.js";
import { SigningOutError, type ChatGptLogin } from "../../engine/chatgpt-login.js";
import { ApiError, ApiResult, type UiApi } from "../server.js";
import { refused } from "./settings.js";

/** The engine as this page needs it; undefined when no Clot runs on it. */
export interface ChatGptDeps {
  clot: string;
  state(): EngineStateView;
  up(): boolean;
  ready(): boolean;
  windows(): UsageWindowView[];
  email(): string | undefined;
  login: Pick<ChatGptLogin, "attempt" | "start">;
  signOut(): Promise<void>;
}

export interface ModelRouteDeps {
  config: ConfigStore;
  announce: (e: { applied: string[]; needsRestart: string[]; fromFile: boolean }) => void;
  chatgpt: () => ChatGptDeps | { clot: string; refused: string } | undefined;
  /** The Claude plan's windows, as last read. */
  claudeWindows: () => UsageWindowView[];
}

/** Settings, Models: the plans, what each kind of work runs on, and signing in to ChatGPT. */
export function registerModelRoutes(api: UiApi, d: ModelRouteDeps): void {
  const status = (): ChatGptStatus => {
    const at = d.chatgpt();
    if (at === undefined) return { state: "unused", windows: [], attempt: null };
    if ("refused" in at) return { state: "failed", clot: at.clot, reason: at.refused, windows: [], attempt: null };
    const now = at.state();
    const state = now.state === "failed" ? "failed" : at.ready() ? "signed-in" : at.up() && now.state === "signed-out" ? "signed-out" : "starting";
    const email = state === "signed-in" ? at.email() : undefined;
    return { state, clot: at.clot, ...(email === undefined ? {} : { email }), ...(state === "failed" && now.reason !== undefined ? { reason: now.reason } : {}), windows: at.windows(), attempt: at.login.attempt() };
  };
  const engine = (): ChatGptDeps => {
    const at = d.chatgpt();
    if (at === undefined || "refused" in at || !at.up()) throw new ApiError(503, "The engine isn't running yet. Try again in a moment.");
    return at;
  };
  const page = (): ModelsPage => ({
    models: d.config.current.models,
    catalog: MODEL_NAMES.map((id) => ({ id, plan: MODELS[id].plan, name: MODELS[id].name, main: MODELS[id].main })),
    efforts: [...EFFORTS],
    claudeWindows: d.claudeWindows(),
    chatgpt: status(),
    ...(d.config.error === undefined ? {} : { error: d.config.error }),
  });

  api.route("GET", "/settings/models", () => page());

  api.route("PUT", "/settings/models", async (req) => {
    const parsed = AllModelsSchema.safeParse(req.body);
    if (!parsed.success) return refused(parsed.error);
    const result = await d.config.save({ models: parsed.data });
    if (!result.ok) return new ApiResult(400, { errors: result.errors });
    d.announce({ applied: result.applied, needsRestart: result.needsRestart, fromFile: false });
    return page();
  });

  api.route("GET", "/chatgpt-login", () => status());

  api.route("POST", "/chatgpt-login", () => {
    const { login } = engine();
    try {
      login.start();
    } catch (error) {
      if (error instanceof SigningOutError) throw new ApiError(409, "It is still signing out. Try again in a moment.");
      throw error;
    }
    return status();
  });

  api.route("POST", "/chatgpt-login/sign-out", async () => {
    await engine()
      .signOut()
      .catch((error) => {
        console.error("[engine] signing out of ChatGPT failed:", error instanceof Error ? error.message : error);
        throw new ApiError(502, "Couldn't sign out. Try again.");
      });
    return status();
  });
}
