import { WarningCircleIcon } from "@phosphor-icons/react";
import { cn } from "@/lib/utils";

/** Stands where one part of a widget failed while it was drawn (a missing variable, a step limit). The rest of the widget stays. */
export function ErrorPlaceholder({ className }: { className?: string }) {
  return (
    <span role="note" data-claritee-error="" className={cn("inline-flex items-center gap-1.5 rounded-sm border border-dashed border-input px-2 py-1 text-caption text-muted-foreground", className)}>
      <WarningCircleIcon size={14} aria-hidden />
      This part couldn&apos;t be shown
    </span>
  );
}

/** The same, smaller, for a value inside a line of text. */
export function InlineError() {
  return (
    <span role="note" data-claritee-error="" className="text-muted-foreground">
      (can&apos;t show this)
    </span>
  );
}

/** Stands where a whole widget could not be shown: the source stays folded under it, for whoever wants to read it. */
export function WidgetFailed({ source }: { source?: string }) {
  return (
    <div role="note" data-claritee-failed="" className="my-1 rounded-card border border-dashed border-input p-3 text-body text-muted-foreground">
      <div className="flex items-center gap-1.5">
        <WarningCircleIcon size={16} aria-hidden />
        This widget couldn&apos;t be shown.
      </div>
      {source ? (
        <details className="mt-2">
          <summary className="cursor-pointer text-caption">Show what was written</summary>
          <pre className="mt-2 max-h-72 overflow-auto rounded-control bg-muted p-3 font-mono text-code whitespace-pre-wrap text-foreground">{source}</pre>
        </details>
      ) : null}
    </div>
  );
}
