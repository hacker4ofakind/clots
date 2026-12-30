"use client";

import { Fragment, useId, useState } from "react";
import Link from "next/link";
import { ArrowCounterClockwiseIcon, CaretRightIcon, CheckIcon, CopyIcon, InfoIcon } from "@phosphor-icons/react";
import { toast } from "sonner";
import { discussionOf, handoffOf, type Discussion, type HandoffNote as Handoff, type MessageView } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { motion, AnimatePresence, useReducedMotion } from "motion/react";
import { labelOfName } from "@/lib/clots";
import { cn } from "@/lib/utils";
import { useAppState } from "./app-state";
import { AttachmentThumb } from "./attachment-thumb";
import type { Item } from "./chat-items";
import { ClotIcon, NamedIcon } from "./clot-icon";
import { InlineCode } from "./inline-code";
import { Markdown } from "./markdown";
import { PublicationLink, publicationOf } from "./project-change";

/** Copies a reply as the Clot wrote it, Claritee widget fences included, and shows a tick for two seconds. */
export function CopyReply({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("Could not copy. Select the text and copy it by hand.");
    }
  };
  return (
    <Button variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={copied ? "Copied" : "Copy reply"} onClick={() => void copy()}>
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}

/** A line of what the Clot did between its messages, or the summary of a turn's files and commands. */
export function Activity({ message }: { message: MessageView }) {
  const data = message.data as { type?: string; icon?: string; files?: { path: string; added: number; removed: number }[]; commands?: string[] } | null;
  if (data?.type === "summary") {
    const files = data.files ?? [];
    const commands = data.commands ?? [];
    return (
      <details className="text-label leading-normal font-normal text-muted-foreground">
        <summary className="cursor-pointer select-none">
          {files.length > 0 ? `${files.length} file${files.length === 1 ? "" : "s"} changed` : ""}
          {files.length > 0 && commands.length > 0 ? ", " : ""}
          {commands.length > 0 ? `${commands.length} command${commands.length === 1 ? "" : "s"} run` : ""}
        </summary>
        <ul className="mt-1 flex flex-col gap-0.5 font-mono text-code">
          {files.map((f) => (
            <li key={f.path}>
              <span className="text-highlight-ink">+{f.added}</span> <span className="text-primary-ink">-{f.removed}</span> {f.path}
            </li>
          ))}
          {commands.map((c, i) => (
            <li key={i} className="truncate">
              {c.split("\n")[0]}
            </li>
          ))}
        </ul>
      </details>
    );
  }
  return (
    <p className="flex min-w-0 items-center gap-2 text-label leading-normal font-normal text-muted-foreground [overflow-wrap:anywhere]">
      {data?.icon ? <NamedIcon name={data.icon} size={16} className="shrink-0" /> : null}
      <span className="min-w-0"><InlineCode text={message.text} /></span>
    </p>
  );
}

/** A note's text as blocks: each run of `- ` lines is one list, and the lines between stay as they are. */
function noteBlocks(text: string): (string | string[])[] {
  const blocks: (string | string[])[] = [];
  for (const line of text.split("\n")) {
    const last = blocks[blocks.length - 1];
    const item = line.startsWith("- ") ? line.slice(2) : undefined;
    if (item !== undefined) {
      if (Array.isArray(last)) last.push(item);
      else blocks.push([item]);
    } else if (typeof last === "string") blocks[blocks.length - 1] = `${last}\n${line}`;
    else blocks.push(line);
  }
  return blocks;
}

