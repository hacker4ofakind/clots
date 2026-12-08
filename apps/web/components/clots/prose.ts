/** How formatted text looks, in a message and in the box it is written in. */
export const PROSE = {
  ul: "my-2 list-disc pl-6 first:mt-0 last:mb-0 [li_&]:my-0",
  ol: "my-2 list-decimal pl-6 first:mt-0 last:mb-0 [li_&]:my-0",
  li: "my-0.5",
  blockquote: "my-2 rounded-r-control border-l-2 border-input pl-3 text-foreground-soft",
  code: "rounded-sm bg-muted px-1 py-0.5 font-mono text-code",
  pre: "my-2 max-w-full overflow-x-auto rounded-control bg-muted p-3 font-mono text-code leading-5 first:mt-0 last:mb-0 [&_code]:bg-transparent [&_code]:p-0",
};
