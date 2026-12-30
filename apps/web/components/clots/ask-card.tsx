"use client";

import Image from "next/image";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowBendUpLeftIcon, ChatCircleIcon, CheckCircleIcon, ClockCountdownIcon, SpinnerIcon, WarningCircleIcon, XCircleIcon, type Icon } from "@phosphor-icons/react";
import type { AskCard as AskCardData, AskResult, AskSnapshot, PublicationView } from "@clots/ui-api-schemas";
import { OpenBrowserButton } from "@/components/browser/open-browser-button";
import { LaptopNote } from "@/components/browser/phone-thumbnail";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { useAppState } from "./app-state";
import { Timer, useNow } from "./timer";
import { timerView } from "@/lib/timer";
import { CHOICE_CARD_RADIUS, ChoiceForm } from "./choice-form";
import { CodeBlock } from "./code-block";
import { DiffBlock } from "./diff-block";
import { useDiscuss } from "./discussion";
import { InlineCode } from "./inline-code";
import { PublicationStatus } from "./project-change";
import { ProposalForm } from "./proposal-form";
import { useAnswer } from "./use-answer";

/** The icon for how an ask ended. A row closed before results were kept has none, and reads as approved. */
const RESULT_ICONS: Record<AskResult, Icon> = {
  approved: CheckCircleIcon,
  declined: XCircleIcon,
  timed_out: ClockCountdownIcon,
  failed: WarningCircleIcon,
  feedback: ChatCircleIcon,
  withdrawn: ArrowBendUpLeftIcon,
};

/** The ask answered from inside its card, whose line takes the focus the card had when it folds. */
let focusedAnswer: number | undefined;

/** Lets go of that focus, when the answer failed or its chat was left. */
export const forgetAnswerFocus = () => {
  focusedAnswer = undefined;
};

/** What a card that has ended shows: one quiet line, as the activity lines do. */
export function AskOutcome({ text, result, askId, publication }: { text: string; result?: AskResult; askId?: number; publication?: PublicationView }) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (askId === undefined || askId !== focusedAnswer) return;
    focusedAnswer = undefined;
    // The card's buttons are gone, which leaves the focus on the page's body. It is not taken from anywhere else.
    if (document.activeElement === document.body) line.current?.focus({ preventScroll: true });
  }, [askId]);
  const ResultIcon = RESULT_ICONS[result ?? "approved"];
  // An approved change to a project has one line, which says where it stands.
  if (publication) return <PublicationStatus ref={line} publication={publication} />;
  return (
    <p ref={line} tabIndex={-1} className="flex items-center gap-2 rounded-sm text-label leading-normal font-normal text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring" data-ask-outcome data-ask-result={result ?? "approved"}>
      <ResultIcon size={16} aria-hidden className="shrink-0" />
      {text}
    </p>
  );
}

/** A picture the daemon took for the card (the page around what a Clot wants to click), in a box of a fixed shape so nothing jumps when it loads. */
export function AskImage({ image }: { image: NonNullable<AskSnapshot["view"]["image"]> }) {
  return (
    <span className="relative block aspect-3/2 w-full max-w-150 overflow-hidden rounded-control border bg-muted" data-ask-image>
      <Image src={`/api/d/files/${encodeURIComponent(image.file)}`} alt={image.alt} fill sizes="(min-width: 768px) 600px, 100vw" unoptimized className="object-contain" />
    </span>
  );
}

function Details({ view }: { view: AskSnapshot["view"] }) {
  if (view.rows.length === 0) return null;
  return (
    <>
      <p className="whitespace-pre-line text-label font-normal leading-normal text-muted-foreground md:hidden">{view.rows.filter((r) => r.label !== "Subject").map((r) => `${r.label} ${r.value}`).join("\n")}</p>
      <dl className="grid grid-cols-[minmax(76px,max-content)_1fr] gap-y-1 text-body max-md:hidden">
      {view.rows.map((row) => (
        <div key={row.label} className="contents">
          <dt className="pr-3 text-muted-foreground">{row.label}</dt>
          <dd className="min-w-0 break-words">
            {row.href ? (
              <a href={row.href} target="_blank" rel="noopener noreferrer" className="text-primary-ink underline-offset-2 hover:underline">
                {row.value}
              </a>
            ) : (
              <InlineCode text={row.value} />
            )}
          </dd>
        </div>
      ))}
      </dl>
    </>
  );
}

