"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { FloppyDiskIcon } from "@phosphor-icons/react";
import { modelsPageSchema, type ChatGptStatus, type PlanModels } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { ApiFailure, apiParsed } from "@/lib/api-client";
import { CONFIG_FILE_PROBLEM, readableError, readableReason, readableText } from "@/lib/readable-error";
import { rebaseEdits } from "@/lib/rebase-edits";
import { useLoad } from "@/lib/use-load";
import { useUnsavedGuard } from "@/lib/use-unsaved-guard";
import { useAppState } from "../app-state";
import { ConfirmDialog } from "../confirm-dialog";
import { PageHeader } from "../field-row";
import { LoadFailed } from "../load-failed";
import { ChatGptSection } from "./chatgpt-section";
import { ClaudeSection } from "./claude-section";
import { RoleRows } from "./role-rows";
import { ModelsSkeleton } from "./settings-skeletons";

export const MODELS_NOTE = "A main chat switches with its next message and reads the whole chat again once, without its cache. Workers that have started keep their model.";

/** Settings, Models: each plan's sign-in, and what its main chats and workers run on. The sign-ins act at once; the models save with the Save button. */
export function ModelSettings() {
  const { connection, subscribe } = useAppState();
  const [form, setForm] = useState<PlanModels>();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const savedNow = useRef<PlanModels>(undefined);
  const submitting = useRef(false);

  // The form is the page's own copy to edit. An answer that comes later replaces what was not edited.
  // Its own state: an answer about the sign-in must not bring back the page as it was when it was asked for.
  const [chatgpt, setChatgpt] = useState<ChatGptStatus>();
  const told = useRef(0);
  const onStatus = useCallback((next: ChatGptStatus) => {
    told.current += 1;
    setChatgpt(next);
  }, []);
  /** An answer for the form came while a save was out. */
  const missed = useRef(false);
  const onData = useCallback((page: { models: PlanModels; chatgpt: ChatGptStatus; asked: number }) => {
    // One asked for before the sign-in was last heard of says nothing new of it.
    if (page.asked === told.current) setChatgpt(page.chatgpt);
    const before = savedNow.current;
    savedNow.current = page.models;
    // While a save is out this answer may be from before it or after it: the save's own end sorts the form out.
    if (submitting.current) {
      missed.current = true;
      return;
    }
    setForm((f) => (f && before ? rebaseEdits(f, before, page.models) : page.models));
  }, []);
  const { data, setData, status, failure, retrying, retry, reload } = useLoad(
    async () => {
      const asked = told.current;
      return { ...(await apiParsed(modelsPageSchema, "/settings/models")), asked };
    },
    { onData },
  );

  useEffect(
    () =>
      subscribe((e) => {
        // A hand edit is told of even when it could not be used, and again once the file is right.
        const data = e.type === "config.changed" ? (e.data as { fromFile?: boolean; keys?: string[] }) : undefined;
        if (e.type === "clot.engine" || e.type === "usage.changed" || data?.fromFile || data?.keys?.includes("models")) void reload();
      }),
    [subscribe, reload],
  );
  const dirty = form !== undefined && data !== undefined && JSON.stringify(form) !== JSON.stringify(data.models);
  const leave = useUnsavedGuard(dirty);

  if (status === "failed")
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Models">
          <Button type="button" disabled>
            <FloppyDiskIcon /> Save
          </Button>
        </PageHeader>
        <LoadFailed message={failure ?? "Couldn't load this page."} retrying={retrying} onRetry={() => void retry()} />
      </div>
    );
  if (!form || !data || !chatgpt) return <ModelsSkeleton />;

  const save = async () => {
    const baseline = data.models;
    submitting.current = true;
    setSaving(true);
    setErrors({});
    try {
      const page = await apiParsed(modelsPageSchema, "/settings/models", { method: "PUT", body: form });
      savedNow.current = page.models;
      setData({ ...page, asked: told.current });
      // Its word on the sign-in may be older than the page's: that is left as it is.
      // What was changed while the save was on its way stays, not saved yet.
      setForm((now) => (now ? rebaseEdits(now, form, page.models) : page.models));
      toast("Saved");
    } catch (error) {
      const latest = savedNow.current;
      if (latest) setForm((now) => (now ? rebaseEdits(now, baseline, latest) : latest));
      const fields = error instanceof ApiFailure && error.status === 400 ? (error.body as { errors?: Record<string, string> } | null)?.errors : undefined;
      if (fields) setErrors(Object.fromEntries(Object.entries(fields).map(([field, reason]) => [field, readableReason(reason)])));
      if (!fields || !Object.keys(fields).some((field) => /^(claude|chatgpt)\./.test(field))) toast(fields ? readableReason(Object.values(fields)[0] ?? "") : readableError(error, "Could not save. Try again."));
    } finally {
      submitting.current = false;
      // It may have held something newer than the save, such as a hand edit: asked again, now that the form can take it.
      if (missed.current) void reload();
      missed.current = false;
      setSaving(false);
    }
  };
  const rows = (plan: keyof PlanModels) => <RoleRows plan={plan} page={data} value={form[plan]} errors={errors} onChange={(next) => setForm({ ...form, [plan]: next })} />;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      className="flex flex-col gap-6"
    >
      <div className="flex flex-col gap-2">
        <PageHeader title="Models">
          <Button type="submit" disabled={saving || connection === "down"}>
            {saving ? <Spinner /> : <FloppyDiskIcon />} Save
          </Button>
        </PageHeader>
        <p className="text-label font-normal text-muted-foreground">{MODELS_NOTE}</p>
      </div>
      {data.error ? (
        <p role="alert" className="rounded-card bg-primary-soft px-4 py-3 text-body text-primary-ink">
          clots.config.json was edited by hand and could not be used. {readableText(data.error, CONFIG_FILE_PROBLEM)}
        </p>
      ) : null}
      <ClaudeSection windows={data.claudeWindows}>{rows("claude")}</ClaudeSection>
      <ChatGptSection status={chatgpt} onStatus={onStatus}>
        {chatgpt.state === "unused" ? null : rows("chatgpt")}
      </ChatGptSection>
      <ConfirmDialog open={leave.pending} onOpenChange={(open) => !open && leave.cancel()} title="Leave without saving?" description="Your changes to these settings will be lost." confirmLabel="Discard changes" cancelLabel="Keep editing" onConfirm={leave.proceed} />
    </form>
  );
}
