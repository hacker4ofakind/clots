"use client";

import { useState, type ReactNode } from "react";
import { CheckIcon } from "@phosphor-icons/react";
import type { AskAnswerBody, AskSnapshot } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { CodeBlock } from "./code-block";
import { DiffBlock } from "./diff-block";
import { InlineCode, ProseText } from "./inline-code";

type Proposal = NonNullable<AskSnapshot["view"]["proposal"]>;
type Choice = Proposal["choices"][number];

/** The words a choice would leave, against those there now when there are any. */
function Wording({ choice }: { choice: Choice }) {
  if (choice.previous !== undefined) return <DiffBlock before={choice.previous} after={choice.body} prose />;
  return (
    <CodeBlock prose>
      <ProseText text={choice.body} />
    </CodeBlock>
  );
}

/**
 * A memory proposal's part of its card: why, the wording, whom it is recommended for, and Deny or one of the scopes. Choosing
 * a scope shows its wording and what it would do, and only Confirm carries it out. Nothing is chosen until the user chooses.
 */
export function ProposalForm({ proposal, details, off, working, send }: { proposal: Proposal; details: (listed: string) => ReactNode; off: boolean; working: boolean; send: (answer: AskAnswerBody) => void }) {
  const [picked, setPicked] = useState<Choice["scope"]>();
  const chosen = proposal.choices.find((c) => c.scope === picked);
  // Until the user picks, the wording shown is the recommended scope's.
  const shown = chosen ?? proposal.choices.find((c) => c.scope === proposal.recommended) ?? proposal.choices[0]!;
  const recommended = proposal.choices.find((c) => c.scope === proposal.recommended);

  return (
    <>
      <p className="text-chat break-words">
        <InlineCode text={proposal.reason} />
      </p>
      <Wording choice={shown} />
      {details(shown.listed)}
      <p className="text-label font-normal leading-normal text-muted-foreground md:text-body">
        File <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-code text-foreground" data-proposal-file>{shown.file}</code>
      </p>
      {recommended ? (
        <div className="flex flex-col gap-0.5">
          <p className="text-body font-semibold">Recommended: {recommended.label}</p>
          <p className="text-body text-muted-foreground">
            <InlineCode text={proposal.recommendedWhy} />
          </p>
        </div>
      ) : null}
      <div role="group" aria-label="Your choice" className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="lg" disabled={off} onClick={() => send({ action: "deny", revision: proposal.revision })} className="h-11 flex-auto md:h-9 md:flex-none">
          Deny
        </Button>
        {/* A scope that is not chosen is padded by half the check mark's room on each side, and each button's share of the row
            starts from its own width (flex-auto), so choosing one moves no button. */}
        {proposal.choices.map((choice) => {
          const on = choice.scope === picked;
          return (
            <Button key={choice.scope} type="button" variant="outline" size="lg" disabled={off} aria-pressed={on} onClick={() => setPicked(choice.scope)} className={cn("h-11 flex-auto whitespace-nowrap md:h-9 md:flex-none", on ? "border-foreground bg-muted px-1.5 dark:border-foreground" : "px-4.25")}>
              {on ? <CheckIcon aria-hidden /> : null}
              {choice.label}
            </Button>
          );
        })}
      </div>
      {chosen ? (
        <div className="flex flex-col gap-2.5 md:flex-row md:items-end md:justify-between">
          <p role="status" data-proposal-consequence className="text-body text-foreground-soft">
            <InlineCode text={chosen.consequence} />
          </p>
          <Button type="button" size="lg" disabled={off} onClick={() => send({ action: "apply", scope: chosen.scope, revision: proposal.revision })} className="h-11 shrink-0 md:h-9">
            {working ? <Spinner /> : null}
            Confirm
          </Button>
        </div>
      ) : null}
    </>
  );
}
