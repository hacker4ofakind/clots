import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/**
 * Text shown as it is on a muted ground, scrolling past 18rem. In the mono face for code (a build log, what a setting is now, a call's
 * arguments); with `prose`, in the page's own, for words a person reads (an email's text, a memory, a Clot's instruction).
 */
export function CodeBlock({ className, prose, ...props }: ComponentProps<"pre"> & { prose?: boolean }) {
  // The face is named for both: a <pre> is mono unless told otherwise.
  return <pre className={cn("max-h-72 overflow-auto rounded-control bg-muted p-3 whitespace-pre-wrap", prose ? "font-sans text-body break-words" : "font-mono text-code", className)} {...props} />;
}
