"use client";

import { CheckCircleIcon, MinusCircleIcon } from "@phosphor-icons/react";
import type { SetupCard, SetupCardName } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";

export interface CardProps<K extends SetupCardName = SetupCardName> {
  messageId: string;
  data: Extract<SetupCard, { card: K }>;
  /** The message's own words, for a card that decides when to say them (the build card). */
  text: string;
}

/** A card that is not to be used: posted again after a restart, so replaced below, or left by "Skip setup". */
export function Withdrawn({ skipped }: { skipped?: boolean }) {
  return skipped ? <Outcome text="Skipped" /> : <p className="text-label font-normal text-muted-foreground">Replaced below</p>;
}

/** Answers that left something undone are not shown as finished. */
const NOT_DONE = ["Skipped", "Not now"];

/** How an answered card ended, in a line. */
export function Outcome({ text }: { text: string }) {
  const done = !NOT_DONE.includes(text);
  return (
    <p data-outcome className={done ? "flex items-center gap-1.5 text-label font-normal text-highlight-ink" : "flex items-center gap-1.5 text-label font-normal text-muted-foreground"}>
      {done ? <CheckCircleIcon size={16} weight="fill" aria-hidden /> : <MinusCircleIcon size={16} aria-hidden />}
      {text}
    </p>
  );
}

/** What went wrong with an answer, with a way to send it again where the card has no button that does. */
export function AnswerError({ error, onRetry }: { error: string | undefined; onRetry?: () => void }) {
  if (error === undefined) return null;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="alert" className="text-label font-normal text-primary-ink">
        {error}
      </p>
      {onRetry ? (
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </div>
  );
}