/** A note's line: `backticked` parts as code, and each https address outside them as a link that shows all of it. */
function NoteLine({ text }: { text: string }) {
  // Code spans are taken whole first: an address inside one is part of a command, and splitting there would break the span.
  return text.split(/(`[^`\n]+`)/).map((span, i) =>
    i % 2 === 1 ? (
      <InlineCode key={i} text={span} />
    ) : (
      // The punctuation that ends a sentence is not part of the address before it.
      <Fragment key={i}>
        {span.split(/(https:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]])/).map((part, j) =>
          j % 2 === 1 ? (
            <a key={j} href={part} target="_blank" rel="noopener noreferrer nofollow" className="break-all text-primary-ink underline underline-offset-2 hover:no-underline">
              {part}
            </a>
          ) : (
            <Fragment key={j}>{part}</Fragment>
          ),
        )}
      </Fragment>
    ),
  );
}

/** A centred system line (the context limit, a pause), or the folded recap a new session starts with. */
export function Note({ message, linked }: { message: MessageView; /** The change's own line, with its link, is in the chat. */ linked?: boolean }) {
  const handoff = handoffOf(message);
  if (handoff !== undefined) return <HandoffNote handoff={handoff} text={message.text} />;
  const recap = (message.data as { recap?: boolean } | null)?.recap === true;
  if (!recap) {
    // A note of several lines (an import's summary) keeps them, and reads from the left.
    const lines = message.text.includes("\n");
    const publication = publicationOf(message.data);
    return (
      <div className={cn("flex max-w-full min-w-0 gap-1.5 self-center py-1 text-caption [overflow-wrap:anywhere] leading-normal font-normal text-muted-foreground", lines ? "items-start text-left" : "items-center text-center")}>
        <InfoIcon size={16} className={cn("shrink-0", lines && "mt-0.5")} aria-hidden />
        <div className="min-w-0 flex-1">
          {noteBlocks(message.text).map((block, i) =>
            Array.isArray(block) ? (
              <ul key={i} className="list-disc pl-4">
                {block.map((item, j) => (
                  <li key={j}>
                    <NoteLine text={item} />
                  </li>
                ))}
              </ul>
            ) : (
              <p key={i} className="whitespace-pre-line">
                <NoteLine text={block} />
              </p>
            ),
          )}
          {publication && !linked ? <PublicationLink publication={publication} /> : null}
        </div>
      </div>
    );
  }
  const [first, ...rest] = message.text.split("\n\n");
  const body = rest.join("\n\n") || first || "";
  return <Recap body={body} />;
}

/** The recap's lines, one unit each: a list item on its own, any other block whole. They fade in one after another. */
export function recapLines(body: string): string[] {
  const listItem = /^\s*([-*]|\d+\.)\s/;
  return body
    .split(/\n{2,}/)
    .flatMap((block) => {
      const lines = block.split("\n").filter((l) => l.trim() !== "");
      return lines.length > 1 && lines.every((l) => listItem.test(l)) ? lines : [block];
    })
    .filter((b) => b.trim() !== "");
}

/** A caret that turns a quarter when its fold is open. */
function Caret({ open }: { open: boolean }) {
  const reduce = useReducedMotion();
  return (
    <motion.span className="inline-flex" animate={{ rotate: open ? 90 : 0 }} transition={{ duration: reduce ? 0 : 0.2, ease: "easeOut" }}>
      <CaretRightIcon aria-hidden />
    </motion.span>
  );
}

/** What a folded note opens to: the height opens smoothly (the conversation below moves with it) and the lines fade in one after another. */
function Unfolded({ id, open, body }: { id: string; open: boolean; body: string }) {
  const reduce = useReducedMotion();
  const lines = recapLines(body);
  return (
    <AnimatePresence initial={false}>
      {open ? (
        <motion.div
          key="folded"
          id={id}
          className="w-full overflow-hidden"
          initial={{ height: 0 }}
          animate={{ height: "auto" }}
          exit={{ height: 0 }}
          transition={{ duration: reduce ? 0 : 0.32, ease: [0.22, 1, 0.36, 1] }}
        >
          <div className="mx-auto max-w-full pt-2 text-left text-body text-foreground">
            {lines.map((line, i) => (
              <motion.div key={i} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: reduce ? 0 : 0.12 } }} transition={{ duration: reduce ? 0 : 0.19, delay: reduce ? 0 : 0.03 + Math.min(i, 10) * 0.015 }}>
                <Markdown text={line} />
              </motion.div>
            ))}
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

/**
 * The folded recap a new session starts with. It stays centred when opened: the button is centred above a text block of its own, the
 * caret turns, the height opens smoothly (the conversation below moves with it) and the lines fade in one after another.
 */
function Recap({ body }: { body: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="flex w-full flex-col items-center text-caption text-muted-foreground" data-recap>
      <Button variant="ghost" size="xs" className="text-foreground-soft" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
        <Caret open={open} />
        New session. Recap of the previous one
      </Button>
      <Unfolded id={id} open={open} body={body} />
    </div>
  );
}

/** What a hand-over note says: a task handed over or the report that came back, from the side of the Clot whose chat it is in. */
export function handoffLabel(handoff: Handoff): string {
  const other = labelOfName(handoff.side === "to" ? handoff.to : handoff.from);
  if (handoff.kind === "report") return handoff.side === "to" ? `Forwarded the report to ${other}` : `${other} replied`;
  return handoff.side === "to" ? `Handed work off to ${other}` : `${other} gave a task`;
}

/** The look of the words of a hand-over note, the size of a ghost button's of the same height. */
const LEAD = "inline-flex h-6 items-center gap-1.5 px-2 text-xs text-foreground-soft";

/**
 * Work one Clot handed to another, and the report that came back, in the chat of each. It is the recap's note with the other Clot's
 * icon in place of the info icon: "Handed work off to Truecast" in the giver's chat and "Chief of Staff gave a task" in the receiver's;
 * "Truecast replied" in the giver's chat and "Forwarded the report to Chief of Staff" in the receiver's. The caret unfolds what was sent,
 * as the recap's does (not on the note of the Clot that wrote the report: its text is the message above it); the icon and the words open the other Clot's chat.
 */
function HandoffNote({ handoff, text }: { handoff: Handoff; text: string }) {
  const { clots } = useAppState();
  const [open, setOpen] = useState(false);
  const id = useId();
  const other = handoff.side === "to" ? handoff.to : handoff.from;
  const clot = clots.find((c) => c.name === other);
  const label = handoffLabel(handoff);
  // The Clot that wrote a report has it in its own chat just above: there the note only points at the Clot it went to.
  const folds = !(handoff.kind === "report" && handoff.side === "to");
  const lead = (
    <>
      <ClotIcon icon={clot?.icon} noRepo={clot !== undefined && clot.repository === null} size={16} tile={16} />
      {label}
    </>
  );
  return (
    <div className="flex w-full flex-col items-center text-caption text-muted-foreground" data-handoff={handoff.side}>
      <div className="flex max-w-full items-center">
        {clot === undefined ? (
          // A Clot that was deleted has no chat to open.
          <span className={LEAD}>{lead}</span>
        ) : (
          // The ghost button's look, drawn by hand: a button would shrink the Clot's icon to the caret's size.
          <Link href={`/c/${encodeURIComponent(other)}`} className={cn(LEAD, "rounded-[min(var(--radius-md),8px)] outline-none transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50")}>
            {lead}
          </Link>
        )}
        {folds ? (
          <Button variant="ghost" size="icon-xs" className="text-foreground-soft" aria-expanded={open} aria-controls={id} aria-label={open ? "Hide what was sent" : "Show what was sent"} onClick={() => setOpen((o) => !o)}>
            <Caret open={open} />
          </Button>
        ) : null}
      </div>
      {folds ? <Unfolded id={id} open={open} body={text} /> : null}
    </div>
  );
}

/** What became of a message about a memory card. */
export function discussionLabel(about: Discussion): string {
  if (about.status === "revised") return `Revised “${about.title}”`;
  if (about.status === "queued") return "Queued for next session — card unchanged";
  if (about.status === "answered") return `Discussed “${about.title}”`;
  return `Discussing “${about.title}”`;
}

/**
 * The user's own message: a muted bubble on the right, with its pictures, and Retry when it did not go. With `onRewind` there is a quiet
 * "Rewind to here" button under it: shown on hover and on keyboard focus with a pointer, always on a touch screen.
 */
export function UserBubble({ item, onRetry, dimmed, onRewind, rewinding }: { item: Item; onRetry: () => void; dimmed: boolean; onRewind?: () => void; rewinding?: boolean }) {
  const { message } = item;
  const about = discussionOf(message);
  const sources = item.images ?? Array.from({ length: message.images }, (_, i) => `/api/d/clots/${encodeURIComponent(message.clot)}/messages/${message.id}/images/${i}`);
  return (
    <div className={cn("group/bubble flex w-full flex-col items-end gap-1", dimmed && "opacity-55")} data-message-kind="user">
      <div className={cn("max-w-3/4 rounded-card bg-muted px-3.5 py-2.5 text-chat", item.status === "sending" && "opacity-70")}>
        {sources.length > 0 ? (
          <div className="mb-2 flex flex-wrap gap-2">
            {sources.map((src, i) => (
              <AttachmentThumb key={i} src={src} sizes="240px" className="aspect-4/3 w-60 max-w-full" />
            ))}
          </div>
        ) : null}
        {/* The bubble is the muted fill, so code in it takes the card's. */}
        {message.text ? <Markdown typed text={message.text} className="[&_code]:bg-card [&_pre]:bg-card [&_pre_code]:bg-transparent" /> : null}
      </div>
      {about ? (
        <p className="max-w-3/4 text-right text-caption text-muted-foreground" data-discussion={about.status}>
          {discussionLabel(about)}
        </p>
      ) : null}
      {onRewind ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Rewind to here"
          disabled={rewinding}
          onClick={onRewind}
          className="text-muted-foreground opacity-0 transition-opacity group-hover/bubble:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
        >
          <ArrowCounterClockwiseIcon />
        </Button>
      ) : null}
      {item.status === "failed" ? (
        <p className="flex items-center gap-2 text-caption text-primary-ink" role="alert">
          Not sent.
          <Button type="button" variant="link" size="xs" onClick={onRetry} className="h-auto p-0 text-primary-ink">
            Retry
          </Button>
        </p>
      ) : null}
    </div>
  );
}
