"use client";

import { useCallback, useRef, useState } from "react";
import type { OnboardingAnswer } from "@clots/ui-api-schemas";
import { isUnreached } from "@/lib/address";
import { api, ApiFailure } from "@/lib/api-client";
import { readableError, readableReason } from "@/lib/readable-error";
import { isStepDone } from "@/lib/use-onboarding";
import { useChatRefetch } from "../chat-refetch";

export type Sent = { ok: true } | { ok: false; errors?: Record<string, string> };

/**
 * Sending a setup card's answer. `pending` names the one on its way, so every button of the card is off meanwhile and the pressed
 * one spins. The card freezes with the daemon's event; the chat is fetched again too, in case the event was missed.
 */
export function useSetupAnswer(messageId: string) {
  const refetch = useChatRefetch();
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState<string>();
  /** The refusal was a typed address that did not reach this server. */
  const [unreached, setUnreached] = useState(false);
  const last = useRef<{ answer: OnboardingAnswer; action: string }>(undefined);

  const send = useCallback(
    async (answer: OnboardingAnswer, action: string = answer.step): Promise<Sent> => {
      last.current = { answer, action };
      setPending(action);
      setError(undefined);
      setUnreached(false);
      try {
        await api("/onboarding/answer", { method: "POST", body: { messageId, ...answer } });
        await refetch();
        setPending(undefined);
        return { ok: true };
      } catch (e) {
        setPending(undefined);
        // A card that is done shows as such once the chat is fetched again.
        if (isStepDone(e)) await refetch();
        const fields = e instanceof ApiFailure ? (e.body as { errors?: Record<string, string> } | null)?.errors : undefined;
        if (fields) return { ok: false, errors: Object.fromEntries(Object.entries(fields).map(([field, reason]) => [field, readableReason(reason)])) };
        setError(readableError(e, "That could not be sent."));
        setUnreached(isUnreached(e));
        return { ok: false };
      }
    },
    [messageId, refetch],
  );
  const retry = useCallback(() => void (last.current && send(last.current.answer, last.current.action)), [send]);

  return { send, retry, pending, error, unreached };
}
