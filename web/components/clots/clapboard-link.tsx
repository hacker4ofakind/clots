"use client";

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { Skeleton } from "@/components/ui/skeleton";
import { ClapboardIcon } from "./clapboard-icon";
import { ClapboardView } from "./clapboard-view";
import { useSidePane } from "./side-pane";
import { rememberChatScroll } from "./use-chat-scroll";
import { knownTitle, useClapboards } from "./use-clapboards";

/** Where the side pane has room beside the chat: the desktop layout. Below it a Clapboard is a page of its own. */
const DESKTOP = "(min-width: 768px)";
/** The width a Clapboard's pane opens at. */
export const CLAPBOARD_PANE_WIDTH = 480;

/**
 * Opens a Clapboard: in the side pane on a desktop, on a page of its own on a phone (the chat's place is kept, so back puts it there).
 * Returns what opens it, for the link card and the chat's list.
 */
export function useOpenClapboard(): (clot: string, slug: string, title?: string) => void {
  const { open } = useSidePane();
  const router = useRouter();
  return useCallback(
    (clot, slug, title) => {
      if (window.matchMedia(DESKTOP).matches) {
        open({ clot, id: `clapboard:${slug}`, label: title ?? knownTitle(clot, slug) ?? slug, width: CLAPBOARD_PANE_WIDTH, render: () => <ClapboardView key={slug} clot={clot} slug={slug} /> });
      } else {
        rememberChatScroll(clot);
        router.push(`/c/${encodeURIComponent(clot)}/${slug}`);
      }
    },
    [open, router],
  );
}

/**
 * The card a ClapboardLink draws: the Clapboard's icon in a tile, its title (from its own `Title`) and the word Clapboard, and an arrow out.
 * A link to a Clapboard that is not one of the user's own Clots' shows as unavailable and opens nothing.
 */
export function ClapboardLinkCard({ clot, slug, onOpen }: { clot: string | undefined; slug: string; onOpen: (clot: string, slug: string, title?: string) => void }) {
  const list = useClapboards(clot);
  const found = Array.isArray(list) ? list.find((c) => c.slug === slug) : undefined;
  const missing = clot === undefined || list === "unavailable" || (Array.isArray(list) && found === undefined);
  const tile = "grid size-10 shrink-0 place-items-center rounded-tile-sm bg-muted text-foreground-soft";
  if (missing) {
    return (
      <div data-cl="ClapboardLink" data-unavailable="" className="flex max-w-[380px] items-center gap-3 rounded-card border border-dashed py-2.5 pr-3 pl-2.5 text-muted-foreground">
        <span className={tile}>
          <ClapboardIcon size={24} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-ui font-medium">This Clapboard is not available</span>
          <span className="truncate text-caption">{slug}</span>
        </span>
      </div>
    );
  }
  return (
    <button type="button" data-cl="ClapboardLink" onClick={() => found && onOpen(clot, slug, found.title)} className="group/link flex w-full max-w-[380px] cursor-pointer items-center gap-3 rounded-card border bg-card py-2.5 pr-3 pl-2.5 text-left text-inherit hover:bg-muted">
      <span className={`${tile} group-hover/link:bg-secondary`}>
        <ClapboardIcon size={24} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        {found ? <span className="truncate text-ui font-semibold">{found.title}</span> : <Skeleton className="my-1 h-4 w-32" />}
        <span className="text-caption font-normal text-muted-foreground">Clapboard</span>
      </span>
      <ArrowSquareOutIcon size={16} aria-hidden className="shrink-0 text-muted-foreground" />
    </button>
  );
}
