"use client";

import Image from "next/image";
import { useEffect, useState } from "react";
import { LaptopIcon } from "@phosphor-icons/react";
import type { BrowserState } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useAppState } from "@/components/clots/app-state";
import { api } from "@/lib/api-client";

/** The icons the browser's activity rows carry (`browserActivityLine`). `ChatCircle` is left out: other rows use it. */
const BROWSER_ICONS = new Set(["Globe", "Browser", "Camera", "ArrowsVertical", "ArrowLeft", "ArrowRight", "ArrowClockwise", "CursorClick", "Keyboard", "ListBullets", "Upload", "Tabs", "Hand"]);

/** Whether an activity row is the browser's. */
export function isBrowserActivity(data: unknown): boolean {
  const icon = (data as { icon?: unknown } | null)?.icon;
  return typeof icon === "string" && BROWSER_ICONS.has(icon);
}

/** The newest picture of a tab: which tab had the latest action, and when the daemon said a new picture was ready. */
export interface Frame {
  tabId: string;
  at: number;
}

/**
 * The tab with the latest action and its newest frame for one Clot (kept by the message list, so a frame that comes before the thumbnail is mounted is not lost): from the `browser.frame` events, or, when none has come since the
 * chat opened, from the tab the browser shows.
 */
export function useLatestFrame(clot: string | undefined): Frame | undefined {
  const { subscribe } = useAppState();
  // Every Clot's newest frame is kept, so one that arrives before the first row does (or before the Clot is known here) is not lost.
  const [frames, setFrames] = useState<Record<string, Frame>>({});

  useEffect(() => {
    if (!clot) return;
    let live = true;
    api<BrowserState>(`/clots/${encodeURIComponent(clot)}/browser/state`)
      .then((s) => {
        if (live && s.status === "running" && s.shownTabId) setFrames((f) => (f[clot] ? f : { ...f, [clot]: { tabId: s.shownTabId!, at: Date.now() } }));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [clot]);

  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === "browser.frame" && typeof event.data?.clot === "string") {
          const next = { tabId: String(event.data.tabId), at: Number(event.data.at) };
          setFrames((f) => ({ ...f, [event.data.clot]: next }));
        }
      }),
    [subscribe],
  );
  return clot ? frames[clot] : undefined;
}

export const frameUrl = (clot: string, f: Frame): string => `/api/d/clots/${encodeURIComponent(clot)}/browser/frame/${encodeURIComponent(f.tabId)}?at=${f.at}`;

/**
 * A thumbnail of the browser under the Clot's latest browser activity, on a phone. It follows each new frame; tapping it shows the picture
 * full screen. It is a picture only: the live view and control are for a laptop.
 */
export function PhoneThumbnail({ clot, frame }: { clot: string; frame: Frame | undefined }) {
  const [failed, setFailed] = useState<string>();
  if (!frame) return null;
  const src = frameUrl(clot, frame);
  // A frame that cannot be fetched (the tab closed, the browser stopped) shows nothing until the next one.
  if (failed === `${frame.tabId}:${frame.at}`) return null;
  const onError = () => setFailed(`${frame.tabId}:${frame.at}`);
  return (
    <div className="md:hidden" data-browser-thumbnail>
      <Dialog>
        <DialogTrigger asChild>
          <Button type="button" variant="ghost" aria-label="Show the browser full screen" className="relative block aspect-8/5 h-auto w-full max-w-60 overflow-hidden rounded-control border bg-muted p-0">
            <Image src={src} alt="The browser's latest picture" fill sizes="240px" unoptimized onError={onError} className="object-cover object-top" />
          </Button>
        </DialogTrigger>
        <DialogContent showCloseButton className="top-0 left-0 h-dvh w-screen max-w-none translate-x-0 translate-y-0 gap-0 rounded-none bg-background p-0 sm:max-w-none" data-browser-fullscreen>
          <DialogTitle className="sr-only">The browser</DialogTitle>
          <DialogDescription className="sr-only">The latest picture of the browser. It is for looking at only.</DialogDescription>
          <div className="relative size-full">
            <Image src={src} alt="The browser's latest picture, full screen" fill sizes="100vw" unoptimized onError={onError} className="object-contain" />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Under an intervention card on a phone: the browser itself is on a laptop. */
export function LaptopNote() {
  return (
    <p className="flex items-center gap-2 text-label leading-normal font-normal text-muted-foreground md:hidden" data-needs-laptop>
      <LaptopIcon size={16} aria-hidden className="shrink-0" />
      This needs the browser on a laptop.
    </p>
  );
}
