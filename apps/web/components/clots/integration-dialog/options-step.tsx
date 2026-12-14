"use client";

import type { ComponentType } from "react";
import type { SetupView } from "@clots/ui-api-schemas";
import { ArrowLeftIcon, GlobeIcon, LockSimpleIcon, UsersThreeIcon, type IconProps } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api-client";
import { choicesOf, parseLeadTimes, withSetup, type Audience, type Toolkit, type ToolOptions } from "@/lib/integrations";
import { useLoad } from "@/lib/use-load";
import { FieldRow } from "../field-row";
import { LoadFailed } from "../load-failed";
import { TimeInput } from "../time-input";
import { ToolLogo } from "../tool-logo";
import { StepFrame } from "./step-frame";
import { SettingRow, TriggerList } from "./trigger-list";

const AUDIENCES: { value: Audience; label: string; icon: ComponentType<IconProps> }[] = [
  { value: "private", label: "Private", icon: LockSimpleIcon },
  { value: "team", label: "Team", icon: UsersThreeIcon },
  { value: "public", label: "Public", icon: GlobeIcon },
];

/** What Finish sends beside the options: see `choicesOf`. */
export type Choices = NonNullable<ReturnType<typeof choicesOf>>;

/**
 * Step two: who can see what the Clot writes there, whether it is the user's own account, whether every Clot uses it, what the
 * service asks for to connect, and which of its events come in. The "every Clot" switch only exists when the dialog was opened
 * for a Clot; without one the tool is shared.
 */
