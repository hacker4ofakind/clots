"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { FloppyDiskIcon, MonitorIcon, MoonIcon, SunIcon } from "@phosphor-icons/react";
import { CONTENT_WIDTHS, THEMES } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { isUnreached } from "@/lib/address";
import { api, ApiFailure } from "@/lib/api-client";
import { CONFIG_FILE_PROBLEM, readableError, readableReason, readableText } from "@/lib/readable-error";
import { rebaseEdits } from "@/lib/rebase-edits";
import { savedText } from "@/lib/setting-labels";
import { useLoad } from "@/lib/use-load";
import { useUnsavedGuard } from "@/lib/use-unsaved-guard";
import { useAppState } from "../app-state";
import { ConfirmDialog } from "../confirm-dialog";
import { FieldRow, PageHeader } from "../field-row";
import { LoadFailed } from "../load-failed";
import { Segmented } from "../segmented";
import { Stepper } from "../stepper";
import { TimeInput } from "../time-input";
import { ClaudeSection } from "./claude-section";
import { Section } from "./section";
import { GeneralSkeleton } from "./settings-skeletons";

interface General {
  timeZone: string;
  rolloverPercent: number;
  maxWorkers: number;
  maxProposals: number;
  askTimeoutMinutes: number;
  publicUrl: string;
  hold: { quietSeconds: number; capSeconds: number };
  sweep: { enabled: boolean; everyMinutes: number };
  /** `null`: no warning. */
  spend: { weeklyWarnUsd: number | null };
  error?: string;
}

/** What a switch that is turned on again starts from: the daemon's own defaults. */
const DEFAULT_SPEND_USD = 50;

const THEME_OPTIONS = [
  { value: "system", label: "System", icon: <MonitorIcon /> },
  { value: "light", label: "Light", icon: <SunIcon /> },
  { value: "dark", label: "Dark", icon: <MoonIcon /> },
] as const satisfies readonly { value: (typeof THEMES)[number]; label: string; icon: React.ReactNode }[];

const WIDTH_OPTIONS = CONTENT_WIDTHS.map((value) => ({ value, label: value[0]!.toUpperCase() + value.slice(1) }));

