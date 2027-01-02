"use client";

import { useEffect, useRef, useState } from "react";
import { GlobeSimpleIcon, PlusIcon, RobotIcon, XIcon } from "@phosphor-icons/react";
import type { BrowserTabView } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

/** The id of the panel the shown tab controls: the one stream, whichever tab it shows. */
export const TAB_PANEL_ID = "browser-view";
export const tabTriggerId = (tabId: string) => `browser-tab-${tabId}`;

/** The page's icon: the daemon sends it inline (the app's policy allows no other image hosts); without one, a globe. */
function Favicon({ src }: { src: string | undefined }) {
  // Some sites answer for their icon with something that is no picture.
  const [broken, setBroken] = useState<string>();
  if (src?.startsWith("data:") && src !== broken) {
    // eslint-disable-next-line @next/next/no-img-element -- an inline data URL of a few kilobytes; there is nothing to optimise
    return <img src={src} alt="" onError={() => setBroken(src)} className="size-4 shrink-0 rounded-xs" />;
  }
  return <GlobeSimpleIcon size={16} className="shrink-0 text-muted-foreground" aria-hidden />;
}

/** The hover text of a tab: its title, whose it is when it is a worker's, and the keyboard way to close it. */
function tabHint(tab: BrowserTabView, worker: boolean, closable: boolean): string {
  const lines = [tab.title || tab.url];
  if (worker) lines.push(`Opened by ${tab.ownerLabel}`);
  if (closable) lines.push("Press Delete to close it");
  return lines.join(String.fromCharCode(10));
}

/**
 * One line per tab: the page's icon and title. A worker's tab also has a small robot, and its worker's name comes with the hover text
 * (and the accessible name); the main session's tabs say nothing, since that is the usual case. Choosing a tab shows it, which is the only
 * way the shown tab changes by the user's hand. The shown tab joins the navigation row below it (card background, a border on three
 * sides); the others sit flat on the strip, flush against each other. With control, a "+" after the last tab opens a blank tab and any tab
 * can be closed (the frame asks first when its worker is running). Rendered only when there is a tab: an empty tab list is not valid.
 */
export function TabStrip({
  tabs,
  shownTabId,
  onShow,
  canEdit,
  onNew,
  onClose,
}: {
  tabs: BrowserTabView[];
  shownTabId: string | undefined;
  onShow: (tabId: string) => Promise<unknown>;
  canEdit: boolean;
  onNew: () => void;
  onClose: (tabId: string) => void;
}) {
  // Radix reports one click twice (the press, then the focus it gives the tab) before the new state arrives: ask for a tab once.
  const requested = useRef<string>(undefined);
  useEffect(() => {
    requested.current = undefined;
  }, [shownTabId]);
  if (tabs.length === 0) return null;
  const show = (tabId: string) => {
    if (tabId === shownTabId || tabId === requested.current) return;
    requested.current = tabId;
    // A refused request (the tab closed meanwhile) must not block asking again.
    void onShow(tabId).finally(() => {
      if (requested.current === tabId) requested.current = undefined;
    });
  };
  return (
    <div className="flex items-end border-b bg-muted">
      <Tabs value={shownTabId ?? ""} onValueChange={show} className="min-w-0 gap-0">
        <TabsList aria-label="Browser tabs" className="group-data-horizontal/tabs:h-auto w-full items-end justify-start gap-0 overflow-x-auto overflow-y-hidden rounded-none bg-transparent p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {tabs.map((tab) => {
            const active = tab.id === shownTabId;
            const worker = tab.owner !== "main";
            const closable = canEdit;
            return (
              <TabsTrigger
                key={tab.id}
                value={tab.id}
                id={tabTriggerId(tab.id)}
                aria-controls={TAB_PANEL_ID}
                aria-keyshortcuts={closable ? "Delete" : undefined}
                title={tabHint(tab, worker, closable)}
                aria-label={worker ? `${tab.title || tab.url}, ${tab.ownerLabel}` : undefined}
                onKeyDown={(event) => {
                  if (closable && event.key === "Delete") {
                    event.preventDefault();
                    onClose(tab.id);
                  }
                }}
                className={cn(
                  "group/tab h-auto min-w-12 max-w-52 flex-1 basis-0 justify-start gap-2 rounded-t-card rounded-b-none border border-b-0 py-2 pr-7 pl-3 text-left after:hidden data-active:min-w-28",
                  active
                    ? "-mb-px border-border bg-card text-foreground shadow-card data-active:bg-card dark:data-active:border-border dark:data-active:bg-card"
                    : "border-transparent bg-transparent text-foreground-soft hover:bg-card/60 hover:text-foreground dark:text-foreground-soft",
                )}
              >
                <Favicon src={tab.favicon} />
                <span className="min-w-0 flex-1 truncate text-label font-semibold">{tab.title || tab.url}</span>
                {worker ? <RobotIcon size={14} className="shrink-0 text-muted-foreground" aria-hidden /> : null}
                {closable ? (
                  // Not a control of its own (a tab holds no other button): the pointer closes it here, the keyboard with Delete.
                  <span
                    aria-hidden
                    data-close-tab
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      onClose(tab.id);
                    }}
                    className={cn(
                      "absolute top-1.5 right-1.5 grid size-5 place-items-center rounded-md text-muted-foreground transition-opacity hover:bg-muted hover:text-foreground",
                      active ? "opacity-100" : "opacity-0 group-hover/tab:opacity-100",
                    )}
                  >
                    <XIcon size={12} weight="bold" />
                  </span>
                ) : null}
              </TabsTrigger>
            );
          })}
        </TabsList>
      </Tabs>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="New tab" disabled={!canEdit} onClick={onNew} className="mx-1 mb-1 flex-none">
        <PlusIcon size={16} aria-hidden />
      </Button>
    </div>
  );
}