/**
 * An ask in a Clot's chat. Open, it shows what the Clot wants to do, how long it has before it is blocked, and buttons (a choice: its
 * questions, and how long before the Clot's picks are taken);
 * an email's text can be changed in the card. Answered, it folds into one line saying how it ended. A failed answer keeps the
 * card, with Retry; an edited email that finds the ask closed keeps its text and shows how it ended.
 */
export function AskCard({ card, focus }: { card: AskCardData; focus?: boolean }) {
  if (card.state === "closed") return <AskOutcome askId={card.id} text={card.outcome ?? "Closed"} result={card.result} />;
  if (!card.snapshot) return null;
  return <OpenAsk snapshot={card.snapshot} focus={focus} />;
}

function OpenAsk({ snapshot, focus }: { snapshot: AskSnapshot; focus?: boolean }) {
  const { connection } = useAppState();
  const discuss = useDiscuss();
  const { busy, error, outcome, send: sendAnswer, retry: retryAnswer } = useAnswer(snapshot.id);
  // Noted as the button is pressed: it is disabled while the answer is on its way, and so loses the focus.
  const noteFocus = () => {
    if (document.activeElement?.closest(`[data-ask-id="${snapshot.id}"]`)) focusedAnswer = snapshot.id;
  };
  // An answer that failed leaves the card, so there is no focus to hand on.
  useEffect(() => {
    if (error && focusedAnswer === snapshot.id) forgetAnswerFocus();
  }, [error, snapshot.id]);
  const send = (...answer: Parameters<typeof sendAnswer>) => (noteFocus(), sendAnswer(...answer));
  const retry = () => (noteFocus(), retryAnswer());
  const view = snapshot.view;
  const [body, setBody] = useState(view.body ?? "");
  // An ask with no deadline waits for the user however long that takes: it shows no countdown and never closes itself.
  const deadline = snapshot.deadline;
  const now = useNow(deadline ?? undefined);
  const closing = deadline !== null && timerView(deadline, now).state === "closing";
  const working = busy || snapshot.state === "busy";
  const off = connection === "down" || working || closing || outcome !== undefined;
  const edited = view.bodyEditable === true && body !== (view.body ?? "");
  const labels = view.labels ?? { allow: "Approve", block: "Decline" };

  const allow = () => void send(edited ? { action: "edit", body } : { action: "allow" });

  const status = (
    <>
      {outcome !== undefined ? <p className="text-body text-muted-foreground"><InlineCode text={outcome} /></p> : null}
      {closing && outcome === undefined ? (
        <p role="status" data-ask-closing className="flex items-center gap-2 text-body text-muted-foreground">
          <SpinnerIcon className="size-4 animate-spin" aria-hidden /> Closing…
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="flex flex-wrap items-center gap-x-3 text-body text-primary-ink">
          <span><InlineCode text={error} /></span>
          <Button type="button" variant="link" size="xs" disabled={connection === "down" || working} onClick={() => void retry()} className="h-auto p-0 text-primary-ink">
            Retry
          </Button>
        </p>
      ) : null}
    </>
  );

  const card = (children: ReactNode, className?: string) => (
    <Card
      role="region"
      aria-label={view.heading}
      data-ask-id={snapshot.id}
      data-ask-state={snapshot.state}
      tabIndex={-1}
      className={cn("gap-3 px-4 py-4 shadow-card outline-none focus-visible:ring-2 focus-visible:ring-ring md:gap-3.5 md:px-5 md:py-5", focus && "ring-2 ring-ring", className)}
    >
      {children}
    </Card>
  );

  // A choice is its own form: its questions, the countdown to the Clot's picks, and Ok.
  if (view.questions) {
    return card(
      <ChoiceForm
        snapshot={snapshot}
        off={off}
        working={working}
        send={(answer) => void send(answer)}
        notes={
          view.warning || outcome !== undefined || closing || error ? (
            <div className="flex flex-col gap-2">
              {view.warning ? <p className="text-caption text-muted-foreground">{view.warning}</p> : null}
              {status}
            </div>
          ) : undefined
        }
      />,
      CHOICE_CARD_RADIUS,
    );
  }

  // A memory proposal chooses whom it reaches, so it has its own choices and no countdown.
  if (view.proposal) {
    return card(
      <>
        <h2 className="text-dialog-title text-pretty break-words md:text-section md:leading-normal">{view.heading}</h2>
        {view.warning ? (
          <p role="alert" className="text-body text-primary-ink">
            <InlineCode text={view.warning} />
          </p>
        ) : null}
        <ProposalForm
          key={view.proposal.revision}
          proposal={view.proposal}
          off={off}
          working={working}
          send={(answer) => void send(answer)}
          // While the session waits to close, a card can be talked over before it is answered.
          aside={
            discuss ? (
              <Button type="button" variant="ghost" size="sm" disabled={off} aria-label={`Discuss “${view.proposal.title}”`} data-discuss={`${view.proposal.id}:${view.proposal.revision}`} onClick={() => discuss({ proposal: view.proposal!.id, revision: view.proposal!.revision, title: view.proposal!.title })} className="-ml-2 max-md:h-11">
                <ChatCircleIcon data-icon="inline-start" />
                Discuss
              </Button>
            ) : null
          }
        />
        {status}
      </>,
    );
  }

  return card(
    <>
      <div className="flex items-start justify-between gap-3">
        <h2 className="text-dialog-title text-pretty md:text-section md:leading-normal">
          <span className="max-md:hidden">{view.heading}</span>
          <span className="md:hidden">{view.shortHeading}</span>
        </h2>
        {deadline !== null ? <Timer deadline={deadline} prefix="Blocks in" className="hidden shrink-0 md:inline-flex" /> : null}
      </div>
      {view.warning ? <p className="text-caption text-muted-foreground">{view.warning}</p> : null}
      <div className="flex flex-col gap-3">
        {view.image ? <AskImage image={view.image} /> : null}
        <Details view={view} />
        {view.openBrowser ? <LaptopNote /> : null}
        {view.bodyEditable ? (
          <div>
            <Label htmlFor={`ask-body-${snapshot.id}`} className="mb-1.5 text-caption leading-normal font-semibold text-foreground-soft">
              Message, editable
            </Label>
            <Textarea id={`ask-body-${snapshot.id}`} value={body} onChange={(e) => setBody(e.target.value)} disabled={working || outcome !== undefined} className="h-37.5 resize-none px-3 py-2.5 text-base leading-[1.6] md:h-26 md:text-ui dark:border-transparent dark:bg-muted" />
            {edited ? <p className="mt-1 text-caption text-muted-foreground">Your changes are sent, and {snapshot.clot} is told what you changed.</p> : null}
          </div>
        ) : view.body !== undefined ? (
          // What a setting or a memory is now against what it would become: one block, the changed lines coloured.
          view.previous !== undefined ? (
            <DiffBlock before={view.previous} after={view.body} prose={view.bodyProse} />
          ) : (
            // In words, the daemon still sets a file or a rule's name between backticks.
            <CodeBlock prose={view.bodyProse}>{view.bodyProse ? <InlineCode text={view.body} /> : view.body}</CodeBlock>
          )
        ) : null}
      </div>
      {status}
      {view.openBrowser ? (
        // An intervention's one button: Done is in the live view's frame, so the card has no Done or Not now.
        <div className="flex">
          <OpenBrowserButton clot={snapshot.clot} askId={snapshot.id} disabled={off} />
        </div>
      ) : (
        <div className="flex gap-2.5 md:justify-between">
          <Button variant="outline" size="lg" disabled={off} onClick={() => void send({ action: "block" })} className="h-11 flex-1 md:h-9 md:flex-none">
            {labels.block}
            {deadline !== null ? <span suppressHydrationWarning className="tabular-nums text-muted-foreground md:hidden">{timerView(deadline, now).text}</span> : null}
          </Button>
          <Button size="lg" disabled={off} onClick={allow} className="h-11 flex-1 md:h-9 md:flex-none">
            {working ? <Spinner /> : null}
            {labels.allow}
          </Button>
        </div>
      )}
    </>,
  );
}
