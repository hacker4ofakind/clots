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
import { chosenServices, fileCount, type Current, type ImportClot } from "@/lib/import/rows";
import { mergeRows, runImport, uploadInstead, type RunState } from "@/lib/import/run";
import type { Manifest } from "@/lib/import/scan";
import { readableError } from "@/lib/readable-error";
import { ConfirmDialog } from "../confirm-dialog";
import { StepFrame } from "../integration-dialog/step-frame";
import { ImportChecklist, useChecklist } from "./checklist";
import { ServiceRows, ServicesStep, useServiceSetup, type ServiceSetupOptions } from "./services-step";

type Step = "checklist" | "progress" | "services";
type Guard = () => { title: string; description: string } | { say: string } | undefined;

export interface ImportDialogProps {
  /** The scanned folder to import from: the dialog is open while there is one. */
  manifest: Manifest | undefined;
  onClose: () => void;
  clots: ImportClot[];
  current: Current;
  /** The daemon took an import: the page follows it, even after the dialog closes. */
  onAccepted: (importId: string) => void;
  /**
   * Set in the setup chat, which is told what came over and which services were set up. There the services are set up as soon as
   * the import is in, with no step of their own, and the dialog closes itself when nothing is left to say or to finish.
   */
  onboarding?: { onImported: (importId: string) => void; onServices: (names: string[]) => void; /** Everything is in: the dialog is about to close itself. */ onFinished: () => void };
}

const newId = () => crypto.randomUUID().toLowerCase();

/**
 * Importing from Claude Code, once its folder is scanned: choose what comes over, watch it come over, and set up its services. A click
 * outside never closes it; Escape or the close button ask first when something would be lost.
 */
export function ImportDialog(props: ImportDialogProps) {
  const open = props.manifest !== undefined;
  const [closing, setClosing] = useState<{ title: string; description: string }>();
  // What closing would lose, as the step shown says it.
  const guard = useRef<Guard>(() => undefined);
  const onGuard = useCallback((next: Guard) => void (guard.current = next), []);
  // Remounted at each opening: nothing of an earlier import stays.
  const [session, setSession] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setSession((n) => n + 1);
  }

  const requestClose = () => {
    const answer = guard.current();
    if (answer && "title" in answer) return setClosing(answer);
    if (answer) toast(answer.say);
    props.onClose();
  };

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : requestClose())}>
        <DialogContent showCloseButton={false} aria-describedby={undefined} onInteractOutside={(e) => e.preventDefault()} className="flex h-140 max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-180">
          <Flow
            key={session}
            {...props}
            open={open}
            onGuard={onGuard}
            close={requestClose}
            onFinished={() => {
              props.onboarding?.onFinished();
              props.onClose();
            }}
          />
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
          props.onClose();
        }}
      />
    </>
  );
}

function Flow({ open, manifest: scanned, clots, current, onAccepted, onboarding, onGuard, close, onFinished }: ImportDialogProps & { open: boolean; onGuard: (guard: Guard) => void; close: () => void; onFinished: () => void }) {
  // Held from the opening: the dialog still shows it while it animates out.
  const [manifest] = useState(scanned);
  const [step, setStep] = useState<Step>("checklist");
  const [importId] = useState(newId);
  // Held at the choices made, so a failed upload keeps them and a row can be sent again.
  const [snapshot] = useState<Current>(current);
  const unfinishedServices = useRef(false);
  const onUnfinished = useCallback((unfinished: boolean) => void (unfinishedServices.current = unfinished), []);
  const summaryClot = clots[0]?.name ?? "";

  if (!manifest) return null;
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
      onboarding={onboarding}
      onFinished={onFinished}
      unfinishedServices={unfinishedServices}
      onUnfinished={onUnfinished}
    />
  );
}

