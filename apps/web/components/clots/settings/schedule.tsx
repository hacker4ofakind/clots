"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ArrowCounterClockwiseIcon, FloppyDiskIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { api, ApiFailure } from "@/lib/api-client";
import { readableError } from "@/lib/readable-error";
import { rebaseEdits } from "@/lib/rebase-edits";
import { savedText } from "@/lib/setting-labels";
import { useLoad } from "@/lib/use-load";
import { useUnsavedGuard } from "@/lib/use-unsaved-guard";
import { useAppState } from "../app-state";
import { ConfirmDialog } from "../confirm-dialog";
import { FieldRow, PageHeader } from "../field-row";
import { Stepper } from "../stepper";
import { ListCard, ListRow } from "../list-card";
import { LoadFailed } from "../load-failed";
import { Section } from "./section";
import { ScheduleSkeleton } from "./settings-skeletons";

interface Row {
  day: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
  on: boolean;
  from: string;
  to: string;
}
interface Schedule {
  timeZone: string;
  scarce: Row[];
  leadIn: Row[];
  leadInPercent: number;
  error?: string;
}

const DAY_NAMES: Record<Row["day"], string> = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
const SHORT: Record<Row["day"], string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

/** The daemon's own defaults, for Restore defaults: weekdays only. */
const defaults = (from: string, to: string): Row[] => (Object.keys(DAY_NAMES) as Row["day"][]).map((day) => ({ day, on: !["sat", "sun"].includes(day), from, to }));
const SCARCE_DEFAULT = defaults("15:00", "18:00");
const LEAD_IN_DEFAULT = defaults("10:00", "15:00");
const DEFAULT_PERCENT = 50;

