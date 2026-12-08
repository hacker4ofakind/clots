"use client";

import { useState } from "react";
import { RecordIcon } from "@phosphor-icons/react";
import { Segmented } from "@/components/clots/segmented";
import { useAppState } from "@/components/clots/app-state";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api-client";
import { readableError } from "@/lib/readable-error";

type Scope = "clot" | "all";

/**
 * Teach a task: who gets the skill, then recording starts and control is the user's. There is no name to give: the Clot names the task
 * and the skill when it writes it up. The recording's card appears in the chat; Stop ends it.
 */
export function TeachDialog({ clot, open, onOpenChange }: { clot: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { connection } = useAppState();
  const [scope, setScope] = useState<Scope>("clot");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const change = (next: boolean) => {
    if (!next) setError(undefined);
    onOpenChange(next);
  };

  const start = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api(`/clots/${encodeURIComponent(clot)}/browser/teach/start`, { method: "POST", body: { scope } });
      onOpenChange(false);
    } catch (e) {
      setError(readableError(e, "Recording could not start."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Teach a task</DialogTitle>
          <DialogDescription>Do the task in the browser once while it records. Passwords and card numbers are never saved.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <span id="teach-scope" className="text-label text-foreground-soft">
            Available to
          </span>
          <Segmented
            label="Available to"
            value={scope}
            onValueChange={setScope}
            options={[
              { value: "clot", label: "This Clot" },
              { value: "all", label: "All Clots" },
            ]}
          />
        </div>
        {error ? (
          <p role="alert" className="text-body text-primary-ink">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="ghost" onClick={() => change(false)}>
            Cancel
          </Button>
          <Button data-primary disabled={busy || connection === "down"} onClick={() => void start()}>
            <RecordIcon weight="fill" /> Start
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
