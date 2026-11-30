"use client";

import { useState, type ReactNode } from "react";
import { CheckIcon, GraduationCapIcon, HandGrabbingIcon, RecordIcon, StopIcon } from "@phosphor-icons/react";
import type { BrowserState } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { TeachDialog } from "./teach-dialog";
import type { BrowserAction } from "./use-browser";

interface SlotProps {
  clot: string;
  state: BrowserState;
  busy: boolean;
  run: (action: BrowserAction, body?: object) => Promise<boolean>;
}

/** An icon-only square button with its name as the tooltip and the accessible name. */
function IconAction({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled: boolean; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="outline" size="icon-sm" aria-label={label} disabled={disabled} onClick={onClick}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The right end of the navigation row, per who has the browser: Take over and Teach while the Clot has it; "You have control" and Give back
 * after a takeover; "Recording" and Stop while Teach records. An intervention has no slot here (see InterventionBand): the user already has control.
 */
export function ControlSlot({ clot, state, busy, run }: SlotProps) {
  const [teaching, setTeaching] = useState(false);
  const { control } = state;
  if (control.mode === "clot") {
    const ready = state.status === "running";
    return (
      <>
        <Button variant="outline" size="sm" disabled={!ready || busy} onClick={() => void run("takeover")}>
          <HandGrabbingIcon size={16} aria-hidden />
          Take over
        </Button>
        <Button variant="outline" size="sm" disabled={!ready || busy} onClick={() => setTeaching(true)}>
          <GraduationCapIcon size={16} aria-hidden />
          Teach
        </Button>
        <TeachDialog clot={clot} open={teaching} onOpenChange={setTeaching} />
      </>
    );
  }
  if (control.via === "takeover") {
    return (
      <>
        <span className="flex items-center gap-1.5 text-label font-semibold whitespace-nowrap text-highlight-ink" role="status">
          <span className="size-2 rounded-full bg-highlight" aria-hidden />
          You have control
        </span>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void run("giveback")}>
          Give back
        </Button>
      </>
    );
  }
  if (control.via === "teach") {
    return (
      <>
        <span className="flex items-center gap-1.5 text-label font-semibold whitespace-nowrap text-primary-ink" role="status">
          <RecordIcon size={14} weight="fill" aria-hidden />
          Recording
        </span>
        <IconAction label="Stop recording" disabled={busy} onClick={() => void run("teach/stop")}>
          <StopIcon size={16} weight="fill" />
        </IconAction>
      </>
    );
  }
  return null;
}

/** The intervention's own row under the navigation row: the tab's address above the instruction the Clot gave, and Done. The only place the instruction shows. */
export function InterventionBand({ url, instruction, busy, run }: { url: string; instruction: string | undefined; busy: boolean; run: SlotProps["run"] }) {
  let host = url;
  try {
    host = new URL(url).host || url;
  } catch {
    // Not an address (about:blank): shown as it is.
  }
  return (
    <div role="status" aria-label="The browser needs you" data-intervention className="flex items-center gap-3 border-b bg-highlight-soft px-3 py-2">
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-caption text-muted-foreground">{host}</span>
        <span className="text-body font-medium text-pretty">{instruction ?? "The Clot needs you in the browser."}</span>
      </div>
      <IconAction label="Done" disabled={busy} onClick={() => void run("done")}>
        <CheckIcon size={16} weight="bold" />
      </IconAction>
    </div>
  );
}