/** Settings, General. Theme and content width are the UI's own and apply at once; the rest save with the Save button and apply as the daemon says. */
export function GeneralSettings() {
  const { prefs, updatePrefs, connection, subscribe } = useAppState();
  const [form, setForm] = useState<General>();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  /** The address typed in did not reach this server: it can be saved anyway, as long as the field still holds it. */
  const [unreached, setUnreached] = useState<string>();
  const lastSpend = useRef(DEFAULT_SPEND_USD);
  const zones = useMemo(() => (typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : ["UTC"]), []);

  // The form is the page's own copy to edit; what the daemon holds is the hook's data. Whatever loads it (the first load, a hand edit of
  // the file, Clots finding the public address, a resync, the tab coming back) shows what is in force now, unless there are edits of
  // its own to keep. An address field the user left alone follows even then, so Save cannot undo a found one.
  const dirtyNow = useRef(false);
  const savedNow = useRef<General>(undefined);
  const onData = useCallback((g: General) => {
    const before = savedNow.current;
    // Each accepted answer is the next one's baseline at once, so two answers settling in one batch do not share one.
    savedNow.current = g;
    // Edited fields stay, every other one (an address found meanwhile included) takes the new answer.
    setForm((f) => (!dirtyNow.current || !f || !before ? g : rebaseEdits(f, before, g)));
  }, []);
  const { data: saved, setData: setSavedData, status, failure, retrying, retry, reload } = useLoad(() => api<General>("/settings/general"), { onData });

  const setSaved = useCallback((next: General) => {
    savedNow.current = next;
    setSavedData(next);
  }, [setSavedData]);

  const dirty = form !== undefined && saved !== undefined && JSON.stringify({ ...form, error: undefined }) !== JSON.stringify({ ...saved, error: undefined });
  useEffect(
    () =>
      subscribe((e) => {
        const data = e.type === "config.changed" ? (e.data as { fromFile?: boolean; keys?: string[] }) : undefined;
        if (!data?.fromFile && !data?.keys?.includes("publicUrl")) return;
        void reload();
      }),
    [subscribe, reload],
  );
  useEffect(() => {
    dirtyNow.current = dirty;
  }, [dirty]);
  const weeklyWarnUsd = form?.spend.weeklyWarnUsd;
  useEffect(() => {
    if (weeklyWarnUsd !== null && weeklyWarnUsd !== undefined) lastSpend.current = weeklyWarnUsd;
  }, [weeklyWarnUsd]);
  // Leaving with unsaved edits asks first.
  const leave = useUnsavedGuard(dirty);

  if (status === "failed")
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="General">
          <Button type="button" disabled>
            <FloppyDiskIcon /> Save
          </Button>
        </PageHeader>
        <LoadFailed message={failure ?? "Couldn't load this page."} retrying={retrying} onRetry={() => void retry()} />
      </div>
    );
  if (!form) return <GeneralSkeleton />;
  /** The last save was refused for an address that did not reach this server: that has a row of its own. */
  const refusedUrl = unreached !== undefined;
  const set = <K extends keyof General>(key: K, value: General[K]) => setForm({ ...form, [key]: value });

  const save = async (addressAnyway = false) => {
    setSaving(true);
    setErrors({});
    setUnreached(undefined);
    try {
      const { error: _e, ...patch } = form;
      const res = await api<General & { applied: string[]; needsRestart: string[] }>("/settings/general", { method: "PUT", body: { ...patch, ...(addressAnyway ? { addressAnyway } : {}) } });
      setSaved(res);
      setForm(res);
      toast(savedText(res.needsRestart));
    } catch (error) {
      if (isUnreached(error)) setUnreached(form.publicUrl);
      if (error instanceof ApiFailure && error.status === 400) setErrors(Object.fromEntries(Object.entries((error.body as { errors?: Record<string, string> } | null)?.errors ?? {}).map(([field, reason]) => [field, readableReason(reason)])));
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
      <PageHeader title="General">
        <Button type="submit" disabled={saving || connection === "down"}>
          {saving ? <Spinner /> : <FloppyDiskIcon />} Save
        </Button>
      </PageHeader>
      {saved?.error ? (
        <p role="alert" className="rounded-card bg-primary-soft px-4 py-3 text-body text-primary-ink">
          clots.config.json was edited by hand and could not be used. {readableText(saved.error, CONFIG_FILE_PROBLEM)}
        </p>
      ) : null}
      <div>
        <FieldRow label="Time zone" htmlFor="tz" error={errors.timeZone}>
          <Select value={form.timeZone} onValueChange={(v) => set("timeZone", v)}>
            <SelectTrigger id="tz" className="w-55">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-h-72">
              {(zones.includes(form.timeZone) ? zones : [form.timeZone, ...zones]).map((z) => (
                <SelectItem key={z} value={z}>
                  {z}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FieldRow>
        <FieldRow label="Theme">
          <Segmented label="Theme" value={prefs.theme} options={[...THEME_OPTIONS]} onValueChange={(theme) => void updatePrefs({ theme })} />
        </FieldRow>
        <FieldRow label="Content width" help="For chats and setup screens">
          <Segmented label="Content width" value={prefs.contentWidth} options={WIDTH_OPTIONS} onValueChange={(contentWidth) => void updatePrefs({ contentWidth })} />
        </FieldRow>
        <FieldRow label="Public URL" help="Where GitHub and your services reach this server. Clots reads it from Tailscale Funnel when it can." htmlFor="url" error={refusedUrl ? undefined : errors.publicUrl}>
          <Input id="url" value={form.publicUrl} onChange={(e) => set("publicUrl", e.target.value)} className="w-75 text-label font-normal md:text-label" />
        </FieldRow>
        {refusedUrl ? (
          // One row under the whole setting: what was wrong at the left, the way past it at the right.
          <div className="-mt-1.5 flex min-h-7 items-center justify-between gap-4 pb-2.75">
            <p role="alert" className="text-caption text-primary-ink">
              {errors.publicUrl}
            </p>
            {/* Only for the address that was refused, not for what has been typed since. */}
            {unreached === form.publicUrl ? (
              <Button type="button" variant="outline" size="sm" className="shrink-0" disabled={saving || connection === "down"} onClick={() => void save(true)}>
                Save anyway
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <ClaudeSection />
      <Section title="Clots">
        <div>
        <FieldRow label="Start a new session at" help="How full a Clot's context gets before it sums up and starts fresh" htmlFor="rollover" error={errors.rolloverPercent}>
          <Stepper id="rollover" label="Start a new session at" value={form.rolloverPercent} min={1} max={100} unit="%" onChange={(v) => set("rolloverPercent", v)} />
        </FieldRow>
        <FieldRow label="Workers at once" help="Per machine, across all Clots" htmlFor="workers" error={errors.maxWorkers}>
          <Stepper id="workers" label="Workers at once" value={form.maxWorkers} min={1} max={20} onChange={(v) => set("maxWorkers", v)} />
        </FieldRow>
        <FieldRow label="Open rule asks per Clot" help="Past this, a Clot suggests the rule in its reply instead" htmlFor="proposals" error={errors.maxProposals}>
          <Stepper id="proposals" label="Open rule asks per Clot" value={form.maxProposals} min={1} max={50} onChange={(v) => set("maxProposals", v)} />
        </FieldRow>
        <FieldRow label="Ask timeout" htmlFor="timeout" error={errors.askTimeoutMinutes}>
          <TimeInput id="timeout" label="Ask timeout" value={form.askTimeoutMinutes} onChange={(m) => set("askTimeoutMinutes", m)} />
        </FieldRow>
        </div>
      </Section>
      <Section title="Incoming events">
        <div>
          <FieldRow label="Wait for quiet" help="Events that arrive together reach a Clot as one batch once they stop for this long" htmlFor="hold-quiet" error={errors["hold.quietSeconds"]}>
            <Stepper id="hold-quiet" label="Wait for quiet" value={form.hold.quietSeconds} min={0} max={3600} unit="s" digits={4} onChange={(v) => set("hold", { ...form.hold, quietSeconds: v })} />
          </FieldRow>
          <FieldRow label="Longest wait" help="A batch goes out after this, even if events keep coming" htmlFor="hold-cap" error={errors["hold.capSeconds"]}>
            <Stepper id="hold-cap" label="Longest wait" value={form.hold.capSeconds} min={0} max={3600} unit="s" digits={4} onChange={(v) => set("hold", { ...form.hold, capSeconds: v })} />
          </FieldRow>
          <FieldRow label="Look through claude.ai connectors" htmlFor="sweep-on" error={errors["sweep.enabled"]}>
            <Switch id="sweep-on" checked={form.sweep.enabled} onCheckedChange={(on) => set("sweep", { ...form.sweep, enabled: on })} />
          </FieldRow>
          {form.sweep.enabled ? (
            <div className="pl-4">
              <FieldRow label="Look every" htmlFor="sweep-every" error={errors["sweep.everyMinutes"]}>
                <TimeInput id="sweep-every" label="Look every" value={form.sweep.everyMinutes} onChange={(m) => set("sweep", { ...form.sweep, everyMinutes: m })} />
              </FieldRow>
            </div>
          ) : null}
        </div>
      </Section>
      <Section title="Spending">
        <div>
          <FieldRow label="Warn about weekly spending" htmlFor="spend-on">
            <Switch id="spend-on" checked={form.spend.weeklyWarnUsd !== null} onCheckedChange={(on) => set("spend", { weeklyWarnUsd: on ? lastSpend.current : null })} />
          </FieldRow>
          {form.spend.weeklyWarnUsd !== null ? (
            <div className="pl-4">
              <FieldRow label="Weekly limit" htmlFor="spend-usd" error={errors["spend.weeklyWarnUsd"]}>
                <Stepper id="spend-usd" label="Weekly limit" value={form.spend.weeklyWarnUsd} min={1} max={100000} unit="USD" digits={6} onChange={(v) => set("spend", { weeklyWarnUsd: v })} />
              </FieldRow>
            </div>
          ) : null}
        </div>
      </Section>
      <ConfirmDialog open={leave.pending} onOpenChange={(open) => !open && leave.cancel()} title="Leave without saving?" description="Your changes to these settings will be lost." confirmLabel="Discard changes" cancelLabel="Keep editing" onConfirm={leave.proceed} />
    </form>
  );
}
