"use client";

import { useCallback, useState } from "react";
import { toast } from "sonner";
import type { Irreversible, RewindPlan, RewindResponse } from "@clots/ui-api-schemas";
import { api } from "@/lib/api-client";

/**
 * Rewinding a chat to one of the user's messages. Asks the daemon what a rewind would leave done: with nothing, it goes ahead at once; with
 * something, `confirming` holds the list for the dialog, and `confirm` goes ahead. On success `restore` gets the message's text and pictures;
 * on any failure the chat is as it was and a toast says so. `busy` is true while a request is out, and the button is off meanwhile.
 */
export function useRewind(clot: string, restore: (text: string, images: string[]) => void) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<{ id: string; irreversible: Irreversible[] }>();
  const base = `/clots/${encodeURIComponent(clot)}/messages`;

  const run = useCallback(
    async (id: string) => {
      setBusy(true);
      try {
        const done = await api<RewindResponse>(`${base}/${encodeURIComponent(id)}/rewind`, { method: "POST", body: {} });
        restore(done.text, done.images);
      } catch {
        toast("Could not rewind. Nothing was removed.");
      } finally {
        setBusy(false);
      }
    },
    [base, restore],
  );

  const rewind = useCallback(
    async (id: string) => {
      if (busy) return;
      setBusy(true);
      try {
        const plan = await api<RewindPlan>(`${base}/${encodeURIComponent(id)}/rewind`);
        if (plan.irreversible.length > 0) {
          setConfirming({ id, irreversible: plan.irreversible });
          setBusy(false);
          return;
        }
      } catch {
        toast("Could not rewind. Nothing was removed.");
        setBusy(false);
        return;
      }
      await run(id);
    },
    [base, busy, run],
  );

  const confirm = useCallback(() => {
    const target = confirming;
    setConfirming(undefined);
    if (target) void run(target.id);
  }, [confirming, run]);

  return { rewind, busy, confirming: confirming?.irreversible, confirm, cancel: useCallback(() => setConfirming(undefined), []) };
}