export function OptionsStep({
  toolkit,
  clot,
  tool,
  options,
  onChange,
  onBack,
  onFinish,
  editing,
}: {
  toolkit: Toolkit;
  clot?: string;
  /** The id of the tool being edited: the step shows what it has now. */
  tool?: string;
  options: ToolOptions;
  onChange: (options: ToolOptions) => void;
  onBack: () => void;
  onFinish: (choices: Choices) => void;
  editing: boolean;
}) {
  const { data: view, status, failure, retrying, retry } = useLoad(() => api<SetupView>(`/integrations/toolkits/${toolkit.slug}/setup${tool === undefined ? "" : `?tool=${encodeURIComponent(tool)}`}`));
  const set = <K extends keyof ToolOptions>(key: K, value: ToolOptions[K]) => onChange({ ...options, [key]: value });
  const calendar = toolkit.slug === "googlecalendar";
  const leadError = calendar && parseLeadTimes(options.leadTimes) === undefined ? "Use a number and m, h or d, like 24h or 90m. Separate several with commas." : undefined;
  const choices = view === undefined || view.problem !== undefined ? undefined : choicesOf(options, view);
  return (
    <StepFrame
      title={`Configure ${toolkit.name}`}
      logo={<ToolLogo toolkit={toolkit.slug} name={toolkit.name} logo={toolkit.logo} size="sm" />}
      closable
      footer={
        <>
          <Button variant="outline" onClick={onBack}>
            {editing ? null : <ArrowLeftIcon />}
            {editing ? "Cancel" : "Back"}
          </Button>
          <Button data-primary disabled={choices === undefined || leadError !== undefined} onClick={() => choices && onFinish(choices)}>
            Finish
          </Button>
        </>
      }
    >
      <ScrollArea className="-mx-5.5 min-h-0 flex-1">
        {/* Composio's texts hold long unbroken words: unwrapped, one widens the whole step past the dialog's sides. */}
        <div className="px-5.5 wrap-anywhere">
          {view?.problem !== undefined ? (
            <p role="alert" className="py-2 text-body">
              {view.problem}
            </p>
          ) : (
            <>
              <FieldRow label="Audience" help={`Who can see what ${clot ?? "the Clots"} ${clot ? "writes" : "write"} there`} htmlFor="tool-audience">
                <Select value={options.audience} onValueChange={(value) => set("audience", value as Audience)}>
                  <SelectTrigger id="tool-audience" className="w-37.5">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {AUDIENCES.map(({ value, label, icon: Icon }) => (
                      <SelectItem key={value} value={value}>
                        <Icon aria-hidden className="text-muted-foreground" />
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FieldRow>
              <FieldRow label="Is this your own account?" htmlFor="tool-self">
                <Switch id="tool-self" checked={options.selfIsUser} onCheckedChange={(on) => set("selfIsUser", on)} />
              </FieldRow>
              {clot ? (
                <FieldRow label="Share with every Clot" help={`Off: only ${clot} uses it`} htmlFor="tool-shared">
                  <Switch id="tool-shared" checked={options.shared} onCheckedChange={(on) => set("shared", on)} />
                </FieldRow>
              ) : null}
              {view !== undefined ? (
                <ToolkitRows view={view} toolkit={toolkit} clot={clot} options={options} onChange={onChange} leadError={leadError} />
              ) : status === "failed" ? (
                <div className="py-2.75">
                  <LoadFailed message={failure ?? "Couldn't load this page."} retrying={retrying} onRetry={() => void retry()} />
                </div>
              ) : (
                <div aria-busy className="flex flex-col gap-5 py-3">
                  {[24, 40].map((width) => (
                    <div key={width} className="flex items-center justify-between">
                      <Skeleton className="h-4 bg-muted-strong" style={{ width: `${width * 4}px` }} />
                      <Skeleton className="h-6 w-10 rounded-full bg-muted-strong" />
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </ScrollArea>
    </StepFrame>
  );
}

/** What depends on the toolkit: its connection fields, its events, and the options of the daemon's own toolkits. */
function ToolkitRows({ view, toolkit, clot, options, onChange, leadError }: { view: SetupView; toolkit: Toolkit; clot?: string; options: ToolOptions; onChange: (options: ToolOptions) => void; leadError?: string }) {
  const filled = withSetup(options, view);
  const set = <K extends keyof ToolOptions>(key: K, value: ToolOptions[K]) => onChange({ ...options, [key]: value });
  const chosen = filled.triggers ?? {};
  const listed = !view.builtin && view.triggers.length > 0;
  // The daemon's own toolkits may be polled whatever Composio lists; another one only when a checked trigger is.
  const polls = options.events && (view.builtin || (listed && view.triggers.some((t) => t.polled && chosen[t.slug] !== undefined)));
  const interval = (help: string) => (
    <div className="pl-4">
      <FieldRow label="Check every" help={help} htmlFor="tool-poll">
        <TimeInput id="tool-poll" label="Check every" value={options.pollMinutes} onChange={(minutes) => set("pollMinutes", minutes)} />
      </FieldRow>
    </div>
  );
  return (
    <>
      {view.fields.map((field) => (
        <SettingRow key={field.name} id={`tool-field-${field.name}`} setting={field} value={filled.fields[field.name] ?? ""} onChange={(value) => set("fields", { ...filled.fields, [field.name]: String(value) })} />
      ))}
      {view.builtin || listed ? (
        <FieldRow label="Events" htmlFor="tool-events">
          <Switch id="tool-events" checked={options.events} onCheckedChange={(on) => set("events", on)} />
        </FieldRow>
      ) : null}
      {view.builtin && polls ? interval(`Used only if ${toolkit.name} can’t push events`) : null}
      {toolkit.slug === "googlecalendar" ? (
        <FieldRow label="Remind me before events" help="How long ahead each event reminds you. Separate several with commas" htmlFor="tool-lead" error={leadError}>
          <Input id="tool-lead" value={options.leadTimes} onChange={(e) => set("leadTimes", e.target.value)} placeholder="24h, 1h" autoComplete="off" spellCheck={false} aria-invalid={leadError !== undefined} className="w-37.5" />
        </FieldRow>
      ) : null}
      {toolkit.slug === "stripe" ? (
        <FieldRow label="Include completed checkouts" help={`Also tell ${clot ?? "the Clots"} when a customer finishes paying at checkout`} htmlFor="tool-checkout">
          <Switch id="tool-checkout" checked={options.checkoutCompleted} onCheckedChange={(on) => set("checkoutCompleted", on)} />
        </FieldRow>
      ) : null}
      {listed && options.events ? <TriggerList triggers={view.triggers} chosen={chosen} onChange={(triggers) => set("triggers", triggers)} /> : null}
      {/* After the list, so that checking a trigger does not move what is being clicked. */}
      {listed && polls ? interval("How often to check for the events that have to be asked for") : null}
    </>
  );
}
