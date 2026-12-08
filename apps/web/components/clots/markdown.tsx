"use client";

import { memo, useMemo, useRef, type ComponentProps } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { findFences } from "@clots/claritee";
import type { WidgetBlock } from "@clots/ui-api-schemas";
import { cn } from "@/lib/utils";
import { PROSE } from "./prose";
import { WidgetBlockView, WidgetFailed, WidgetSkeleton } from "./widget-block";

/**
 * How a Clot's reply is drawn. Raw HTML is not rendered (react-markdown leaves it out), links open in a new tab and carry
 * no opener, and an image is shown as a link rather than loaded: nothing in a reply can make the browser call out by itself.
 */
const components: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-primary-ink underline underline-offset-2 hover:no-underline">
      {children}
    </a>
  ),
  img: ({ src, alt }) => {
    const href = typeof src === "string" ? src : undefined;
    return href ? (
      <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-primary-ink underline underline-offset-2 hover:no-underline">
        {alt || href}
      </a>
    ) : (
      <span>{alt}</span>
    );
  },
  p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0">{children}</p>,
  ul: ({ className, children }) => <ul className={cn(PROSE.ul, className?.includes("contains-task-list") && "list-none pl-0")}>{children}</ul>,
  ol: ({ start, children }) => (
    <ol start={start} className={PROSE.ol}>
      {children}
    </ol>
  ),
  li: ({ children }) => <li className={PROSE.li}>{children}</li>,
  h1: ({ children }) => <h3 className="mt-4 mb-1 text-section first:mt-0">{children}</h3>,
  h2: ({ children }) => <h3 className="mt-4 mb-1 text-section first:mt-0">{children}</h3>,
  h3: ({ children }) => <h3 className="mt-3 mb-1 text-chat font-semibold first:mt-0">{children}</h3>,
  h4: ({ children }) => <h4 className="mt-3 mb-1 text-chat font-semibold first:mt-0">{children}</h4>,
  h5: ({ children }) => <h4 className="mt-3 mb-1 text-chat font-semibold first:mt-0">{children}</h4>,
  h6: ({ children }) => <h4 className="mt-3 mb-1 text-chat font-semibold first:mt-0">{children}</h4>,
  blockquote: ({ children }) => <blockquote className={PROSE.blockquote}>{children}</blockquote>,
  hr: () => <hr className="my-4 border-border" />,
  pre: ({ children }) => <pre className={PROSE.pre}>{children}</pre>,
  code: ({ className, children }) => <code className={className ? cn("font-mono", className) : PROSE.code}>{children}</code>,
  table: ({ children }) => (
    <div className="my-2 max-w-full overflow-x-auto">
      <table className="w-full border-collapse text-body">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border border-border bg-muted px-2 py-1 text-left font-semibold">{children}</th>,
  td: ({ children }) => <td className="border border-border px-2 py-1">{children}</td>,
};

/**
 * What turns the ```claritee fences of a Clot's reply into widgets. Only a Clot's own message passes it, so a fence in a note,
 * an ask, a message of the user's or quoted outsider text stays code. `blocks` is what the daemon made of each fence: a fence it has
 * not passed is never drawn, and one with no entry at all is shown as the code it is.
 */
export interface Widgets {
  clot: string;
  messageId: string;
  blocks: WidgetBlock[] | undefined;
  /** The reply is still being written: an open or closed fence is a skeleton until the daemon has checked it. */
  streaming: boolean;
  /** A widget the setup chat replaced: it is drawn locked and empty. */
  withdrawn?: boolean;
}

type Props = Omit<ComponentProps<typeof ReactMarkdown>, "components" | "remarkPlugins" | "children"> & { text: string; className?: string; widgets?: Widgets; /** The user's own message: its line breaks are kept and HTML in it is shown as the text it is. */ typed?: boolean };

interface Node {
  type: string;
  children?: Node[];
}
const htmlAsText = () => (tree: Node) => {
  const walk = (node: Node) => {
    if (node.type === "html") node.type = "text";
    node.children?.forEach(walk);
  };
  // A block of HTML stands where a block does, so it is given a paragraph to be text in.
  tree.children = tree.children?.map((node) => (node.type === "html" ? { type: "paragraph", children: [node] } : node));
  walk(tree);
};

/** The ```claritee fence a `pre` node is, by where it starts in the text, and the widget it stands for. */
function widgetFor(node: unknown, text: string, w: Widgets): React.ReactNode | undefined {
  const pre = node as { position?: { start?: { offset?: number } }; children?: { properties?: { className?: string[] } }[] } | undefined;
  if (!pre?.children?.[0]?.properties?.className?.includes("language-claritee")) return undefined;
  const offset = pre.position?.start?.offset;
  const fence = offset === undefined ? undefined : findFences(text).find((f) => offset >= f.start && offset <= f.end);
  if (!fence) return undefined;
  if (w.streaming) return <WidgetSkeleton />;
  const block = w.blocks?.find((b) => b.index === fence.index);
  if (!block) return undefined;
  if (block.status === "ok") return <WidgetBlockView clot={w.clot} messageId={w.messageId} block={block} source={fence.source} withdrawn={w.withdrawn} />;
  if (block.status === "retrying") return <WidgetSkeleton />;
  return <WidgetFailed source={fence.source} />;
}

export const Markdown = memo(function Markdown({ text, className, widgets, typed, ...rest }: Props) {
  // The `pre` renderer keeps one identity for the life of the message and reads the latest text and blocks from a ref. A new function
  // for every render would make React remount each widget, and a streamed delta elsewhere would reset its inputs.
  const latest = useRef({ text, widgets });
  latest.current = { text, widgets };
  const withWidgets = useMemo<Components>(
    () => ({
      ...components,
      pre: (props) => {
        const { text: current, widgets: w } = latest.current;
        return (w ? widgetFor(props.node, current, w) : undefined) ?? (components.pre as (p: typeof props) => React.ReactNode)(props);
      },
    }),
    [],
  );
  return (
    <div className={cn("text-chat break-words [overflow-wrap:anywhere]", className)}>
      <ReactMarkdown remarkPlugins={typed ? [remarkGfm, remarkBreaks, htmlAsText] : [remarkGfm]} components={withWidgets} skipHtml {...rest}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
