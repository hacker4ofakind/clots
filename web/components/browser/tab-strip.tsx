"use client";

import { useEffect, useRef } from "react";
import { GlobeSimpleIcon } from "@phosphor-icons/react";
import type { BrowserTabView } from "@clots/ui-api-schemas";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

/** The id of the panel the shown tab controls: the one stream, whichever tab it shows. */
export const TAB_PANEL_ID = "browser-view";
export const tabTriggerId = (tabId: string) => `browser-tab-${tabId}`;

/** The page's icon. Only an inline one can load (the app's policy allows no other image hosts), so any other is the globe. */
function Favicon({ src }: { src: string | undefined }) {
  if (src?.startsWith("data:")) {
    // eslint-disable-next-line @next/next/no-img-element -- an inline data URL of a few hundred bytes; there is nothing to optimise
    return <img src={src} alt="" className="size-3.5 shrink-0 rounded-xs" />;
  }
  return <GlobeSimpleIcon size={14} className="shrink-0 text-muted-foreground" aria-hidden />;
}

/**
 * One tab per open tab, each with the page's icon and title and, under it, whose it is ("Main" or the worker's title). Choosing a tab
 * shows it, which is the only way the shown tab changes by the user's hand. Rendered only when there is a tab: an empty tab list is not valid.
 */
export function TabStrip({ tabs, shownTabId, onShow }: { tabs: BrowserTabView[]; shownTabId: string | undefined; onShow: (tabId: string) => Promise<unknown> }) {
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
    <Tabs value={shownTabId ?? ""} onValueChange={show} className="gap-0">
      <TabsList variant="line" aria-label="Browser tabs" className="h-auto w-full justify-start gap-0.5 overflow-x-auto rounded-none bg-muted px-1.5 pt-1.5 pb-0">
        {tabs.map((tab) => (
          <TabsTrigger
            key={tab.id}
            value={tab.id}
            id={tabTriggerId(tab.id)}
            aria-controls={TAB_PANEL_ID}
            title={`${tab.title || tab.url} (${tab.ownerLabel})`}
            className="h-auto max-w-44 min-w-24 flex-none flex-col items-stretch gap-0 rounded-t-card rounded-b-none px-3 py-1.5 text-left text-foreground-soft after:hidden dark:text-foreground-soft hover:text-foreground data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-none"
          >
            <span className="flex min-w-0 items-center gap-1.5 text-label font-semibold">
              <Favicon src={tab.favicon} />
              <span className="truncate">{tab.title || tab.url}</span>
            </span>
            <span className="truncate pl-5 text-caption font-medium text-muted-foreground">{tab.ownerLabel}</span>
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
