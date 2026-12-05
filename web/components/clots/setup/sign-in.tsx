"use client";

import { useEffect, useState } from "react";
import { claudeLoginStatusSchema, type ClaudeAccountState } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { apiParsed } from "@/lib/api-client";
import { SignInCard } from "../sign-in-card";
import { AnswerError, type CardProps } from "./frame";
import { useSetupAnswer } from "./use-setup-answer";

const CAPTION = "I recommend signing in. Without it I can't use your claude.ai connectors or Artifacts, and I run on the server's token instead of your plan's limits. You can sign in later in Settings › General.";

/** The browser's zone, which every way past the welcome card sends. */
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * The Sign-in card of the setup chat, for the first Clot or (`secondary`) the project Clot, with the way past it on the server's
 * token. A Clot already signed in when the card appears (a reload after the code, a sign-in from Settings) gets "Continue": the
 * Sign-in card only reports a sign-in it saw happen.
 */
export function SignInSetup({ messageId, data }: CardProps<"sign-in">) {
  const { send, retry, pending, error } = useSetupAnswer(messageId);
  // Null: it could not be read, and the Sign-in card says so itself.
  const [account, setAccount] = useState<ClaudeAccountState | null>();
  useEffect(() => {
    let live = true;
    void apiParsed(claudeLoginStatusSchema, `/claude-login/${encodeURIComponent(data.clot)}`).then(
      (status) => live && setAccount(status.account),
      () => live && setAccount(null),
    );
    return () => {
      live = false;
    };
  }, [data.clot]);

  const answer = (signedIn: boolean) => void send({ step: "sign-in", signedIn, zone: browserZone() }, signedIn ? "signed-in" : "token");
  const busy = pending !== undefined;

  return (
    <div className="flex flex-col gap-4">
      {account === undefined ? (
        <Skeleton className="h-9 w-40" role="status" aria-label="Checking the sign-in" />
      ) : account?.state === "signed-in" ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-label font-normal text-muted-foreground">{account.email === "" ? "Signed in" : `Signed in as ${account.email}`}</p>
          <Button type="button" disabled={busy} onClick={() => answer(true)}>
            {pending === "signed-in" ? <Spinner /> : null}
            Continue
          </Button>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-1.5">
            <SignInCard clot={data.clot} onSignedIn={() => answer(true)}>
              <Button type="button" variant="outline" disabled={busy} onClick={() => answer(false)}>
                {pending === "token" ? <Spinner /> : null}
                Use the server&apos;s token for now
              </Button>
            </SignInCard>
            <p className="max-w-130 text-caption text-muted-foreground">{CAPTION}</p>
          </div>
        </>
      )}
      <AnswerError error={error} onRetry={retry} />
    </div>
  );
}
