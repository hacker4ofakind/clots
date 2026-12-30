"use client";

import { useLayoutEffect, useMemo, useRef } from "react";
import { firstChange, lineDiff, type DiffLine } from "@/lib/line-diff";
import { cn } from "@/lib/utils";
import { CodeBlock } from "./code-block";
import { ProseText } from "./inline-code";

const LINE = "-mx-3 flex gap-2 px-3 no-underline";

/**
 * Per kind: the line's ground and its marker. Removed is the brand's red and added the icon palette's green, both tints so the text keeps
 * its own colour. In light the red is a tint of the full brand red, as the soft red is barely apart from the block's ground there.
 */
const KINDS: Record<DiffLine["kind"], { marker: string; className: string; code: string; Tag: "span" | "del" | "ins" }> = {
  same: { marker: " ", className: "", code: "bg-card", Tag: "span" },
  removed: {
    marker: "-",
    className: "bg-primary/20 dark:bg-primary-soft [&>[data-diff-marker]]:text-primary-ink",
    // A code span takes the line's own colour, one step deeper, so it reads as code and still as removed.
    code: "bg-primary/25 dark:bg-primary/30",
    Tag: "del",
  },
  added: {
    marker: "+",
    className: "bg-icon-green/18 [&>[data-diff-marker]]:text-[color-mix(in_oklab,var(--icon-green)_55%,var(--foreground))]",
    code: "bg-icon-green/30",
    Tag: "ins",
  },
};

/**
 * What changes, in one block: the lines that go in red with a minus, the lines that come in green with a plus, and the lines both
 * texts share as they are. The markers cannot be selected, so copying the block copies the text. A long block opens scrolled to the
 * first run of changed lines (with the line above it, for where it sits), so the change is in view without scrolling for it.
 */
export function DiffBlock({ before, after, className, prose, focusable, label }: { before: string; after: string; className?: string; prose?: boolean; /** Reached with Tab, so that a long one can be scrolled with the keyboard. */ focusable?: boolean; /** What it is a diff of, for who reaches it with Tab and hears it. */ label?: string }) {
  // A side with nothing on it at all (a permission rule added or removed whole) shows no empty line of its own.
  const lines = useMemo(() => lineDiff(before, after).filter((line) => !(line.text === "" && ((line.kind === "removed" && before === "") || (line.kind === "added" && after === "")))), [before, after]);
  const block = useRef<HTMLPreElement>(null);

  useLayoutEffect(() => {
    const pre = block.current;
    const first = firstChange(lines);
    if (!pre || first < 0) return;
    // A change in the first lines leaves the block as it is, with its padding above.
    if (first <= 1) return;
    const line = pre.children[first - 1];
    // The line above the change sits flush at the top, so no part of the one before it shows.
    if (line instanceof HTMLElement) pre.scrollTop = line.offsetTop;
  }, [lines]);

  return (
    <CodeBlock ref={block} prose={prose} tabIndex={focusable ? 0 : undefined} {...(label === undefined ? {} : { role: "group", "aria-label": label })} className={cn("relative max-h-72", className)} data-diff-block>
      {lines.map((line, index) => {
        const { marker, className: tint, code, Tag } = KINDS[line.kind];
        return (
          <Tag key={index} data-diff-line={line.kind} className={cn(LINE, tint)}>
            <span data-diff-marker aria-hidden className="w-[1ch] shrink-0 select-none">
              {marker}
            </span>
            <span className="min-w-0 flex-1 break-words">{line.text === "" ? " " : prose ? <ProseText text={line.text} className={code} /> : line.text}</span>
          </Tag>
        );
      })}
    </CodeBlock>
  );
}
