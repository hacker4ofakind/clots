import { Fragment } from "react";
import { cn } from "@/lib/utils";

/**
 * Plain text from the daemon, with `backticked` parts set in the mono face. For the lines that are not Markdown (notes, activity lines,
 * an ask's outcome and errors), where the daemon still writes a file name or a command between backticks. An unmatched backtick stays as it is.
 */
export function InlineCode({ text, className }: { text: string; className?: string }) {
  const parts = text.split(/`([^`\n]+)`/);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <code key={i} className={cn("rounded-sm bg-muted px-1 py-0.5 font-mono text-code", className)}>
            {part}
          </code>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

/** A code span, or `**bold**` words, which may hold code spans. A code span is taken first, so the stars of a glob in one stay. */
const PROSE = /(`[^`\n]+`)|\*\*(?=\S)((?:`[^`\n]+`|[^`\n])+?)(?<=\S)\*\*/;

/**
 * A memory's wording: `InlineCode`, and the bold a memory file marks its parts with (`**Why:**`). Nothing else of Markdown is
 * read, so no link or picture of the text is ever made live.
 */
export function ProseText({ text, className }: { text: string; className?: string }) {
  // Split by two groups: plain text, then a code span or bold words, the other of the two undefined.
  const parts = text.split(PROSE);
  return (
    <>
      {parts.map((part, i) => {
        if (part === undefined || part === "") return null;
        if (i % 3 === 2)
          return (
            <strong key={i} className="font-semibold">
              <InlineCode text={part} className={className} />
            </strong>
          );
        return <InlineCode key={i} text={part} className={className} />;
      })}
    </>
  );
}
