"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CheckCircleIcon, WarningIcon } from "@phosphor-icons/react";
import { toast } from "sonner";
import type { ImportRowState } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api-client";
import { labelOfName } from "@/lib/clots";
import { buildRequests, type ImportChoices } from "@/lib/import/request";
import type { Current, ImportClot } from "@/lib/import/rows";
import { mergeRows, runImport, uploadInstead, type RunState } from "@/lib/import/run";
import type { Manifest } from "@/lib/import/scan";
import { readableError } from "@/lib/readable-error";
import { ConfirmDialog } from "../confirm-dialog";
import { StepFrame } from "../integration-dialog/step-frame";
import { ImportChecklist, useChecklist } from "./checklist";
import { PickerCard } from "./picker-card";
import { ServicesStep } from "./services-step";

type Step = "picker" | "checklist" | "progress" | "services";
type Guard = () => { title: string; description: string } | { say: string } | undefined;

export interface ImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clots: ImportClot[];
  current: Current;
  /** The daemon took an import: the page follows it, even after the dialog closes. */
  onAccepted: (importId: string) => void;
}

const newId = () => crypto.randomUUID().toLowerCase();

/**
 * Importing from Claude Code: pick the folder, choose what comes over, watch it come over, and set up its services. A click
 * outside never closes it; Escape or the close button ask first when something would be lost.
 */
export function ImportDialog(props: ImportDialogProps) {
  const [closing, setClosing] = useState<{ title: string; description: string }>();
  // What closing would lose, as the step shown says it.
  const guard = useRef<Guard>(() => undefined);
  const onGuard = useCallback((next: Guard) => void (guard.current = next), []);
  // Remounted at each opening: nothing of an earlier import stays.
  const [session, setSession] = useState(0);
  const [wasOpen, setWasOpen] = useState(props.open);
  if (props.open !== wasOpen) {
    setWasOpen(props.open);
    if (props.open) setSession((n) => n + 1);
  }

  const requestClose = () => {
    const answer = guard.current();
    if (answer && "title" in answer) return setClosing(answer);
    if (answer) toast(answer.say);
    props.onOpenChange(false);
  };

  return (
    <>
      <Dialog open={props.open} onOpenChange={(open) => (open ? props.onOpenChange(true) : requestClose())}>
        <DialogContent showCloseButton={false} aria-describedby={undefined} onInteractOutside={(e) => e.preventDefault()} className="flex h-140 max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-180">
          <Flow key={session} {...props} onGuard={onGuard} close={requestClose} />
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={closing !== undefined}
        onOpenChange={(open) => !open && setClosing(undefined)}
        title={closing?.title ?? ""}
        description={closing?.description ?? ""}
        confirmLabel="Close anyway"
        cancelLabel="Keep going"
        onConfirm={() => {
          setClosing(undefined);
          props.onOpenChange(false);
        }}
      />
    </>
  );
}

function Flow({ open, clots, current, onAccepted, onGuard, close }: ImportDialogProps & { onGuard: (guard: Guard) => void; close: () => void }) {
  const [step, setStep] = useState<Step>("picker");
  const [manifest, setManifest] = useState<Manifest>();
  const [importId, setImportId] = useState("");
  // Held at the choices made, so a failed upload keeps them and a row can be sent again.
  const [snapshot, setSnapshot] = useState<Current>(current);
  const unfinishedServices = useRef(false);
  const onUnfinished = useCallback((unfinished: boolean) => void (unfinishedServices.current = unfinished), []);
  const summaryClot = clots[0]?.name ?? "";

  const picking = step === "picker" || !manifest;
  useEffect(() => {
    if (picking) onGuard(() => undefined);
  }, [picking, onGuard]);

  if (step === "picker" || !manifest) {
    return (
      <StepFrame title="Import from Claude Code" closable>
        <PickerCard
          onScanned={(found) => {
            setManifest(found);
            setSnapshot(current);
            setImportId(newId());
            setStep("checklist");
          }}
        />
      </StepFrame>
    );
  }
  return (
    <Loaded
      open={open}
      manifest={manifest}
      importId={importId}
      clots={clots}
      current={snapshot}
      summaryClot={summaryClot}
      step={step}
      setStep={setStep}
      onGuard={onGuard}
      close={close}
      onAccepted={onAccepted}
      unfinishedServices={unfinishedServices}
      onUnfinished={onUnfinished}
    />
  );
}

