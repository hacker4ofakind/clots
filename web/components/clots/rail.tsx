"use client";

import { useState, type KeyboardEvent, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Reorder } from "motion/react";
import { ArrowDownIcon, ArrowUpIcon, BellIcon, GearSixIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react";
import type { ClotSummary } from "@clots/ui-api-schemas";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api } from "@/lib/api-client";
import { clotLabel, labelOfName } from "@/lib/clots";
import { DELETE_LOCKED, useOnboarding } from "@/lib/use-onboarding";
import { cn } from "@/lib/utils";
import { useAppState } from "./app-state";
import { ClotIcon } from "./clot-icon";
import { DeleteClotDialog } from "./delete-clot-dialog";

function RailLink({ href, label, active, children, className }: { href: string; label: string; active: boolean; children: ReactNode; className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Link
          href={href}
          aria-label={label}
          aria-current={active ? "page" : undefined}
          className={cn("relative flex size-11 shrink-0 items-center justify-center rounded-card text-muted-foreground transition-colors hover:bg-muted-strong hover:text-foreground", active && "bg-card text-foreground ring-1 ring-border hover:bg-card", className)}
        >
          {children}
        </Link>
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

/** A Clot in the rail: a link with its icon, a right-click menu that moves, edits or deletes it, and a grip to drag it. */
function ClotItem({ clot, active, onMove, onDelete, canUp, canDown, canDelete, locked }: { clot: ClotSummary; active: boolean; onMove: (direction: -1 | 1) => void; onDelete: () => void; canUp: boolean; canDown: boolean; canDelete: boolean; /** Why it cannot be deleted for now, said under Delete. */ locked?: string }) {
  // The context menu opens with the Menu key or Shift+F10; Alt with an arrow key moves the Clot without opening it.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    onMove(e.key === "ArrowUp" ? -1 : 1);
  };
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div onKeyDown={onKeyDown} data-rail-clot={clot.name}>
          <RailLink href={`/c/${encodeURIComponent(clot.name)}`} label={clotLabel(clot)} active={active}>
            <ClotIcon icon={clot.icon} noRepo={clot.repository === null} active={active} />
          </RailLink>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem disabled={!canUp} onSelect={() => onMove(-1)}>
          <ArrowUpIcon /> Move up
        </ContextMenuItem>
        <ContextMenuItem disabled={!canDown} onSelect={() => onMove(1)}>
          <ArrowDownIcon /> Move down
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem asChild>
          <Link href={`/new?edit=${encodeURIComponent(clot.name)}`}>
            <PencilSimpleIcon /> Edit Clot
          </Link>
        </ContextMenuItem>
        <ContextMenuItem disabled={!canDelete || locked !== undefined} variant="destructive" onSelect={onDelete}>
          <TrashIcon /> Delete Clot
        </ContextMenuItem>
        {/* Text, not a tooltip: a disabled item takes no pointer, and touch has no hover. */}
        {locked ? <p className="px-2 pb-1 pl-8 text-caption text-muted-foreground">{locked}</p> : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** The desktop app's icon rail, on the background beside the page container. */
export function Rail() {
  const { clots, asks, refresh } = useAppState();
  const onboarding = useOnboarding();
  const pathname = usePathname();
  const names = clots.map((c) => c.name).join("|");
  const [order, setOrder] = useState(() => clots.map((c) => c.name));
  const [seen, setSeen] = useState(names);
  const [said, setSaid] = useState("");
  const [deleting, setDeleting] = useState<string>();
  const activeName = /^\/c\/([^/]+)/.exec(pathname)?.[1];
  const active = activeName === undefined ? undefined : decodeURIComponent(activeName);

  // The daemon's order is the truth; a drag changes it here first and tells the daemon when it lets go.
  if (seen !== names) {
    setSeen(names);
    setOrder(clots.map((c) => c.name));
  }

  const byName = new Map(clots.map((c) => [c.name, c]));
  const ordered = order.flatMap((name) => byName.get(name) ?? []);

  const save = async (next: string[]) => {
    try {
      await api("/clots/order", { method: "POST", body: { order: next } });
    } catch {
      await refresh();
    }
  };
  const move = (name: string, direction: -1 | 1) => {
    const at = order.indexOf(name);
    const to = at + direction;
    if (at < 0 || to < 0 || to >= order.length) return;
    const next = [...order];
    [next[at], next[to]] = [next[to]!, next[at]!];
    setOrder(next);
    void save(next);
    setSaid(`${labelOfName(name)} moved to position ${to + 1} of ${next.length}`);
    // The moved link is a new place in the list; keep the keyboard where it was.
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-rail-clot="${CSS.escape(name)}"] a`)?.focus());
  };

  const waiting = asks.length > 0;

  return (
    <nav aria-label="Clots" className="hidden w-17 shrink-0 flex-col items-center gap-1 py-2.5 md:flex">
      {/* The list scrolls, and a scroller clips what is outside it: the padding keeps the active tile's 1px border (and a dragged tile) inside it. */}
      <div className="-my-1 flex min-h-0 flex-col items-center gap-1 overflow-y-auto overflow-x-hidden px-1.5 py-1 [scrollbar-width:none]">
        <Reorder.Group axis="y" values={order} onReorder={setOrder} className="flex flex-col items-center gap-1">
          {ordered.map((clot) => (
            <Reorder.Item key={clot.name} value={clot.name} onDragEnd={() => void save(order)} className="cursor-grab active:cursor-grabbing" whileDrag={{ scale: 1.05 }}>
              <ClotItem clot={clot} active={active === clot.name} onMove={(d) => move(clot.name, d)} onDelete={() => setDeleting(clot.name)} canUp={order.indexOf(clot.name) > 0} canDown={order.indexOf(clot.name) < order.length - 1} canDelete={clots.length > 1} locked={onboarding?.running && onboarding.clot === clot.name ? DELETE_LOCKED : undefined} />
            </Reorder.Item>
          ))}
        </Reorder.Group>
        <RailLink href="/new" label="New Clot" active={pathname.startsWith("/new")}>
          <PlusIcon size={24} weight={pathname.startsWith("/new") ? "bold" : "regular"} />
        </RailLink>
      </div>
      <p role="status" className="sr-only">
        {said}
      </p>
      <div className="mt-auto flex flex-col items-center gap-1">
        <RailLink href="/waiting" label="Waiting for you" active={pathname.startsWith("/waiting")}>
          <BellIcon size={24} weight={pathname.startsWith("/waiting") ? "bold" : "regular"} />
          {waiting ? <span className="absolute top-2.25 right-2.5 size-2 rounded-full bg-highlight ring-2 ring-background" aria-label="Something is waiting" /> : null}
        </RailLink>
        <RailLink href="/settings/general" label="Settings" active={pathname.startsWith("/settings")}>
          <GearSixIcon size={24} weight={pathname.startsWith("/settings") ? "bold" : "regular"} />
        </RailLink>
      </div>
      <DeleteClotDialog target={deleting} onClose={() => setDeleting(undefined)} />
    </nav>
  );
}
