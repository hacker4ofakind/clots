"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { InboxDialog } from "../settings/inbox-dialog";
import { AnswerError, type CardProps } from "./frame";
import { useSetupAnswer } from "./use-setup-answer";

/** "Connect one" opens Settings' inbox dialog; the card is answered once an inbox is saved, and stays when the dialog is closed. */
export function InboxSetup({ messageId }: CardProps<"inbox">) {
  const { send, retry, pending, error } = useSetupAnswer(messageId);
  const [open, setOpen] = useState(false);
  const busy = pending !== undefined;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" disabled={busy} onClick={() => setOpen(true)}>
          {pending === "inbox" ? <Spinner /> : null}
          Connect one
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => void send({ step: "inbox", connected: false }, "not-now")}>
          {pending === "not-now" ? <Spinner /> : null}
          Not now
        </Button>
      </div>
      <AnswerError error={error} onRetry={retry} />
      <InboxDialog open={open} onOpenChange={setOpen} onSaved={() => void send({ step: "inbox", connected: true })} />
    </div>
  );
}
