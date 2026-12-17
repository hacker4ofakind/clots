"use client";

import { useState } from "react";
import type { AskAnswerBody, AskSnapshot } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Questionnaire, QuestionnaireChoice, QuestionnaireChoiceDescription, QuestionnaireChoices, QuestionnaireItem, QuestionnaireTitle } from "@/components/ui/questionnaire";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { CodeBlock } from "./code-block";
import { DiffBlock } from "./diff-block";
import { InlineCode, ProseText } from "./inline-code";
import { useCardDirection } from "./proposal-direction";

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

/** One thing to pick, with what it does: the same text for a button's tooltip and for a questionnaire row. */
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
 * Two designs of the choice are on trial (`useCardDirection`): A, a questionnaire whose rows say what they do, and B, buttons
 * with a Confirm that is there from the start, the picked one filled, and what each does in its tooltip.
 */
export function ProposalForm({ proposal, off, working, send }: { proposal: Proposal; off: boolean; working: boolean; send: (answer: AskAnswerBody) => void }) {
  const direction = useCardDirection();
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
      {direction === "a" ? (
        <QuestionChoice options={options} recommended={proposal.recommended} picked={picked} setPicked={setPicked} off={off} working={working} confirm={confirm} />
      ) : (
        <ButtonChoice options={options} recommended={proposal.recommended} picked={picked} setPicked={setPicked} off={off} working={working} confirm={confirm} />
      )}
    </>
  );
}

interface ChoiceProps {
  options: Option[];
  recommended: Choice["scope"];
  picked: Pick | undefined;
  setPicked: (pick: Pick) => void;
  off: boolean;
  working: boolean;
  confirm: () => void;
}

/** What an option does, in words: its effect, where it is saved, and its own wording when that differs. */
function Effect({ option, mark = false }: { option: Option; mark?: boolean }) {
  return (
    <>
      <span data-proposal-consequence={mark ? option.pick : undefined}>{option.consequence}</span>
      {option.file !== undefined ? (
        <>
          {" "}
          Saved as{" "}
          <code className="font-mono text-code break-all" data-proposal-file={mark ? option.pick : undefined}>
            {option.file}
          </code>
          .
        </>
      ) : null}
      {option.wording !== undefined ? <span className="block">Wording: {option.wording}</span> : null}
    </>
  );
}

/** Direction A: the choice card's own questionnaire, every row saying what it does, and its button at the bottom. */
function QuestionChoice({ options, recommended, picked, setPicked, off, working, confirm }: ChoiceProps) {
  return (
    <Questionnaire
      item="choice"
      onItemChange={() => undefined}
      items={[{ name: "choice" }]}
      onSubmit={(e) => {
        e.preventDefault();
        confirm();
      }}
      aria-label="Your choice"
      data-proposal-choice="questionnaire"
    >
      <QuestionnaireItem name="choice" className="gap-1.5 [&[hidden]]:flex">
        <QuestionnaireTitle className="sr-only">Your choice</QuestionnaireTitle>
        <QuestionnaireChoices className="-mx-3">
          {options.map((option) => (
            <QuestionnaireChoice key={option.pick} value={option.pick} checked={picked === option.pick} disabled={off} onChange={() => setPicked(option.pick)} data-option={option.pick}>
              <span className="font-medium">
                {option.label}
                {option.pick === recommended ? <span className="font-normal text-muted-foreground"> (Recommended)</span> : null}
              </span>
              <QuestionnaireChoiceDescription>
                <Effect option={option} mark />
              </QuestionnaireChoiceDescription>
            </QuestionnaireChoice>
          ))}
        </QuestionnaireChoices>
      </QuestionnaireItem>
      <div className="flex md:justify-end">
        <Button type="submit" size="lg" disabled={off || picked === undefined} className="h-11 flex-1 md:h-9 md:flex-none">
          {working ? <Spinner /> : null}
          Confirm
        </Button>
      </div>
    </Questionnaire>
  );
}

/**
 * Direction B: the options as buttons, the picked one filled, and Confirm beside them from the start, off until a pick. What an option does is
 * its button's tooltip: a mouse shows it on hover, the keyboard on focus, and a touch screen on the tap that picks it (a tooltip ignores touch by
 * itself, so the tap opens it); the same words are always in the page for a screen reader, as the button's description.
 */
function ButtonChoice({ options, picked, setPicked, off, working, confirm }: ChoiceProps) {
  const [tip, setTip] = useState<Pick>();
  return (
    <div role="group" aria-label="Your choice" className="flex flex-wrap gap-2" data-proposal-choice="buttons">
      {options.map((option) => {
        const on = picked === option.pick;
        const id = `proposal-${option.pick}-effect`;
        return (
          <Tooltip key={option.pick} open={tip === option.pick} onOpenChange={(open) => setTip(open ? option.pick : undefined)}>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant={on ? "default" : "outline"}
                size="lg"
                disabled={off}
                aria-pressed={on}
                aria-describedby={id}
                onClick={(e) => {
                  setPicked(option.pick);
                  // The tooltip closes on a click; a touch is the one way in that has no hover or focus, so it is opened again after.
                  if (e.detail > 0 && window.matchMedia("(pointer: coarse)").matches) setTimeout(() => setTip(option.pick), 0);
                }}
                className="h-11 flex-auto whitespace-nowrap md:h-9 md:flex-none"
              >
                {option.label}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-xs flex-col items-start text-wrap">
              <Effect option={option} />
            </TooltipContent>
            <span id={id} className="sr-only">
              <Effect option={option} mark />
            </span>
          </Tooltip>
        );
      })}
      <Button type="button" variant={picked === undefined ? "outline" : "default"} size="lg" disabled={off || picked === undefined} onClick={confirm} className="h-11 flex-auto md:h-9 md:flex-none">
        {working ? <Spinner /> : null}
        Confirm
      </Button>
    </div>
  );
}
