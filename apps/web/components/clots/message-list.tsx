"use client";

import { Fragment, useEffect, useMemo } from "react";
import { handoffOf, type AskSnapshot, type MessageView } from "@clots/ui-api-schemas";
import { isBrowserActivity, PhoneThumbnail, useLatestFrame } from "@/components/browser/phone-thumbnail";
import { TeachCard } from "@/components/browser/teach-card";
import { cn } from "@/lib/utils";
import { AskCard, AskOutcome, forgetAnswerFocus } from "./ask-card";
import { publicationOf } from "./project-change";
import { endedOutcomes, stampedIds, time, type Ended, type Item } from "./chat-items";
import { Activity, CopyReply, Note, UserBubble } from "./chat-parts";
import { Markdown } from "./markdown";
import { OnboardingCard } from "./onboarding-card";
import { SetupCard } from "./setup";
import { Withdrawn } from "./setup/frame";
import { WorkerCard } from "./worker-card";

/** Which approved change a message is about, when it is about one. */
const changeOf = (m: MessageView): string | undefined => {
  const p = publicationOf(m.data);
  return p && `${p.proposal}:${p.revision}`;
};

/**
 * Every message of a chat, one renderer per kind. What an earlier session said stays, dimmed: the Clot no longer sees it. An ask that
 * has ended is one quiet line saying how, and the daemon's own note of the same words is left out so it is not read twice.
 */
export function MessageList({ items, openAsks, outcomes, focusAsk, onRetry, onRewind, rewinding }: { items: Item[]; openAsks: AskSnapshot[]; outcomes: Record<number, Ended>; focusAsk: number | undefined; onRetry: (id: string) => void; onRewind?: (id: string) => void; rewinding?: boolean }) {
  const stamped = useMemo(() => stampedIds(items), [items]);
  const ended = useMemo(() => endedOutcomes(items, outcomes), [items, outcomes]);
  const endings = useMemo(() => new Set([...ended.values()].map((e) => e.text)), [ended]);
  const currentSession = [...items].reverse().find((i) => i.message.sessionId !== null)?.message.sessionId;
  // The changes whose folded card is here: that one line follows them, so a message saying the same again is left out.
  const followed = useMemo(() => new Set(items.flatMap(({ message }) => (message.kind === "ask" && ended.has(Number(message.ref)) ? (changeOf(message) ?? []) : []))), [items, ended]);
  // What needs the owner is still said, at the time it happens.
  const linked = (m: MessageView) => followed.has(changeOf(m) ?? "");
  const repeats = (m: MessageView) => publicationOf(m.data)?.tone !== "attention" && linked(m);
  const older = (m: MessageView) => currentSession !== undefined && m.sessionId !== null && m.sessionId !== currentSession;

  const frame = useLatestFrame(items[0]?.message.clot);
  const chat = items[0]?.message.clot;
  // An answer given in a chat that was left takes no focus when the user comes back.
  useEffect(() => forgetAnswerFocus, [chat]);
  // On a phone the latest browser activity gets a thumbnail under its run of activity rows.
  const thumbnailAfter = useMemo(() => {
    const last = items.findLastIndex((i) => i.message.kind === "activity" && isBrowserActivity(i.message.data));
    if (last < 0) return undefined;
    let end = last;
    while (items[end + 1]?.message.kind === "activity") end++;
    return items[end]!.message.id;
  }, [items]);

  return (
    <>
      {items.map((item) => {
        const { message } = item;
        if (message.id === thumbnailAfter) {
          return (
            <Fragment key={message.id}>
              <Activity message={message} />
              <PhoneThumbnail clot={message.clot} frame={frame} />
            </Fragment>
          );
        }
        switch (message.kind) {
          case "user":
            // A message of an earlier session has nothing to be rewound into, and one not sent yet is not in the session.
            return <UserBubble key={message.id} item={item} dimmed={older(message)} onRetry={() => onRetry(message.id)} onRewind={onRewind && !older(message) && item.status === undefined && message.data?.setup !== true ? () => onRewind(message.id) : undefined} rewinding={rewinding} />;
          case "clot": {
            // A scripted widget of the setup chat that was posted again says so, and is not used.
            const scripted = message.data?.setup === true;
            const withdrawn = scripted && message.data?.state === "withdrawn";
            return (
              <div key={message.id} className={cn("flex flex-col gap-2.5", (older(message) || withdrawn) && "opacity-55")} data-message-kind="clot" data-streaming={item.streaming ? "true" : undefined} data-setup-message={scripted ? message.id : undefined} data-state={scripted ? String(message.data?.state) : undefined}>
                <Markdown text={message.text} widgets={{ clot: message.clot, messageId: message.id, blocks: message.blocks, streaming: item.streaming === true, withdrawn }} />
                {withdrawn ? <Withdrawn skipped={message.data?.skipped === true} /> : null}
                {stamped.has(message.id) ? (
                  <div className="flex items-center gap-1">
                    <CopyReply text={stamped.get(message.id)!} />
                    <span className="text-caption font-normal text-muted-foreground">{time(message.createdAt)}</span>
                  </div>
                ) : null}
              </div>
            );
          }
          case "activity":
            return <Activity key={message.id} message={message} />;
          case "note":
            return repeats(message) || (endings.has(message.text) && handoffOf(message) === undefined) ? null : <Note key={message.id} message={message} linked={linked(message)} />;
          case "workers":
            return item.workers ? <WorkerCard key={message.id} workers={item.workers} /> : null;
          case "teach":
            return item.teach ? <TeachCard key={message.id} clot={message.clot} card={item.teach} /> : null;
          case "onboarding":
            return <OnboardingCard key={message.id} message={message} />;
          case "setup":
            return <SetupCard key={message.id} message={message} />;
          case "ask": {
            const id = Number(message.ref);
            const open = openAsks.find((a) => a.id === id);
            if (open) return <AskCard key={message.id} card={{ id, state: open.state, snapshot: open }} focus={focusAsk === id} />;
            const done = ended.get(id);
            return done !== undefined ? <AskOutcome key={message.id} askId={id} text={done.text} result={done.result} publication={publicationOf(message.data)} /> : null;
          }
        }
      })}
    </>
  );
}
