import type { ReactNode } from "react";
import { ArrowCounterClockwiseIcon, FloppyDiskIcon, PlusIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { FieldRow, PageHeader } from "../field-row";
import { PickerCard } from "../import/picker-card";
import { ListCard, ListRow } from "../list-card";
import { Section } from "./section";

/*
 * What a settings page shows while its data loads: the page's own primitives (header, sections, rows) with the real headings and
 * labels, and a Skeleton where each control and value goes, so every heading sits where it will once the page has loaded. The labels
 * are written out here on purpose and not shared with the pages: the e2e layout check (load-states.spec.ts) is what keeps the two
 * in step. A change to a page's rows that moves a heading must change its skeleton too.
 */

/**
 * The container every one of them is: a busy status named for its page. Nothing inside it is a control. It is itself focusable only
 * because the page's scrolling area must hold something a keyboard can reach (axe: scrollable-region-focusable), and a skeleton as
 * tall as the page has none, its Save being disabled.
 */
function Loading({ label, className = "flex flex-col gap-4", children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div role="status" aria-busy="true" aria-label={`Loading ${label}`} tabIndex={0} className={`${className} outline-none`}>
      {children}
    </div>
  );
}

/** A page header with the Save it will have, disabled until there is a form to save. */
function SaveHeader({ title }: { title: string }) {
  return (
    <PageHeader title={title}>
      <Button type="button" disabled>
        <FloppyDiskIcon /> Save
      </Button>
    </PageHeader>
  );
}

/** A plan's sign-in row's placeholder: the loaded row's own card and row, so it has the loaded row's height. */
export function PlanRowSkeleton() {
  return (
    <div data-plan-loading aria-busy="true">
      <ListCard>
        <ListRow className="gap-3.5 py-3">
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-[21.75px] items-center">
              <Skeleton className="h-3.5 w-48" />
            </div>
            <div className="flex h-4.5 items-center">
              <Skeleton className="h-3 w-40" />
            </div>
          </div>
          <Skeleton className="h-7 w-24" />
        </ListRow>
      </ListCard>
    </div>
  );
}

/** What the ChatGPT plan's models are is known only with whether a Clot runs on it: its rows are not drawn. */
export function ModelsSkeleton() {
  return (
    <Loading label="Models" className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <SaveHeader title="Models" />
        <p className="text-label font-normal text-muted-foreground">A main chat switches with its next message and reads the whole chat again once, without its cache. Workers that have started keep their model.</p>
      </div>
      <Section title="Claude">
        <PlanRowSkeleton />
        <div>
          {[
            ["Main chat", "The chat you talk to"],
            ["Everyday worker", "Most work"],
            ["Light worker", "Known edits that need no planning"],
            ["Hard worker", "The hardest and broadest work"],
          ].map(([label, help]) => (
            <FieldRow key={label} label={label!} help={help}>
              <div className="flex gap-2">
                <Skeleton className="h-9 w-43" />
                <Skeleton className="h-9 w-28" />
              </div>
            </FieldRow>
          ))}
        </div>
      </Section>
      <Section title="ChatGPT">
        <PlanRowSkeleton />
      </Section>
    </Loading>
  );
}

/** A switch sits in a line box of its own, 27 px tall (the switch is 24): the row around a switch is that much, so the skeleton's is too. */
function SwitchSkeleton() {
  return (
    <div className="h-6.75">
      <Skeleton className="h-6 w-10 rounded-full" />
    </div>
  );
}

export function GeneralSkeleton() {
  return (
    <Loading label="General">
      <SaveHeader title="General" />
      <div>
        <FieldRow label="Time zone">
          <Skeleton className="h-9 w-55" />
        </FieldRow>
        <FieldRow label="Theme">
          <Skeleton className="h-9 w-28" />
        </FieldRow>
        <FieldRow label="Content width" help="For chats and setup screens">
          <Skeleton className="h-9 w-44" />
        </FieldRow>
        <FieldRow label="Public URL" help="Where GitHub and your services reach this server. Clots reads it from Tailscale Funnel when it can.">
          <Skeleton className="h-9 w-75" />
        </FieldRow>
      </div>
      <Section title="Clots">
        <div>
          <FieldRow label="Start a new session at" help="How full a Clot's context gets before it sums up and starts fresh">
            <Skeleton className="h-9 w-28" />
          </FieldRow>
          <FieldRow label="Workers at once" help="Per machine, across all Clots">
            <Skeleton className="h-9 w-28" />
          </FieldRow>
          <FieldRow label="Open rule asks per Clot" help="Past this, a Clot suggests the rule in its reply instead">
            <Skeleton className="h-9 w-28" />
          </FieldRow>
          <FieldRow label="Ask timeout">
            <Skeleton className="h-9 w-32" />
          </FieldRow>
        </div>
      </Section>
      <Section title="Incoming events">
        <div>
          <FieldRow label="Wait for quiet" help="Events that arrive together reach a Clot as one batch once they stop for this long">
            <Skeleton className="h-9 w-32" />
          </FieldRow>
          <FieldRow label="Longest wait" help="A batch goes out after this, even if events keep coming">
            <Skeleton className="h-9 w-32" />
          </FieldRow>
          <FieldRow label="Look through claude.ai connectors">
            <SwitchSkeleton />
          </FieldRow>
          {/* The daemon's default is on, so the interval row is there: the skeleton shows the page as it most often is. */}
          <div className="pl-4">
            <FieldRow label="Look every">
              <Skeleton className="h-9 w-32" />
            </FieldRow>
          </div>
        </div>
      </Section>
      <Section title="Spending">
        <div>
          <FieldRow label="Warn about weekly spending">
            <SwitchSkeleton />
          </FieldRow>
          <div className="pl-4">
            <FieldRow label="Weekly limit">
              <Skeleton className="h-9 w-32" />
            </FieldRow>
          </div>
        </div>
      </Section>
    </Loading>
  );
}

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/** A gate's seven day rows, in the shape the daemon's defaults give them: weekdays on, with their two times, the weekend off. */
function WindowsSkeleton() {
  return (
    <ListCard>
      {DAYS.map((day, i) => (
        <ListRow key={day} className="flex-col items-stretch gap-1 px-3.5 py-2">
          <div className="flex items-center gap-3.5">
            <span className="w-11 text-ui font-[550]">{day}</span>
            <Skeleton className="h-6 w-10 rounded-full" />
            {i < 5 ? (
              <>
                <Skeleton className="h-9 w-28" />
                <span className="text-label font-normal text-muted-foreground">to</span>
                <Skeleton className="h-9 w-28" />
              </>
            ) : (
              <Skeleton className="h-3.5 w-16" />
            )}
          </div>
        </ListRow>
      ))}
    </ListCard>
  );
}

function RestoreDefaults() {
  return (
    <Button type="button" variant="ghost" size="sm" disabled>
      <ArrowCounterClockwiseIcon /> Restore defaults
    </Button>
  );
}

export function ScheduleSkeleton() {
  return (
    <Loading label="Schedule">
      <SaveHeader title="Schedule" />
      <div className="flex h-4.5 items-center">
        <Skeleton className="h-3.5 w-72" />
      </div>
      <Section title="Scarce hours" action={<RestoreDefaults />}>
        <p className="text-label font-normal text-muted-foreground">Clots only act on your messages and urgent events in these hours. Default: weekdays, 15:00 to 18:00.</p>
        <WindowsSkeleton />
      </Section>
      <Section title="Lead-in hours" action={<RestoreDefaults />}>
        <p className="text-label font-normal text-muted-foreground">Before scarce hours, Clots hold back the same way once usage is high. Default: weekdays, 10:00 to 15:00.</p>
        <WindowsSkeleton />
        <FieldRow label="Hold when usage reaches" help="The five-hour usage limit, as a share. Default: 50 %">
          <Skeleton className="h-9 w-28" />
        </FieldRow>
      </Section>
    </Loading>
  );
}

/** Two rows of an Integrations list, with the geometry of a ConnectionRow: an icon, a name, where it is used and two icon buttons. */
function ConnectionRowsSkeleton() {
  return (
    <ListCard>
      {[0, 1].map((i) => (
        <ListRow key={i} className="py-2 pr-2 pl-3.5">
          <Skeleton className="size-5 shrink-0 bg-muted-strong" />
          <Skeleton className="h-4 w-48 flex-1 bg-muted-strong" />
          <Skeleton className="h-3.5 w-42.5 shrink-0 bg-muted-strong" />
          <Skeleton className="size-7.5 shrink-0 bg-muted-strong" />
          <Skeleton className="size-7.5 shrink-0 bg-muted-strong" />
        </ListRow>
      ))}
    </ListCard>
  );
}

/** The two sections the Integrations overview fills: Inboxes and Composio. The Keys section loads on its own (`KeysSkeleton`). */
export function IntegrationsSkeleton() {
  return (
    <Loading label="Integrations" className="flex flex-col gap-6">
      <Section
        title="Inboxes"
        action={
          <Button type="button" variant="ghost" size="sm" disabled>
            <PlusIcon /> Add inbox
          </Button>
        }
      >
        <ConnectionRowsSkeleton />
      </Section>
      <Section
        title="Composio"
        action={
          <Button type="button" variant="ghost" size="sm" disabled>
            <PlusIcon /> Add a tool
          </Button>
        }
      >
        <ConnectionRowsSkeleton />
      </Section>
    </Loading>
  );
}

export function KeysSkeleton() {
  return (
    <Loading label="Keys" className="flex flex-col">
      <Section
        title="Keys"
        action={
          <Button type="button" variant="ghost" size="sm" disabled>
            <PlusIcon /> Add key
          </Button>
        }
      >
        <ConnectionRowsSkeleton />
      </Section>
    </Loading>
  );
}

/** Two rows of a Skills page list (a name, a line under it), which is what RowSkeletons draws. */
function TwoLineRowsSkeleton() {
  return (
    <ListCard>
      {[0, 1].map((i) => (
        <ListRow key={i} className="py-3">
          <div className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-4 w-40 bg-muted-strong" />
            <Skeleton className="h-3.5 w-72 max-w-full bg-muted-strong" />
          </div>
        </ListRow>
      ))}
    </ListCard>
  );
}

/** Below the page's own header: the Import section (with its picker, disabled, as the page has it until there is data) and the three lists. */
export function SkillsSkeleton() {
  return (
    <Loading label="Skills and plugins" className="flex flex-col gap-6">
      <Section title="Import from Claude Code">
        <div className="flex flex-col items-start gap-3">
          <p className="text-body text-muted-foreground">Plugins, skills, rules and project memories from your computer.</p>
          <PickerCard disabled onScanned={() => undefined} />
        </div>
      </Section>
      <Section title="Plugins">
        <TwoLineRowsSkeleton />
      </Section>
      <Section title="Skills">
        <TwoLineRowsSkeleton />
      </Section>
      <Section title="Rules">
        <TwoLineRowsSkeleton />
      </Section>
    </Loading>
  );
}

/** Below the page's own header: the shared rules' table, with its add row. How many Clots there are is not known yet. */
/**
 * One line of a rules table: the rule, Ask or Deny, the note, and the button at the end. Where the page is too narrow for four columns
 * (it needs an `@container` above), the note takes a second line, with RULE_NOTE_CELL on its cell.
 */
export const RULE_COLUMNS = "grid w-full grid-cols-[minmax(0,1fr)_6.5rem_2.25rem] items-center gap-3 @xl:grid-cols-[minmax(0,1.4fr)_6.5rem_minmax(0,1fr)_2.25rem]";
export const RULE_NOTE_CELL = "@max-xl:order-last @max-xl:col-span-full";

export function PermissionsSkeleton() {
  return (
    <Loading label="Permissions" className="flex flex-col gap-6">
      <Section title="All Clots">
        <ListCard>
          {[0, 1, 2, 3].map((i) => (
            <ListRow key={i} className="p-2">
              <div className={cn(RULE_COLUMNS, "@max-xl:gap-y-1")}>
                <Skeleton className="h-4 w-full max-w-56 bg-muted-strong" />
                <Skeleton className="h-9 w-26 bg-muted-strong" />
                <Skeleton className={cn(RULE_NOTE_CELL, "h-3.5 w-40 bg-muted-strong")} />
                <Skeleton className="size-9 bg-muted-strong" />
              </div>
            </ListRow>
          ))}
        </ListCard>
      </Section>
    </Loading>
  );
}
