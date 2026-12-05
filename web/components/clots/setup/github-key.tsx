"use client";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useChatRefetch } from "../chat-refetch";
import { KeyCard } from "../key-card";
import { AnswerError, type CardProps } from "./frame";
import { useSetupAnswer } from "./use-setup-answer";

/** The GitHub token's card. When GitHub could not be asked about the token there is, there is only checking again. */
export function GithubKeySetup({ messageId, data }: CardProps<"github-key">) {
  const refetch = useChatRefetch();
  const { send, pending, error } = useSetupAnswer(messageId);
  if (data.unreachable) {
    return (
      <div className="flex flex-col items-start gap-2">
        <Button type="button" disabled={pending !== undefined} onClick={() => void send({ step: "github-key", check: true })}>
          {pending !== undefined ? <Spinner /> : null}
          Check again
        </Button>
        <AnswerError error={error} />
      </div>
    );
  }
  return <KeyCard name="CLOT_GITHUB_TOKEN" onSaved={() => void refetch()} onStale={() => void refetch()} />;
}
