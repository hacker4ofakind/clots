import { ONBOARDING_KEYS, onboardingAnswerRequestSchema, type OnboardingKeyName } from "@clots/ui-api-schemas";
import { z } from "zod";
import type { OnboardingChat, Refusal } from "../../onboarding/chat.js";
import { ApiError, ApiResult, parseBody, type UiApi } from "../server.js";

const valueSchema = z.object({ value: z.string().max(10_000) });

/** A refused answer: New Clot's field errors as the project card shows them, otherwise the sentence. */
function answerRefused(refusal: Refusal): ApiResult {
  if ("errors" in refusal) return new ApiResult(refusal.status, { errors: refusal.errors });
  throw new ApiError(refusal.status, refusal.error, refusal.unreached ? { unreached: true } : undefined);
}

export function registerOnboardingRoutes(api: UiApi, chat: OnboardingChat): void {
  api.route("GET", "/onboarding", () => chat.status());

  api.route("POST", "/onboarding/answer", async (req) => {
    const { messageId, ...answer } = parseBody(onboardingAnswerRequestSchema, req.body);
    const result = await chat.answer(messageId, answer);
    return result.ok ? { ok: true } : answerRefused(result);
  });

  api.route("POST", "/onboarding/skip", async () => {
    await chat.skip();
    return { ok: true };
  });

  // The one way `CLOT_GITHUB_TOKEN` and `COMPOSIO_API_KEY` are written from the UI. The value is in no log and no message.
  api.route("PUT", "/onboarding/keys/:name", async (req) => {
    const name = req.params.name as OnboardingKeyName;
    if (!ONBOARDING_KEYS.includes(name)) throw new ApiError(404, "That key could not be found.");
    const { value } = parseBody(valueSchema, req.body);
    const result = await chat.setKey(name, value);
    if (result.ok) return result;
    return new ApiResult(result.status, { ok: false, error: result.error });
  });
}
