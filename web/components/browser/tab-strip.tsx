"use client";

import { useEffect, useRef } from "react";
import { GlobeSimpleIcon, PlusIcon, XIcon } from "@phosphor-icons/react";
import type { BrowserTabView } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/** The id of the panel the shown tab controls: the one stream, whichever tab it shows. */
export const TAB_PANEL_ID = "browser-view";
export const tabTriggerId = (tabId: string) => `browser-tab-${tabId}`;

/** The page's icon: the daemon sends it inline (the app's policy allows no other image hosts); without one, a globe. */
function Favicon({ src }: { src: string | undefined }) {
  if (src?.startsWith("data:")) {
    // eslint-disable-next-line @next/next/no-img-element -- an inline data URL of a few kilobytes; there is nothing to optimise
    return <img src={src} alt="" className="size-4 shrink-0 rounded-xs" />;
  }
  return <GlobeSimpleIcon size={16} className="shrink-0 text-muted-foreground" aria-hidden />;
}

/**
 * One tab per open tab, each with the page's icon and title and, under it, whose it is ("Main" or the worker's title). Choosing a tab
 * shows it, which is the only way the shown tab changes by the user's hand. The shown tab is the one that joins the navigation row below
 * it (card background, a border on three sides); the others sit flat on the strip. With control, a "+" after the last tab opens a blank tab,
 * and the main session's tabs have a close button. Rendered only when there is a tab: an empty tab list is not valid.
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
    <div className="flex items-end gap-0.5 border-b bg-muted px-2 pt-2">
      <Tabs value={shownTabId ?? ""} onValueChange={show} className="min-w-0 gap-0">
        <TabsList aria-label="Browser tabs" className="group-data-horizontal/tabs:h-auto w-full items-end justify-start gap-1 overflow-x-auto rounded-none bg-transparent p-0">
          {tabs.map((tab) => {
            const active = tab.id === shownTabId;
            const closable = canEdit && tab.owner === "main";
            return (
              <TabsTrigger
                key={tab.id}
                value={tab.id}
                id={tabTriggerId(tab.id)}
                aria-controls={TAB_PANEL_ID}
                aria-keyshortcuts={closable ? "Delete" : undefined}
                title={`${tab.title || tab.url} (${tab.ownerLabel})${closable ? ". Press Delete to close it." : ""}`}
                onKeyDown={(event) => {
                  if (closable && event.key === "Delete") {
                    event.preventDefault();
                    onClose(tab.id);
                  }
                }}
                className={cn(
                  "group/tab h-auto min-w-24 max-w-52 flex-1 basis-0 flex-col items-stretch gap-0.5 rounded-t-card rounded-b-none border border-b-0 py-2 pr-8 pl-3 text-left after:hidden",
                  active
                    ? "-mb-px border-border bg-card text-foreground shadow-card data-active:bg-card dark:data-active:border-border dark:data-active:bg-card"
                    : "border-transparent bg-transparent text-foreground-soft hover:bg-card/60 hover:text-foreground dark:text-foreground-soft",
                )}
              >
                <span className="flex min-w-0 items-center gap-2 text-label font-semibold">
                  <Favicon src={tab.favicon} />
                  <span className="truncate">{tab.title || tab.url}</span>
                </span>
                <span className="truncate pl-6 text-caption font-medium text-muted-foreground">{tab.ownerLabel}</span>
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
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="mb-1 flex flex-none">
            <Button type="button" variant="ghost" size="icon-sm" aria-label="New tab" disabled={!canEdit} onClick={onNew}>
              <PlusIcon size={16} aria-hidden />
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent>{canEdit ? "New tab" : "Take over to open a tab"}</TooltipContent>
      </Tooltip>
    </div>
  );
}
