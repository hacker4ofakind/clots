"use client";

import { useState } from "react";
import { SpinnerIcon } from "@phosphor-icons/react";
import type { BrowserState } from "@clots/ui-api-schemas";
import { ConfirmDialog } from "@/components/clots/confirm-dialog";
import { ControlSlot, InterventionBand } from "./control-slot";
import { NavRow } from "./nav-row";
import { Stream } from "./stream";
import { TAB_PANEL_ID, TabStrip, tabTriggerId } from "./tab-strip";
import type { BrowserView } from "./use-browser";

/** What stands in for the state until the daemon's first answer: a browser that is starting. */
const STARTING = (clot: string): BrowserState => ({ clot, status: "starting", tabs: [], control: { mode: "clot" } });

function Waiting({ state }: { state: BrowserState }) {
  const waiting = state.status === "waiting";
  return (
    <div role="status" data-browser-status={state.status} className="grid size-full place-items-center bg-muted p-6 text-center">
      <div className="flex flex-col items-center gap-1">
        <SpinnerIcon className="mb-2 size-5 animate-spin text-muted-foreground" aria-hidden />
        <p className="text-section leading-normal">{waiting ? "Waiting for a free browser" : "Starting the browser"}</p>
        <p className="text-body text-muted-foreground">
          {waiting ? `${state.waitingFor ?? "Other"} browsers are running. This one starts when a slot is free.` : "This takes a few seconds"}
        </p>
      </div>
    </div>
  );
}

/**
 * The browser's frame, drawn by the web app from the daemon's state: tabs with their owners, the navigation row with the control slot, an
 * intervention's instruction when there is one, and the stream of the page filling the rest. It fills the whole pane: no border, no radius.
 * Closing the tab of a worker that is running asks first; any other tab closes at once.
 */
export function Frame({ clot, view }: { clot: string; view: BrowserView }) {
  const state = view.state ?? STARTING(clot);
  const { tabs, control } = state;
  const shown = tabs.find((t) => t.id === state.shownTabId) ?? tabs[0];
  const [closing, setClosing] = useState<{ tabId: string; worker: string }>();
  const user = control.mode === "user";
  const intervention = control.mode === "user" && control.via === "intervention";
  return (
    <div className="flex h-full min-h-0 flex-col bg-card" data-browser-frame>
      <TabStrip
        tabs={tabs}
        shownTabId={shown?.id}
        onShow={(tabId) => view.run("show", { tabId })}
        canEdit={user && state.status === "running"}
        onNew={() => void view.run("new-tab")}
        onClose={(tabId) => void view.run("close-tab", { tabId }, (worker) => setClosing({ tabId, worker }))}
      />
      <ConfirmDialog
        open={closing !== undefined}
        onOpenChange={(open) => !open && setClosing(undefined)}
        title="Close this tab?"
        description={`${closing?.worker ?? "A worker"} is working in this tab right now. Closing it can interrupt what it is doing, and it is told you closed it.`}
        confirmLabel="Close tab"
        onConfirm={() => closing && void view.run("close-tab", { tabId: closing.tabId, confirm: true })}
      />
      <NavRow
        url={shown?.url ?? ""}
        editable={user && state.status === "running"}
        onBack={() => void view.run("back")}
        onForward={() => void view.run("forward")}
        onReload={() => void view.run("reload")}
        onNavigate={(url) => void view.run("navigate", { url })}
      >
        <ControlSlot clot={clot} state={state} busy={view.busy} run={view.run} />
      </NavRow>
      {intervention ? <InterventionBand url={shown?.url ?? ""} instruction={control.instruction} busy={view.busy} run={view.run} /> : null}
      <div id={TAB_PANEL_ID} role={shown ? "tabpanel" : undefined} aria-labelledby={shown ? tabTriggerId(shown.id) : undefined} aria-label={shown ? undefined : "Browser"} className="min-h-0 flex-1">
        {state.status === "running" ? <Stream clot={clot} control={user} /> : <Waiting state={state} />}
      </div>
    </div>
  );
}
