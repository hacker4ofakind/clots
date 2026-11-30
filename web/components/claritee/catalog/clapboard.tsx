"use client";

import { Fragment, useState } from "react";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Menubar, MenubarContent, MenubarItem, MenubarMenu, MenubarTrigger } from "@/components/ui/menubar";
import { Pagination, PaginationContent, PaginationEllipsis, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from "@/components/ui/pagination";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { Impl, Resolved } from "../ctx";
import { str } from "./shared";

/** The `Title` names the page: the header shows it (the pane's and the page's own), so nothing is drawn in the body. */
export const TitleImpl: Impl = () => null;

export const MenuImpl: Impl = ({ r, items }) => (
  <Menubar data-cl="Menu" style={r.style} className={cn("w-fit", r.className)}>
    {items().map((menu) => (
      <MenubarMenu key={menu.key}>
        <MenubarTrigger>{str(menu.r.values.title) || menu.text}</MenubarTrigger>
        <MenubarContent>
          {menu.sub().map((entry) => (
            <MenubarItem key={entry.key} disabled={entry.r.flags.has("disabled")} onSelect={() => entry.r.events.click?.()}>
              {entry.content}
            </MenubarItem>
          ))}
        </MenubarContent>
      </MenubarMenu>
    ))}
  </Menubar>
);

export const CrumbImpl: Impl = ({ r, items }) => {
  const list = items();
  return (
    <Breadcrumb data-cl="Crumb" style={r.style} className={r.className}>
      <BreadcrumbList>
        {list.map((item, i) => (
          <BreadcrumbItem key={item.key}>
            {i === list.length - 1 ? (
              <BreadcrumbPage>{item.content}</BreadcrumbPage>
            ) : (
              <>
                <BreadcrumbLink asChild>
                  <button type="button" onClick={() => item.r.events.click?.()}>
                    {item.content}
                  </button>
                </BreadcrumbLink>
                <BreadcrumbSeparator />
              </>
            )}
          </BreadcrumbItem>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  );
};

/** What a Drawer or Dialog stands on: shown while `open` is true, which the Clapboard's own variable usually says, and closed by the user too. */
function useOpen(r: Resolved): [boolean, (open: boolean) => void] {
  const given = r.flags.has("open") || r.values.open === true;
  const [open, setOpen] = useState(given);
  const [givenBefore, setGivenBefore] = useState(given);
  if (givenBefore !== given) {
    setGivenBefore(given);
    setOpen(given);
  }
  return [open, (next) => {
    setOpen(next);
    if (!next) r.events.close?.();
  }];
}

function ClDrawer({ r, children }: { r: Resolved; children: React.ReactNode }) {
  const [open, setOpen] = useOpen(r);
  const title = str(r.values.title);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetContent side={r.flags.has("left") ? "left" : "right"} data-cl="Drawer" style={r.style} className={cn("flex flex-col gap-3", r.className)}>
        <SheetHeader>
          <SheetTitle className={title === "" ? "sr-only" : undefined}>{title || "Panel"}</SheetTitle>
        </SheetHeader>
        <div className="flex flex-col gap-3 px-4 pb-4">{children}</div>
      </SheetContent>
    </Sheet>
  );
}
export const DrawerImpl: Impl = ({ r, kids, surface }) => <ClDrawer r={r}>{kids(surface(4).child)}</ClDrawer>;

function ClDialog({ r, children }: { r: Resolved; children: React.ReactNode }) {
  const [open, setOpen] = useOpen(r);
  const title = str(r.values.title);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent data-cl="Dialog" style={r.style} className={r.className}>
        <DialogHeader>
          <DialogTitle>{title || "Dialog"}</DialogTitle>
          <DialogDescription className="sr-only">{title || "Dialog"}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">{children}</div>
      </DialogContent>
    </Dialog>
  );
}
export const DialogImpl: Impl = ({ r, kids, surface }) => <ClDialog r={r}>{kids(surface(4).child)}</ClDialog>;

/** `toast("…")` shows in the app's own toaster, which is always there; the component says the Clapboard uses it. */
export const ToastImpl: Impl = () => null;

export const TooltipImpl: Impl = ({ r, kids }) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <span data-cl="Tooltip" style={r.style} className={cn("inline-flex", r.className)}>
        {kids()}
      </span>
    </TooltipTrigger>
    <TooltipContent>{str(r.values.tip)}</TooltipContent>
  </Tooltip>
);

function ClPaginate({ r }: { r: Resolved }) {
  const pages = Math.max(1, Math.min(500, Math.floor(Number(r.values.pages) || 1)));
  const given = r.el.attrs.some((a) => a.name === "page") ? Math.floor(Number(r.values.page) || 1) : undefined;
  const [own, setOwn] = useState(1);
  const page = Math.min(pages, Math.max(1, given ?? own));
  const go = (n: number) => {
    const next = Math.min(pages, Math.max(1, n));
    if (given === undefined) setOwn(next);
    r.events.change?.(next);
  };
  // The first, the last and the neighbours of the current page, with a gap where pages are left out.
  const shown = Array.from({ length: pages }, (_, i) => i + 1).filter((n) => n === 1 || n === pages || Math.abs(n - page) <= 1);
  return (
    <Pagination data-cl="Paginate" style={r.style} className={cn("mx-0 w-fit", r.className)}>
      <PaginationContent>
        <PaginationItem>
          <PaginationPrevious href="#" aria-disabled={page === 1} onClick={(e) => (e.preventDefault(), go(page - 1))} />
        </PaginationItem>
        {shown.map((n, i) => (
          <Fragment key={n}>
            {i > 0 && n - shown[i - 1]! > 1 ? (
              <PaginationItem>
                <PaginationEllipsis />
              </PaginationItem>
            ) : null}
            <PaginationItem>
              <PaginationLink href="#" isActive={n === page} onClick={(e) => (e.preventDefault(), go(n))}>
                {n}
              </PaginationLink>
            </PaginationItem>
          </Fragment>
        ))}
        <PaginationItem>
          <PaginationNext href="#" aria-disabled={page === pages} onClick={(e) => (e.preventDefault(), go(page + 1))} />
        </PaginationItem>
      </PaginationContent>
    </Pagination>
  );
}
export const PaginateImpl: Impl = ({ r }) => <ClPaginate r={r} />;

export const SpinnerImpl: Impl = ({ r }) => <Spinner style={r.style} className={cn(r.flags.has("lg") ? "size-6" : r.flags.has("sm") ? "size-3" : "size-4", r.className)} />;

export const ResizableImpl: Impl = ({ r, items }) => {
  const list = items();
  return (
    <ResizablePanelGroup orientation={r.flags.has("vertical") ? "vertical" : "horizontal"} data-cl="Resizable" style={r.style} className={cn("min-h-40 w-full rounded-control border", r.className)}>
      {list.flatMap((item, i) => {
        const size = Math.max(5, Math.min(95, Number(item.r.values.size) || 100 / list.length));
        const panel = (
          <ResizablePanel key={item.key} id={item.key} defaultSize={`${size}%`} minSize="10%">
            <div className="flex h-full flex-col gap-3 overflow-auto p-3">{item.content}</div>
          </ResizablePanel>
        );
        return i === 0 ? [panel] : [<ResizableHandle key={`${item.key}-handle`} aria-label="Resize" />, panel];
      })}
    </ResizablePanelGroup>
  );
};

export const EmptyImpl: Impl = ({ r, kids }) => (
  <Empty data-cl="Empty" style={r.style} className={cn("border border-dashed", r.className)}>
    <EmptyHeader>
      <EmptyTitle>{str(r.values.title)}</EmptyTitle>
    </EmptyHeader>
    <EmptyContent>{kids()}</EmptyContent>
  </Empty>
);
