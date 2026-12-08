"use client";

import { useCallback } from "react";
import { useSidePane, type PaneContent } from "@/components/clots/side-pane";
import { browserCall, useBrowser } from "./use-browser";
import { Frame } from "./frame";

/** The width the live view's pane opens at (the same as a Clapboard's). */
export const BROWSER_PANE_WIDTH = 480;
export const BROWSER_PANE_ID = "browser";

/** The live view of a Clot's browser: opening it starts the browser, and it follows the daemon's state from then on. */
export function LiveView({ clot }: { clot: string }) {
  const view = useBrowser(clot);
  return <Frame clot={clot} view={view} />;
}

/**
 * The side pane that shows a Clot's live view. Closing the pane (the button, the grip, leaving the chat) tells the daemon, which gives
 * control back at once; a Clapboard replacing it does not, since the stream's own socket closing is what the daemon waits out.
 */
export function browserPane(clot: string, label: string): PaneContent {
  return {
    id: BROWSER_PANE_ID,
    clot,
    label: `Browser of ${label}`,
    width: BROWSER_PANE_WIDTH,
    bleed: true,
    onClose: () => void browserCall(clot, "pane-closed").catch(() => undefined),
    render: () => <LiveView key={clot} clot={clot} />,
  };
}

/** Opens a Clot's live view in the side pane. */
export function useOpenBrowser(clot: string, label: string): () => void {
  const { open } = useSidePane();
  return useCallback(() => open(browserPane(clot, label)), [open, clot, label]);
}
