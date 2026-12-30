"use client";

import { useMemo, useState } from "react";
import type { AskAnswerBody, AskSnapshot } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Questionnaire, QuestionnaireChoice, QuestionnaireChoiceDescription, QuestionnaireChoices, QuestionnaireItem, QuestionnaireTitle } from "@/components/ui/questionnaire";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { CodeBlock } from "./code-block";
import { DiffBlock } from "./diff-block";
import { InlineCode, ProseText } from "./inline-code";
import { ProjectChange } from "./project-change";

type Proposal = NonNullable<AskSnapshot["view"]["proposal"]>;
type Choice = Proposal["choices"][number];
type Change = NonNullable<Choice["changes"]>[number];
/** What can be picked: refusing, or one of the scopes. */
type Pick = "deny" | Choice["scope"];

/** What refusing does, as a scope's consequence says what saving does. */
export const DENY_CONSEQUENCE = "Nothing is saved, and this is not proposed again unless you ask.";
/** On a change made halfway, what is written already stays: declining stops the rest, and undo takes the whole back. */
export const DENY_PARTLY_CONSEQUENCE = "Nothing more is saved, and what is already written stays. This is not proposed again unless you ask.";

/** The words a choice would leave, against those there now when there are any. */
function Wording({ choice }: { choice: Choice }) {
  if (choice.previous !== undefined) return <DiffBlock before={choice.previous} after={choice.body} prose />;
  return (
    <CodeBlock prose>
      <ProseText text={choice.body} />
    </CodeBlock>
  );
}

interface Group {
  change: Change;
  /** The choices that write exactly this, each with what it calls it. */
  rows: { label: string; title: string }[];
}

/** Each thing a change writes, once, with the choices that write it: the same detail is shown once. */
function grouped(choices: Choice[]): Group[] {
  const groups = new Map<string, Group>();
  for (const choice of choices) {
    for (const change of choice.changes ?? []) {
      const key = JSON.stringify([change.where, change.before, change.after]);
      const group = groups.get(key) ?? { change, rows: [] };
      group.rows.push({ label: choice.label, title: change.title });
      groups.set(key, group);
    }
  }
  return [...groups.values()];
}

/**
 * The files, rules and subscriptions a setup change writes, each with its full before and after. Words are read in the page's
 * own face; commands, code and paths in the mono one. Nothing here is rendered as anything but text.
 */
function Changes({ choices, titles }: { choices: Choice[]; titles: Map<string, string> }) {
  return (
    <ul className="flex flex-col gap-3" data-proposal-changes>
      {grouped(choices).map(({ change, rows: all }, i) => {
        // What a choice calls its files is said once, in its row below; a file names it only where it differs from that.
        const rows = all.filter((row) => row.title !== titles.get(row.label));
        // One name for it when every choice writes it under the same one; else each choice's own.
        const same = rows.length === choices.length && rows.every((row) => row.title === rows[0]!.title);
        return (
          <li key={i} className="flex min-w-0 flex-col gap-1" data-proposal-change>
            <p className="text-body break-words">
              {change.where !== undefined ? <code className="font-mono text-code break-all">{change.where}</code> : null}
              {rows.length === 0 ? null : same ? (
                <span className="block font-medium">
                  <InlineCode text={change.title} />
                </span>
              ) : (
                rows.map((row) => (
                  <span key={row.label} className="block">
                    <span className="text-muted-foreground">{row.label}: </span>
                    <InlineCode text={row.title} />
                  </span>
                ))
              )}
            </p>
            {/* A file's closing newline is not a line of it. */}
            <DiffBlock before={(change.before ?? "").trimEnd()} after={(change.after ?? "").trimEnd()} prose={!change.code} focusable />
          </li>
        );
      })}
    </ul>
  );
}

/**
 * What each choice calls the files it writes: the name most of them carry ("Home's own skill"). Said once, in the choice's row, so a
 * skill of many files does not repeat it under each. Only a card of a change across formats has any.
 */
function commonTitles(choices: Choice[]): Map<string, string> {
  const common = new Map<string, string>();
  for (const choice of choices) {
    const counts = new Map<string, number>();
    for (const change of choice.changes ?? []) if (change.where !== undefined) counts.set(change.title, (counts.get(change.title) ?? 0) + 1);
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (best !== undefined) common.set(choice.label, best[0]);
  }
  return common;
}

/** One thing to pick, with what it does: a questionnaire row. */
interface Option {
  pick: Pick;
  label: string;
  /** What the files it writes are called (most of them), when the card lists many. */
  title?: string;
  consequence: string;
  file?: string;
  /** Its wording, only when it differs from the one the card shows. */
  wording?: string;
  coverage?: Choice["coverage"];
  activation?: string;
}

/**
 * A memory proposal's part of its card: why, the wording, whom it is recommended for, and the choice among Deny and the scopes.
 * A pick is carried out only by Confirm, Deny as well as a scope, and nothing is picked until the user picks. Picking changes
 * nothing in the card's size: what each option does is in the option, never in a line that appears.
 *
 * The choice is a questionnaire whose rows say what they do. The recommended row is the emphasised one; Confirm is apart at the far right.
 */
