"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowsClockwiseIcon, WarningCircleIcon } from "@phosphor-icons/react";
import type { EngineStateView } from "@clots/ui-api-schemas";
import { useViewport } from "@/lib/viewport";
import { useAppState } from "./app-state";
import { PushClient } from "./notifications-row";
import { InlineCode } from "./inline-code";
import { Rail } from "./rail";
import { TabBar } from "./tab-bar";
import { PaneLayout } from "./side-pane";

/** The banner the whole app shows while the daemon cannot be reached. Actions stay off until it is back. */
export function ConnectionBanner() {
  const { connection } = useAppState();
  if (connection !== "down") return null;
  return (
    <div role="alert" className="flex items-center justify-center gap-2 border-b bg-calling-soft px-4 py-2 text-body text-calling-ink">
      <WarningCircleIcon size={18} weight="bold" aria-hidden />
      Can&apos;t reach the Clots daemon. Retrying…
    </div>
  );
}

/** What the page of a Clot says while its engine is away, or could not be changed. The composer stays on: messages wait, or run on the old one. */
export function EngineBanner({ engine }: { engine: EngineStateView | undefined }) {
  if (engine?.state === "restarting") {
    return (
      <div role="status" className="flex items-center justify-center gap-2 border-b bg-muted px-4 py-2 text-body text-muted-foreground">
        <ArrowsClockwiseIcon size={16} aria-hidden />
        Restarting the engine. Messages will wait.
      </div>
    );
  }
  if (engine?.state === "signed-out") {
    return (
      <div role="status" className="border-b bg-calling-soft px-4 py-2 text-center text-body text-calling-ink">
        Not signed in to ChatGPT. Messages will wait.{" "}
        <Link href="/settings/models" className="font-semibold underline underline-offset-3 max-md:hidden">
          Sign in
        </Link>
        {/* A phone has no settings. */}
        <span className="md:hidden">Sign in on a computer, in Settings › Models.</span>
      </div>
    );
  }
  if (engine?.state !== "failed" && engine?.state !== "switch-failed") return null;
  const reason = (engine.reason ?? "the reason is not known").replace(/\.$/, "");
  return (
    <div role="status" className="border-b bg-calling-soft px-4 py-2 text-center text-body text-calling-ink">
      <InlineCode className="bg-calling-ink/10" text={engine.state === "switch-failed" ? `Still on the old engine: ${reason}.` : `The engine can't start: ${reason}. Check the server log.`} />
    </div>
  );
}

/**
 * The desktop frame: the icon rail on the background, one page container that runs the full height of the window,
 * and the side pane when one is open. On a phone the rail is gone and the page fills the screen; each page adds
 * its own tab bar. While the phone's keyboard is open the shell is exactly the area above it, so the composer stays in view.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const { keyboard, height, top } = useViewport();
  return (
    <div className={keyboard ? "fixed inset-x-0 top-0 flex overflow-hidden bg-background" : "flex h-dvh bg-background"} style={keyboard ? { height, transform: top ? `translateY(${top}px)` : undefined } : undefined} data-keyboard={keyboard ? "open" : undefined}>
      <Rail />
      <PushClient />
      <PaneLayout>
        <div className="flex h-full min-h-0 flex-col">
          <ConnectionBanner />
          <div className="min-h-0 flex-1">{children}</div>
        </div>
      </PaneLayout>
      <TabBar />
    </div>
  );
}
