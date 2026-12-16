"use client";

import { ArrowSquareOutIcon, CaretRightIcon, CheckIcon, PencilSimpleIcon, XIcon } from "@phosphor-icons/react";
import type { AskSnapshot } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Spinner } from "@/components/ui/spinner";

export interface AskActionsProps {
  ask: AskSnapshot;
  busy: boolean;
  disabled: boolean;
  onAllow: () => void;
  onBlock: () => void;
  onOpen: () => void;
  /** Email only: go to the card with its text open for changes. */
  onEdit?: () => void;
  /** The phone: Block and Allow, and nothing else. A choice has no buttons there: tapping the row opens the chat. */
  compact?: boolean;
}

/**
 * The buttons that answer an ask from Waiting for you, in one bordered group with dividers: Decline, Open in chat, Approve, with the approving one
 * last and filled. An email adds Edit first. A choice is answered in its card, so its row has one button that opens it. Each button names its
 * effect for a screen reader.
 */
export function AskActions({ ask, busy, disabled, onAllow, onBlock, onOpen, onEdit, compact }: AskActionsProps) {
  const labels = ask.view.labels ?? { allow: "Approve", block: "Decline" };
  const off = disabled || busy;

  // A choice, and a memory proposal's scope, are picked in the card, where what each does is shown.
  if (ask.view.questions || ask.view.proposal) {
    if (compact) return <CaretRightIcon size={20} className="text-muted-foreground" aria-hidden />;
    return (
      <Button variant="outline" size="sm" onClick={onOpen}>
        Answer in chat
        <ArrowSquareOutIcon data-icon="inline-end" />
      </Button>
    );
  }

  if (compact) {
    return (
      <ButtonGroup aria-label="Answer">
        <Button variant="outline" disabled={off} aria-label={labels.block} onClick={onBlock} className="h-10 w-11 [&_svg:not([class*='size-'])]:size-5">
          <XIcon />
        </Button>
        <Button disabled={off} aria-label={labels.allow === "Approve" ? "Allow" : labels.allow} onClick={onAllow} className="h-10 w-11 border-primary [&_svg:not([class*='size-'])]:size-5">
          {busy ? <Spinner /> : <CheckIcon />}
        </Button>
      </ButtonGroup>
    );
  }

  return (
    <div role="group" aria-label="Answer" className="flex h-8.5 overflow-hidden rounded-control border border-input bg-card [&>button]:h-8 [&>button]:w-9 [&>button]:rounded-none [&>button]:border-0 [&>button+button]:border-l [&>button+button]:border-l-input">
      {onEdit ? (
        <Button variant="ghost" aria-label="Edit" disabled={off} onClick={onEdit}>
          <PencilSimpleIcon />
        </Button>
      ) : null}
      <Button variant="ghost" aria-label={labels.block} disabled={off} onClick={onBlock}>
        <XIcon />
      </Button>
      <Button variant="ghost" aria-label="Open in chat" onClick={onOpen}>
        <ArrowSquareOutIcon />
      </Button>
      <Button aria-label={labels.allow} disabled={off} onClick={onAllow}>
        {busy ? <Spinner /> : <CheckIcon />}
      </Button>
    </div>
  );
}