/** The times a window can start or end at: every quarter of an hour, in the 24-hour form the file uses. */
const TIMES = Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`);

/** A time of day as a select: the quarter-hours, and a time the file has between them (09:10) as well. */
function TimeSelect({ label, value, invalid, onChange }: { label: string; value: string; invalid: boolean; onChange: (value: string) => void }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} aria-invalid={invalid} className="w-28 font-mono text-code">
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="max-h-72">
        {(TIMES.includes(value) ? TIMES : [...TIMES, value].sort()).map((t) => (
          <SelectItem key={t} value={t} className="font-mono text-code">
            {t}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** One gate's windows: a row per weekday with a switch and a from and a to time. */
function Windows({ gate, rows, errors, onChange }: { gate: "scarce" | "leadIn"; rows: Row[]; errors: Record<string, string>; onChange: (rows: Row[]) => void }) {
  const change = (day: Row["day"], patch: Partial<Row>) => onChange(rows.map((r) => (r.day === day ? { ...r, ...patch } : r)));
  return (
    <ListCard>
      {rows.map((r) => {
        const error = errors[`${gate}.${r.day}`];
        return (
          <ListRow key={r.day} className="flex-col items-stretch gap-1 px-3.5 py-2">
            <div className="flex items-center gap-3.5">
              <span className="w-11 text-ui font-[550]">{SHORT[r.day]}</span>
              <Switch aria-label={`${DAY_NAMES[r.day]} ${gate === "scarce" ? "scarce hours" : "lead-in hours"}`} checked={r.on} onCheckedChange={(on) => change(r.day, { on })} />
              {r.on ? (
                <>
                  <TimeSelect label={`${DAY_NAMES[r.day]} from`} value={r.from} invalid={error !== undefined} onChange={(from) => change(r.day, { from })} />
                  <span className="text-label font-normal text-muted-foreground">to</span>
                  <TimeSelect label={`${DAY_NAMES[r.day]} to`} value={r.to} invalid={error !== undefined} onChange={(to) => change(r.day, { to })} />
                </>
              ) : (
                <span className="text-label font-normal text-muted-foreground">Not active</span>
              )}
            </div>
            {error ? (
              <p role="alert" className="pl-14.5 text-caption text-primary-ink">
                {error}
              </p>
            ) : null}
          </ListRow>
        );
      })}
    </ListCard>
  );
}

/** The edited fields of `form` on top of a newer answer; the time zone always follows it. A window whose times were edited stays as edited (on or off, both times) if the file switched it off meanwhile: Save would otherwise drop the edit. */
export function rebaseSchedule(form: Schedule, before: Schedule, next: Schedule): Schedule {
  const merged = { ...rebaseEdits(form, before, next), timeZone: next.timeZone };
  for (const gate of ["scarce", "leadIn"] as const)
    merged[gate] = merged[gate].map((row, i) => {
      const mine = form[gate][i];
      const was = before[gate][i];
      // The file's disabled rows carry placeholder times: the whole local window is kept, not only its switch.
      return mine && was && !row.on && (mine.from !== was.from || mine.to !== was.to) ? mine : row;
    });
  return merged;
}

/** Settings, Schedule: the scarce hours and the lead-in hours, each by weekday, and the usage share that makes the lead-in hold. */
export function ScheduleSettings() {
  const { connection, subscribe } = useAppState();
  const [form, setForm] = useState<Schedule>();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  // The form is the page's own copy to edit; what the daemon holds is the hook's data. A load sets it only while it has no unsaved edits.
  // With unsaved edits, the edited fields stay and every other one (a weekday window changed in the file, the time zone) follows.
  const dirtyNow = useRef(false);
  const savedNow = useRef<Schedule>(undefined);
  const onData = useCallback((g: Schedule) => {
    const before = savedNow.current;
    // Each accepted answer is the next one's baseline at once, so two answers settling in one batch do not share one.
    savedNow.current = g;
    setForm((f) => (!dirtyNow.current || !f || !before ? g : rebaseSchedule(f, before, g)));
  }, []);
  const { data: saved, setData: setSavedData, status, failure, retrying, retry, reload } = useLoad(() => api<Schedule>("/settings/schedule"), { onData });

  const setSaved = useCallback((next: Schedule) => {
    savedNow.current = next;
    setSavedData(next);
  }, [setSavedData]);

  const dirty = form !== undefined && saved !== undefined && JSON.stringify({ ...form, error: undefined }) !== JSON.stringify({ ...saved, error: undefined });
  useEffect(
    () =>
      subscribe((e) => {
        if (e.type !== "config.changed" || !(e.data as { fromFile?: boolean } | undefined)?.fromFile) return;
        void reload();
      }),
    [subscribe, reload],
  );
  useEffect(() => {
    dirtyNow.current = dirty;
  }, [dirty]);
  const leave = useUnsavedGuard(dirty);

  if (status === "failed")
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Schedule">
          <Button type="button" disabled>
            <FloppyDiskIcon /> Save
          </Button>
        </PageHeader>
        <LoadFailed message={failure ?? "Couldn't load this page."} retrying={retrying} onRetry={() => void retry()} />
      </div>
    );
  if (!form) return <ScheduleSkeleton />;

  const save = async () => {
    setSaving(true);
    setErrors({});
    try {
      const { error: _e, timeZone: _z, ...patch } = form;
      const res = await api<Schedule & { applied: string[]; needsRestart: string[] }>("/settings/schedule", { method: "PUT", body: patch });
      setSaved(res);
      setForm(res);
      toast(savedText(res.needsRestart));
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 400) setErrors((error.body as { errors?: Record<string, string> }).errors ?? {});
      else toast(readableError(error, "Could not save. Try again."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      className="flex flex-col gap-4"
    >
      <PageHeader title="Schedule">
        <Button type="submit" disabled={saving || connection === "down"}>
          <FloppyDiskIcon /> Save
        </Button>
      </PageHeader>
      {saved?.error ? (
        <p role="alert" className="rounded-card bg-primary-soft px-4 py-3 text-body text-primary-ink">
          clots.config.json was edited by hand and could not be used, so the last good settings stay in force: {saved.error}
        </p>
      ) : null}
      <p className="text-label font-normal text-muted-foreground">Times are in your time zone, {form.timeZone}.</p>
      <Section
        title="Scarce hours"
        action={
          <Button type="button" variant="ghost" size="sm" onClick={() => setForm({ ...form, scarce: SCARCE_DEFAULT })}>
            <ArrowCounterClockwiseIcon /> Restore defaults
          </Button>
        }
      >
        <p className="text-label font-normal text-muted-foreground">Clots only act on your messages and urgent events in these hours. Default: weekdays, 15:00 to 18:00.</p>
        <Windows gate="scarce" rows={form.scarce} errors={errors} onChange={(scarce) => setForm({ ...form, scarce })} />
      </Section>
      <Section
        title="Lead-in hours"
        action={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setForm({ ...form, leadIn: LEAD_IN_DEFAULT, leadInPercent: DEFAULT_PERCENT })}
          >
            <ArrowCounterClockwiseIcon /> Restore defaults
          </Button>
        }
      >
        <p className="text-label font-normal text-muted-foreground">Before scarce hours, Clots hold back the same way once usage is high. Default: weekdays, 10:00 to 15:00.</p>
        <Windows gate="leadIn" rows={form.leadIn} errors={errors} onChange={(leadIn) => setForm({ ...form, leadIn })} />
        <FieldRow label="Hold when usage reaches" help="The five-hour usage limit, as a share. Default: 50 %" htmlFor="lead-in-percent" error={errors.leadInPercent}>
          <Stepper id="lead-in-percent" label="Hold when usage reaches" value={form.leadInPercent} min={1} max={100} unit="%" onChange={(v) => setForm({ ...form, leadInPercent: v })} />
        </FieldRow>
      </Section>
      <ConfirmDialog open={leave.pending} onOpenChange={(open) => !open && leave.cancel()} title="Leave without saving?" description="Your changes to these settings will be lost." confirmLabel="Discard changes" cancelLabel="Keep editing" onConfirm={leave.proceed} />
    </form>
  );
}
