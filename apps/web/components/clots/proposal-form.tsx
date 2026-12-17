"use client";

import { useState } from "react";
import type { AskAnswerBody, AskSnapshot } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Questionnaire, QuestionnaireChoice, QuestionnaireChoiceDescription, QuestionnaireChoices, QuestionnaireItem, QuestionnaireTitle } from "@/components/ui/questionnaire";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { CodeBlock } from "./code-block";
import { DiffBlock } from "./diff-block";
import { InlineCode, ProseText } from "./inline-code";

type Proposal = NonNullable<AskSnapshot["view"]["proposal"]>;
type Choice = Proposal["choices"][number];
/** What can be picked: refusing, or one of the scopes. */
type Pick = "deny" | Choice["scope"];

/** What refusing does, as a scope's consequence says what saving does. */
export const DENY_CONSEQUENCE = "Nothing is saved, and this is not proposed again unless you ask.";

/** The words a choice would leave, against those there now when there are any. */
function Wording({ choice }: { choice: Choice }) {
  if (choice.previous !== undefined) return <DiffBlock before={choice.previous} after={choice.body} prose />;
  return (
    <CodeBlock prose>
      <ProseText text={choice.body} />
    </CodeBlock>
  );
}

/** One thing to pick, with what it does: a questionnaire row. */
interface Option {
  pick: Pick;
  label: string;
  consequence: string;
  file?: string;
  /** Its wording, only when it differs from the one the card shows. */
  wording?: string;
}

/**
 * A memory proposal's part of its card: why, the wording, whom it is recommended for, and the choice among Deny and the scopes.
 * A pick is carried out only by Confirm, Deny as well as a scope, and nothing is picked until the user picks. Picking changes
 * nothing in the card's size: what each option does is in the option, never in a line that appears.
 *
 * The choice is a questionnaire whose rows say what they do. The recommended row is the emphasised one; Confirm is apart at the far right.
 */
export function ProposalForm({ proposal, off, working, send }: { proposal: Proposal; off: boolean; working: boolean; send: (answer: AskAnswerBody) => void }) {
  const [picked, setPicked] = useState<Pick>();
  const recommended = proposal.choices.find((c) => c.scope === proposal.recommended);
  // The card shows one wording, the recommended scope's, whatever is picked.
  const shown = recommended ?? proposal.choices[0]!;
  const options: Option[] = [
    { pick: "deny", label: "Deny", consequence: DENY_CONSEQUENCE },
    ...proposal.choices.map((c): Option => ({ pick: c.scope, label: c.label, consequence: c.consequence, file: c.file, ...(c.body === shown.body && c.previous === shown.previous ? {} : { wording: c.body }) })),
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
      <Wording choice={shown} />
      {/* One column of labels and one of values, so the values share a left edge at every width. */}
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 text-label font-normal leading-normal md:text-body md:leading-normal">
        <dt className="text-muted-foreground">Listed as</dt>
        <dd className="break-words">
          <InlineCode text={shown.listed} />
        </dd>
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
                    <Effect option={option} />
                  </QuestionnaireChoiceDescription>
                </QuestionnaireChoice>
              );
            })}
          </QuestionnaireChoices>
        </QuestionnaireItem>
        {/* Confirm is not an option: it sits apart, below the rows, at the far right. */}
        <div className="flex justify-end pt-2">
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
function Effect({ option }: { option: Option }) {
  return (
    <>
      <span data-proposal-consequence={option.pick}>{option.consequence}</span>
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