export function ProposalForm({ proposal, off, working, send, aside }: { proposal: Proposal; off: boolean; working: boolean; send: (answer: AskAnswerBody) => void; /** What shares Confirm's line, at its left. */ aside?: React.ReactNode }) {
  const [picked, setPicked] = useState<Pick>();
  const recommended = proposal.choices.find((c) => c.scope === proposal.recommended);
  // The card shows one wording, the recommended scope's, whatever is picked.
  const shown = recommended ?? proposal.choices[0]!;
  // A change across formats shows what each file holds, rather than one memory's wording and name.
  const { project } = proposal;
  const setup = proposal.choices.some((c) => c.changes !== undefined);
  const titles = useMemo(() => commonTitles(proposal.choices), [proposal.choices]);
  const options: Option[] = [
    { pick: "deny", label: "Deny", consequence: proposal.deny ?? (proposal.partly ? DENY_PARTLY_CONSEQUENCE : DENY_CONSEQUENCE) },
    ...proposal.choices.map(
      (c): Option => ({
        pick: c.scope,
        label: c.label,
        consequence: c.consequence,
        ...(project ? {} : setup ? { title: titles.get(c.label), coverage: c.coverage, activation: c.activation } : { file: c.file, ...(c.body === shown.body && c.previous === shown.previous ? {} : { wording: c.body }) }),
      }),
    ),
  ];
  const confirm = () => {
    if (off || picked === undefined) return;
    send(picked === "deny" ? { action: "deny", revision: proposal.revision } : { action: "apply", scope: picked, revision: proposal.revision });
  };

  return (
    <>
      <p className="text-chat break-words">
        <InlineCode text={proposal.reason} />
      </p>
      {project ? <ProjectChange project={project} /> : setup ? <Changes choices={proposal.choices} titles={titles} /> : <Wording choice={shown} />}
      {/* One column of labels and one of values, so the values share a left edge at every width. */}
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 text-label font-normal leading-normal md:text-body md:leading-normal">
        {setup || project ? null : (
          <>
            <dt className="text-muted-foreground">Listed as</dt>
            <dd className="break-words">
              <InlineCode text={shown.listed} />
            </dd>
          </>
        )}
        {recommended ? (
          <>
            <dt className="text-muted-foreground">Recommended</dt>
            <dd className="break-words" data-proposal-recommended>
              <span className="font-semibold">{recommended.label}</span>
              <span className="block text-muted-foreground">
                <InlineCode text={proposal.recommendedWhy} />
              </span>
            </dd>
          </>
        ) : null}
      </dl>
      <Questionnaire
        item="choice"
        onItemChange={() => undefined}
        items={[{ name: "choice" }]}
        onSubmit={(e) => {
          e.preventDefault();
          confirm();
        }}
        aria-label="Your choice"
        data-proposal-choice
      >
        <QuestionnaireItem name="choice" className="gap-1.5 [&[hidden]]:flex">
          <QuestionnaireTitle className="sr-only">Your choice</QuestionnaireTitle>
          <QuestionnaireChoices className="-mx-3">
            {options.map((option) => {
              const suggested = option.pick === proposal.recommended;
              return (
                <QuestionnaireChoice
                  key={option.pick}
                  value={option.pick}
                  checked={picked === option.pick}
                  disabled={off}
                  onChange={() => setPicked(option.pick)}
                  data-option={option.pick}
                  // The recommended row is the emphasised one, picked or not: a tint and the primary ink, never a check the user did not make.
                  className={cn(suggested && "bg-primary-soft hover:bg-primary-soft/70 [&_[data-slot=questionnaire-choice-indicator]]:border-primary")}
                >
                  <span className="font-medium">
                    {option.label}
                    {suggested ? <span className="font-medium text-primary-ink"> (Recommended)</span> : null}
                  </span>
                  <QuestionnaireChoiceDescription>
                    <Effect option={option} tinted={suggested} />
                  </QuestionnaireChoiceDescription>
                </QuestionnaireChoice>
              );
            })}
          </QuestionnaireChoices>
        </QuestionnaireItem>
        {/* Confirm is not an option: it sits apart, below the rows, at the far right. */}
        <div className="flex justify-end pt-2">
          {aside ? <div className="mr-auto min-w-0 self-center">{aside}</div> : null}
          <Button type="submit" size="lg" disabled={off || picked === undefined} className="h-11 md:h-9">
            {working ? <Spinner /> : null}
            Confirm
          </Button>
        </div>
      </Questionnaire>
    </>
  );
}

/** What an option does, in words: its effect, where it is saved (no full stop after the file, which could wrap onto a line of its own), and its own wording when that differs. */
function Effect({ option, tinted }: { option: Option; tinted: boolean }) {
  return (
    <>
      {option.title !== undefined ? (
        <span className="block font-medium text-foreground" data-proposal-title={option.pick}>
          <InlineCode text={option.title} />
        </span>
      ) : null}
      <span data-proposal-consequence={option.pick}>
        {/* On the recommended row's tint a code span takes a deeper one of it, as a diff's lines do. */}
        <InlineCode text={option.consequence} className={tinted ? "bg-primary/10 dark:bg-primary/25" : undefined} />
      </span>
      {option.coverage !== undefined ? (
        <span className="block break-words" data-proposal-coverage={option.pick}>
          Covers {option.coverage.covered.join("; ")}.{option.coverage.uncovered.length > 0 ? ` Not covered: ${option.coverage.uncovered.join("; ")}.` : ""}
        </span>
      ) : null}
      {option.activation !== undefined ? <span className="block">{option.activation}</span> : null}
      {option.file !== undefined ? (
        <>
          {" "}
          Saved as{" "}
          <code className="font-mono text-code break-all" data-proposal-file={option.pick}>
            {option.file}
          </code>
        </>
      ) : null}
      {option.wording !== undefined ? <span className="block">Wording: {option.wording}</span> : null}
    </>
  );
}