const rowIcon = (row: ImportRowState): ReactNode =>
  row.state === "done" ? <CheckCircleIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden /> : row.state === "failed" ? <WarningIcon className="size-4 shrink-0 text-primary-ink" aria-hidden /> : <Spinner className="size-4 shrink-0" />;

function Loaded({
  open,
  manifest,
  importId,
  clots,
  current,
  summaryClot,
  step,
  setStep,
  onGuard,
  close,
  onAccepted,
  unfinishedServices,
  onUnfinished,
}: {
  open: boolean;
  manifest: Manifest;
  importId: string;
  clots: ImportClot[];
  current: Current;
  summaryClot: string;
  step: Step;
  setStep: (step: Step) => void;
  onGuard: (guard: Guard) => void;
  close: () => void;
  onAccepted: (importId: string) => void;
  unfinishedServices: React.RefObject<boolean>;
  onUnfinished: (unfinished: boolean) => void;
}) {
  const list = useChecklist(manifest, clots, current);
  const [state, setState] = useState<RunState>();
  const [rows, setRows] = useState<ImportRowState[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [retrying, setRetrying] = useState<Set<string>>(new Set());
  const [starting, setStarting] = useState(false);
  // Closing the dialog cancels an upload under way, so an import not yet posted never is.
  const cancel = useRef<AbortController>(null);
  useEffect(() => {
    const controller = new AbortController();
    cancel.current = controller;
    return () => controller.abort();
  }, []);
  // At the close itself: the dialog stays mounted while it animates out.
  useEffect(() => {
    if (!open) cancel.current?.abort();
  }, [open]);
  const hasServices = manifest.services.length > 0;
  const choices = useMemo<ImportChoices>(
    () => ({
      ...list.choices,
      importId,
      clot: summaryClot,
      memoryClots: Object.fromEntries(list.rows.memories.map((row) => [row.key, row.clot])),
    }),
    [list.choices, list.rows.memories, importId, summaryClot],
  );

  const follow = (next: RunState, id: string) => {
    if (next.phase === "importing") onAccepted(id);
    setState(next);
    if (next.phase === "importing" || next.phase === "done" || next.phase === "interrupted") setRows((before) => mergeRows(before, next.rows));
  };

  const start = async () => {
    setStarting(true);
    setStep("progress");
    setState({ phase: "uploading", done: 0, total: 0 });
    setRows([]);
    const requests = await buildRequests(manifest, choices);
    setNames(Object.fromEntries([...requests.body.items.map((item) => [item.key, "path" in item ? item.path : item.kind === "memory" ? `Memories for ${item.clot}` : item.name]), ...requests.failed.map((f) => [f.key, f.name])]));
    await runImport(requests, api, (next) => follow(next, requests.body.importId), { signal: cancel.current?.signal });
    setStarting(false);
  };

  const retry = async (key: string) => {
    setRetrying((all) => new Set(all).add(key));
    const requests = await uploadInstead(manifest, choices, key, newId());
    await runImport(
      requests,
      api,
      (next) => {
        if (next.phase === "importing" || next.phase === "done" || next.phase === "interrupted") setRows((before) => mergeRows(before, next.rows.filter((row) => row.key === key)));
        if (next.phase === "upload-failed") toast(readableError(next.error, "The upload failed. Try again."));
      },
      { signal: cancel.current?.signal },
    );
    setRetrying((all) => new Set([...all].filter((k) => k !== key)));
  };

  const finished = state?.phase === "done" || state?.phase === "interrupted";
  const guard: Guard = () => {
    if (step === "checklist") return list.changed ? { title: "Discard this import?", description: "Your choices are lost." } : undefined;
    if (step === "services") return unfinishedServices.current ? { title: "Some services aren't connected yet. Close anyway?", description: "You can import again to set them up." } : undefined;
    if (state?.phase === "uploading") return { title: "Close before the import starts?", description: "The import has not started." };
    if (state?.phase === "upload-failed") return { title: "Discard this import?", description: "The import has not started." };
    if (state?.phase === "importing") return { say: `The import carries on. Its summary is posted in ${labelOfName(summaryClot)}'s chat.${hasServices ? " Its services are not set up yet." : ""}` };
    return hasServices && finished ? { title: "Some services aren't connected yet. Close anyway?", description: "You can import again to set them up." } : undefined;
  };
  useEffect(() => onGuard(guard));

  const header = (
    <Button type="button" variant="ghost" size="sm" onClick={close}>
      Close
    </Button>
  );

  if (step === "checklist") {
    const nothing = list.count === 0;
    return (
      <StepFrame
        title="What to import"
        closable
        footer={
          <>
            {header}
            <Button
              type="button"
              disabled={starting || (nothing && !hasServices)}
              onClick={() => (nothing ? setStep("services") : void start())}
            >
              {nothing && hasServices ? "Continue" : `Import ${list.count}`}
            </Button>
          </>
        }
      >
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ImportChecklist list={list} scopeChoices={clots.map((c) => c.name)} />
        </div>
      </StepFrame>
    );
  }

  if (step === "services") {
    return (
      <StepFrame title="Services" closable>
        <ServicesStep
          manifest={manifest}
          clots={clots}
          current={current}
          onUnfinished={onUnfinished}
          footer={(actions) => (
            <div className="flex shrink-0 items-center justify-between pt-3.5 pb-3.5">
              <Button type="button" variant="ghost" size="sm" onClick={close}>
                Done
              </Button>
              {actions}
            </div>
          )}
        />
      </StepFrame>
    );
  }

  const failedUpload = state?.phase === "upload-failed";
  return (
    <StepFrame
      title={state?.phase === "uploading" ? "Uploading" : finished ? "Imported" : failedUpload ? "The upload failed" : "Importing"}
      closable
      footer={
        <>
          {header}
          {failedUpload ? (
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={() => setStep("checklist")}>
                Back
              </Button>
              <Button type="button" onClick={() => void start()}>
                Try again
              </Button>
            </div>
          ) : finished && hasServices ? (
            <Button type="button" onClick={() => setStep("services")}>
              Next: services
            </Button>
          ) : finished ? (
            <Button type="button" onClick={close}>
              Done
            </Button>
          ) : null}
        </>
      }
    >
      <div className="min-h-0 flex-1 overflow-y-auto" aria-live="polite">
        {state?.phase === "uploading" ? (
          <p className="flex items-center gap-2 text-body">
            <Spinner /> {state.total > 0 ? `Uploading (${state.done + 1} of ${state.total})` : "Reading your files"}
          </p>
        ) : null}
        {state?.phase === "upload-failed" ? <p className="text-body text-primary-ink">{readableError(state.error, "The upload failed. Your choices are kept.")}</p> : null}
        {state?.phase === "interrupted" ? <p className="pb-2 text-body text-primary-ink">The import was interrupted. Check Skills and plugins, then import again.</p> : null}
        {state?.phase === "importing" || finished ? (
          <ul>
            {rows.map((row) => (
              <li key={row.key} className="flex items-center gap-2.5 py-2 not-first:border-t">
                {rowIcon(row)}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-body">{row.name || names[row.key] || row.key}</p>
                  {row.reason ? <p className={row.state === "failed" ? "text-label font-normal text-primary-ink" : "text-label font-normal text-muted-foreground"}>{row.reason}</p> : null}
                </div>
                {row.state === "failed" && row.canUpload ? (
                  <Button type="button" variant="outline" size="sm" disabled={retrying.has(row.key)} onClick={() => void retry(row.key)}>
                    {retrying.has(row.key) ? <Spinner /> : null} Upload it instead
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </StepFrame>
  );
}