const rowIcon = (row: ImportRowState): ReactNode =>
  row.state === "done" ? <CheckCircleIcon weight="fill" className="size-4 shrink-0 text-highlight-ink" aria-hidden /> : row.state === "failed" ? <WarningIcon className="size-4 shrink-0 text-primary-ink" aria-hidden /> : <Spinner className="size-4 shrink-0" />;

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
  onboarding,
  onFinished,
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
  onboarding: ImportDialogProps["onboarding"];
  /** Closes the dialog with nothing to ask, once there is nothing left to do in it. */
  onFinished: () => void;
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
  // Only what is ticked in the table is set up, and for the Clot chosen there.
  const services = useMemo(() => chosenServices(manifest, list.choices), [manifest, list.choices]);
  const hasServices = services.size > 0;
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
    if (next.phase === "importing") {
      onAccepted(id);
      onboarding?.onImported(id);
    }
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
  const rowsFailed = rows.some((row) => row.state === "failed");
  // In the setup chat, a clean import with no service to set up has nothing to show: setup moves on.
  const allIn = onboarding !== undefined && step === "progress" && state?.phase === "done" && !rowsFailed;
  useFinish(open && allIn && !hasServices, onFinished);
  const guard: Guard = () => {
    if (step === "checklist") return list.changed ? { title: "Discard this import?", description: "Your choices are lost." } : undefined;
    const unfinished = { title: "Some services aren't connected yet. Close anyway?", description: "You can import again to set them up." };
    if (step === "services" || (onboarding && finished)) return unfinishedServices.current ? unfinished : undefined;
    if (state?.phase === "uploading") return { title: "Close before the import starts?", description: "The import has not started." };
    if (state?.phase === "upload-failed") return { title: "Discard this import?", description: "The import has not started." };
    // In the setup chat nothing else sets the services up, and setup moves on at the close.
    if (state?.phase === "importing" && onboarding && hasServices) return { title: "Close before your services are set up?", description: "The import carries on. You can import again to set the services up." };
    if (state?.phase === "importing") return { say: `The import carries on. Its summary is posted in ${labelOfName(summaryClot)}'s chat.${hasServices ? " Its services are not set up yet." : ""}` };
    return hasServices && finished ? unfinished : undefined;
  };
  useEffect(() => onGuard(guard));

  if (step === "checklist") {
    // With services alone ticked there are no files to send: Settings goes straight to them.
    const servicesOnly = hasServices && fileCount(manifest, list.choices, list.count) === 0;
    return (
      <StepFrame
        title="What to import"
        closable
        footer={
          <Button type="button" className="ml-auto" disabled={starting || list.count === 0} onClick={() => (servicesOnly && !onboarding ? setStep("services") : void start())}>
            {`Import ${list.count}`}
          </Button>
        }
      >
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ImportChecklist list={list} scopeChoices={clots.map((c) => c.name)} />
        </div>
      </StepFrame>
    );
  }

  const serviceOptions: ServiceSetupOptions = { manifest, clots, current, chosen: services, onUnfinished, onSetUp: onboarding?.onServices };
  if (step === "services") {
    return (
      <StepFrame title="Services" closable>
        <ServicesStep {...serviceOptions} onDone={close} />
      </StepFrame>
    );
  }

  const failedUpload = state?.phase === "upload-failed";
  const body = (
    <>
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
    </>
  );
  if (onboarding && finished && hasServices) {
    return <SetupServices options={serviceOptions} title="Imported" settled={open && state?.phase === "done" && !rowsFailed} onFinished={onFinished} onDone={close} imported={body} />;
  }
  return (
    <StepFrame
      title={state?.phase === "uploading" ? "Uploading" : finished ? "Imported" : failedUpload ? "The upload failed" : "Importing"}
      closable
      footer={
        failedUpload ? (
          <div className="ml-auto flex gap-2">
            <Button type="button" variant="outline" onClick={() => setStep("checklist")}>
              Back
            </Button>
            <Button type="button" onClick={() => void start()}>
              Try again
            </Button>
          </div>
        ) : finished ? (
          <Button type="button" className="ml-auto" onClick={hasServices ? () => setStep("services") : close}>
            {hasServices ? "Next: services" : "Done"}
          </Button>
        ) : undefined
      }
    >
      <div className="min-h-0 flex-1 overflow-y-auto" aria-live="polite">
        {body}
      </div>
    </StepFrame>
  );
}

/** Closes the dialog by itself, once, when there is nothing left for it to show. */
function useFinish(when: boolean, finish: () => void) {
  const done = useRef(false);
  useEffect(() => {
    if (!when || done.current) return;
    done.current = true;
    finish();
  });
}

/**
 * The setup chat's import once it is in, with services among it: they are set up at once, under what was imported. It closes itself
 * when everything worked; otherwise it stays, with whatever is to be finished or has failed.
 */
function SetupServices({ options, title, imported, settled, onFinished, onDone }: { options: ServiceSetupOptions; title: string; imported: ReactNode; /** The import itself has nothing left to say. */ settled: boolean; onFinished: () => void; onDone: () => void }) {
  const setup = useServiceSetup({ ...options, auto: true });
  // After the effects of the setup itself, which have by then passed on what was set up.
  useFinish(settled && setup.allWell, onFinished);
  const failed = setup.failed.length > 0;
  // A button for what still waits: values the user is asked for, or another try at what failed.
  // The address's own buttons do that while it is waited for.
  const again = !setup.running && setup.toSetUp.length > 0 && setup.address === undefined;
  return (
    <StepFrame
      title={title}
      closable
      footer={
        setup.found === undefined && !setup.matchFailed ? undefined : (
          <div className="ml-auto flex gap-2">
            {again ? (
              <Button type="button" variant="outline" disabled={setup.toSetUp.length === setup.lacking.length} onClick={() => void setup.setUp()}>
                {failed ? "Retry the failed ones" : "Set them up"}
              </Button>
            ) : null}
            <Button type="button" variant={setup.address ? "outline" : "default"} disabled={setup.running} onClick={onDone}>
              Done
            </Button>
          </div>
        )
      }
    >
      <div className="min-h-0 flex-1 overflow-y-auto" aria-live="polite">
        {imported}
        <ServiceRows setup={setup} />
      </div>
    </StepFrame>
  );
}
