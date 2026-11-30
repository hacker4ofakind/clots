"use client";

import { useState } from "react";
import { ArrowCounterClockwiseIcon, CheckCircleIcon, FileTextIcon, FloppyDiskIcon, GraduationCapIcon, RecordIcon, TrashIcon, WarningCircleIcon } from "@phosphor-icons/react";
import type { TeachCard as TeachCardData } from "@clots/ui-api-schemas";
import { AskOutcome } from "@/components/clots/ask-card";
import { useAppState } from "@/components/clots/app-state";
import { CodeBlock } from "@/components/clots/code-block";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api-client";
import { labelOfName } from "@/lib/clots";
import { readableError } from "@/lib/readable-error";

const lines = (text: string): number => text.replace(/\n$/, "").split("\n").length;

/** A step that is waiting on the daemon: the Clot is still recording, or still writing the skill. */
function Working({ icon, children }: { icon: "record" | "spinner"; children: string }) {
  return (
    <Card role="region" aria-label="Teach" data-teach-status={icon === "record" ? "recording" : "writing"} className="flex-row items-center gap-3 px-4.5 py-4 shadow-card">
      {icon === "record" ? <RecordIcon size={18} weight="fill" className="shrink-0 text-primary-ink" aria-hidden /> : <Spinner className="size-4 shrink-0" />}
      <p className="text-body" aria-live="polite">
        {children}
      </p>
    </Card>
  );
}

/**
 * A taught task in the chat. Recording and writing show what is going on; once the skill is ready the card shows its name, what it
 * does, what the dry run did and the actual SKILL.md (folded), with Save, Redo and Discard. It is not an ask: it has no timer. What
 * has ended folds to one quiet line, as an ask's card does.
 */
export function TeachCard({ card, clot }: { card: TeachCardData; clot: string }) {
  const { connection } = useAppState();
  const [busy, setBusy] = useState<"save" | "redo" | "discard">();
  const [error, setError] = useState<string>();

  const run = async (what: "save" | "redo" | "discard") => {
    setBusy(what);
    setError(undefined);
    try {
      await api(`/teach/${encodeURIComponent(card.id)}/${what}`, { method: "POST", body: {} });
    } catch (e) {
      setError(readableError(e, what === "save" ? "That skill could not be saved." : what === "redo" ? "Recording could not start again." : "That could not be discarded."));
    } finally {
      setBusy(undefined);
    }
  };

  if (card.status === "recording") return <Working icon="record">Recording a task. Do it in the browser, then press Stop.</Working>;
  if (card.status === "writing") return <Working icon="spinner">{`${labelOfName(clot)} is writing the skill and trying it in the browser. It stops before anything that would be sent or changed.`}</Working>;
  if (card.status === "saved") return <AskOutcome text={`Saved the skill${card.skillName ? ` ${card.skillName}` : ""} for ${card.scope === "all" ? "every Clot" : "this Clot"}.`} result="approved" />;
  if (card.status === "discarded") return <AskOutcome text="Discarded the recording." result="declined" />;
  if (card.status === "redone") return <AskOutcome text="Recording again." result="withdrawn" />;

  const off = busy !== undefined || connection === "down";
  const ready = card.status === "ready";
  return (
    <Card role="region" aria-label={card.skillName ?? "Teach"} data-teach-status={card.status} className="gap-3.5 px-4.5 py-4.5 shadow-card md:p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="min-w-0 text-section text-pretty">{ready && card.skillName ? card.skillName : "Teach"}</h2>
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-caption text-foreground-soft">
          <GraduationCapIcon size={14} aria-hidden />
          {card.scope === "all" ? "Saves to every Clot" : "Saves to this Clot"}
        </span>
      </div>
      {card.problem ? (
        <p role="alert" className="flex items-start gap-2 text-body text-primary-ink">
          <WarningCircleIcon size={18} className="mt-0.5 shrink-0" aria-hidden />
          {card.problem}
        </p>
      ) : null}
      {card.summary ? <p className="text-chat text-pretty">{card.summary}</p> : null}
      {ready && card.report ? (
        <p className="flex items-start gap-2 text-body text-muted-foreground">
          <CheckCircleIcon size={18} className="mt-0.5 shrink-0 text-highlight-ink" aria-hidden />
          <span className="whitespace-pre-line">{card.report}</span>
        </p>
      ) : null}
      {card.skillMd ? (
        <Accordion type="single" collapsible>
          <AccordionItem value="skill" className="border-b-0">
            <AccordionTrigger className="items-center py-1.5">
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <FileTextIcon size={16} aria-hidden />
                <span className="font-mono text-code">SKILL.md</span>
                <span className="ml-auto pr-2 text-caption font-normal text-muted-foreground">{lines(card.skillMd)} lines</span>
              </span>
            </AccordionTrigger>
            <AccordionContent className="pb-0">
              <CodeBlock>{card.skillMd}</CodeBlock>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : null}
      {error ? (
        <p role="alert" className="text-body text-primary-ink">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-2">
        <Button variant="ghost" className="text-primary-ink" disabled={off} onClick={() => void run("discard")}>
          <TrashIcon /> Discard
        </Button>
        <div className="flex gap-2">
          <Button variant="outline" disabled={off} onClick={() => void run("redo")}>
            <ArrowCounterClockwiseIcon /> Redo
          </Button>
          {ready ? (
            <Button data-primary disabled={off} onClick={() => void run("save")}>
              <FloppyDiskIcon /> Save
            </Button>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
