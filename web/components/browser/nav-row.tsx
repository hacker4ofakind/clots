"use client";

import { useState, type ReactNode } from "react";
import { ArrowClockwiseIcon, ArrowLeftIcon, ArrowRightIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

function NavButton({ label, disabled, onClick, children }: { label: string; disabled: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={label} disabled={disabled} onClick={onClick}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Back, forward, reload and the address bar, then the control slot at the right end. They are the user's own and only work while the
 * user has control; before that the address bar shows where the shown tab is and cannot be typed in. Enter in it navigates.
 */
export function NavRow({ url, editable, onBack, onForward, onReload, onNavigate, children }: { url: string; editable: boolean; onBack: () => void; onForward: () => void; onReload: () => void; onNavigate: (url: string) => void; children: ReactNode }) {
  const [draft, setDraft] = useState<string>();
  // The page moving on (a link, a redirect) replaces what was typed.
  const [draftFor, setDraftFor] = useState(url);
  if (draftFor !== url) {
    setDraftFor(url);
    setDraft(undefined);
  }
  const shown = draft ?? url;
  return (
    <div className="flex items-center gap-1.5 border-b bg-card p-1.5">
      <div className="flex shrink-0">
        <NavButton label="Back" disabled={!editable} onClick={onBack}>
          <ArrowLeftIcon size={16} />
        </NavButton>
        <NavButton label="Forward" disabled={!editable} onClick={onForward}>
          <ArrowRightIcon size={16} />
        </NavButton>
        <NavButton label="Reload" disabled={!editable} onClick={onReload}>
          <ArrowClockwiseIcon size={16} />
        </NavButton>
      </div>
      <Input
        aria-label="Address"
        value={shown}
        readOnly={!editable}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => editable && e.currentTarget.select()}
        onKeyDown={(e) => {
          if (e.key === "Enter" && editable && shown.trim() !== "") onNavigate(shown.trim());
          if (e.key === "Escape") setDraft(undefined);
        }}
        className={editable ? "h-7.5 min-w-0 flex-1 font-mono text-caption md:text-caption" : "h-7.5 min-w-0 flex-1 border-transparent bg-muted font-mono text-caption text-muted-foreground md:text-caption"}
      />
      <div className="flex shrink-0 items-center gap-1.5">{children}</div>
    </div>
  );
}
