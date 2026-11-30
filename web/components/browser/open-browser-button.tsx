"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { labelOfName } from "@/lib/clots";
import { readableError } from "@/lib/readable-error";
import { useOpenBrowser } from "./live-view";
import { browserCall } from "./use-browser";

/**
 * The intervention card's one button. It asks the daemon to hand the user control (and show the caller's tab), then opens the live view.
 * Desktop only: a phone has no live view.
 */
export function OpenBrowserButton({ clot, askId, disabled }: { clot: string; askId: number; disabled: boolean }) {
  const openPane = useOpenBrowser(clot, labelOfName(clot));
  const [busy, setBusy] = useState(false);
  const open = async () => {
    setBusy(true);
    try {
      await browserCall(clot, "open-intervention", { askId });
      openPane();
    } catch (error) {
      toast.error("The browser could not be opened", { description: readableError(error, "Try again in a moment.") });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button size="lg" disabled={disabled || busy} onClick={() => void open()} className="h-9 max-md:hidden md:ml-auto">
      {busy ? <Spinner /> : null}
      Open browser
    </Button>
  );
}
