"use client";

import { useCallback, useState } from "react";
import type { OnboardingStatus } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api-client";
import { useOnboarding } from "@/lib/use-onboarding";
import { useChatRefetch } from "../chat-refetch";
import { KeyCard } from "../key-card";
import { Markdown } from "../markdown";
import { ComposioRestart, type RestartWait } from "./composio-restart";
import { AnswerError, type CardProps } from "./frame";
import { useSetupAnswer } from "./use-setup-answer";

const waitOf = ({ restart, project }: OnboardingStatus): RestartWait => ({ restart, project });

/**
 * The Composio key, ahead of the import: the restart that puts it in force comes before the browser holds a scan. Once saved, the
 * card says what that restart waits for, and "Skip restart" goes on without it. The card says its own words, which the wait drops.
 */
export function ComposioSetup({ messageId, text }: CardProps<"composio">) {
  const status = useOnboarding();
  const refetch = useChatRefetch();
  const { send, retry, pending, error } = useSetupAnswer(messageId);
  const [saved, setSaved] = useState<"auto" | "manual">();

  const skip = () => void send({ step: "composio", skip: true });
  // The daemon is asked while its restart is awaited; the card is answered by the daemon that starts with the key.
  const poll = useCallback(async () => waitOf(await api<OnboardingStatus>("/onboarding")), []);

  if (status === undefined) return <Skeleton className="h-9 w-64" role="status" aria-label="Loading" />;
  return (
    <div className="flex flex-col gap-3">
      {status.restart !== undefined || saved !== undefined ? (
        <ComposioRestart waiting={saved === "manual" && status.restart === undefined ? { ...waitOf(status), restart: "gave-up" } : waitOf(status)} poll={poll} skipping={pending !== undefined} onSkip={skip} />
      ) : (
        <>
          <Markdown text={text} />
          <KeyCard name="COMPOSIO_API_KEY" onSaved={(result) => setSaved(result.restart)} onStale={() => void refetch()}>
            <Button type="button" variant="ghost" disabled={pending !== undefined} onClick={skip}>
              {pending !== undefined ? <Spinner /> : null}
              Skip
            </Button>
          </KeyCard>
        </>
      )}
      <AnswerError error={error} onRetry={retry} />
    </div>
  );
}
