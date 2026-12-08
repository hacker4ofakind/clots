"use client";

import type { OnboardingStatus } from "@clots/ui-api-schemas";
import { useAppState } from "@/components/clots/app-state";
import { ApiFailure } from "./api-client";

/** What the composer says, and the daemon answers, while the setup chat holds a Clot. */
export const COMPOSER_LOCKED = "Answer above, or skip setup";
/** Why the setup chat's Clot cannot be deleted, as text beside the disabled control. */
export const DELETE_LOCKED = "Finish setup first";
/** Whether the daemon refused something because the card or widget it answers is no longer the live one. */
export const isStepDone = (failure: unknown): boolean => failure instanceof ApiFailure && failure.status === 409 && failure.message === "That step is done.";

/**
 * Where the setup chat stands: fetched with the page, then kept by the `onboarding.changed` event and refetched when the stream
 * comes back. Undefined until the daemon has said.
 */
export function useOnboarding(): OnboardingStatus | undefined {
  return useAppState().onboarding;
}
