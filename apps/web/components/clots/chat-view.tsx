"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { ArrowDownIcon, BrowserIcon, CaretLeftIcon, InfoIcon } from "@phosphor-icons/react";
import { toast } from "sonner";
import type { ClotInfo, MessagePage } from "@clots/ui-api-schemas";
import { BROWSER_PANE_ID, useOpenBrowser } from "@/components/browser/live-view";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api-client";
import { labelOfName } from "@/lib/clots";
import { useEdgeSwipeBack } from "@/lib/edge-swipe";
import { readableText } from "@/lib/readable-error";
import { COMPOSER_LOCKED, useOnboarding } from "@/lib/use-onboarding";
import { cn } from "@/lib/utils";
import { useAppState } from "./app-state";
import { ChatRefetch } from "./chat-refetch";
import { ClapboardIcon } from "./clapboard-icon";
import { ClapboardList } from "./clapboard-list";
import { ConfirmDialog } from "./confirm-dialog";
import { EngineBanner } from "./app-shell";
import { Composer, type ComposerHandle } from "./composer";
import { DiscussContext, parsePicked, pickedRaw, writePicked, type DiscussionTarget, type PickedDiscussion } from "./discussion";
import { InfoPane } from "./info-pane";
import { MessageList } from "./message-list";
import { useSidePane } from "./side-pane";
import { useChatScroll } from "./use-chat-scroll";
import { useChatSend } from "./use-chat-send";
import { useChatStream } from "./use-chat-stream";
import { useClapboards } from "./use-clapboards";
import { useRewind } from "./use-rewind";
import { useSetupFocus } from "./use-setup-focus";

/** One Clot's chat: the messages, the activity between them, ask cards and worker cards, and the composer. */
export function ChatView({ clot, initial, info }: { clot: string; initial: MessagePage; info: ClotInfo }) {
  const { setActiveClot, asks, clots, connection } = useAppState();
  const { open: openPane, pane, close: closePane } = useSidePane();
  const label = labelOfName(clot);
  const focusAsk = Number(useSearchParams().get("ask") ?? "") || undefined;
  const router = useRouter();
  useEdgeSwipeBack(() => router.push("/clots"));

  const { refetch, items, setItems, hasMore, setHasMore, outcomes } = useChatStream(clot, initial);
  const { scroller, content, onScroll, newBelow, loadingOlder, followEnd, jumpToEnd } = useChatScroll({ clot, items, setItems, hasMore, setHasMore, focusAsk });
  const { send, retry } = useChatSend(clot, setItems, followEnd);
  // A rewound message goes back into the box to be edited and sent again.
  const composer = useRef<ComposerHandle>(null);
  const restore = useCallback((text: string, images: string[]) => composer.current?.restore(text, images), []);
  const rewind = useRewind(clot, restore);

  // The chat that is open is the one whose replies are read at once.
  useEffect(() => {
    setActiveClot(clot);
    void api(`/clots/${encodeURIComponent(clot)}/read`, { method: "POST", body: {} }).catch(() => undefined);
    return () => setActiveClot(undefined);
  }, [clot, setActiveClot]);

  // The Clot's info is a side pane on desktop.
  const showInfo = useCallback(() => openPane({ clot, id: "info", label: `Info about ${label}`, render: () => <InfoPane info={info} /> }), [openPane, clot, label, info]);
  useEffect(() => () => closePane(), [clot, closePane]);
  const infoOpen = pane?.id === "info";
  const clapboards = useClapboards(clot);
  const showClapboards = useCallback(() => openPane({ clot, id: "clapboards", label: `Clapboards of ${label}`, render: () => <ClapboardList clot={clot} /> }), [openPane, clot, label]);
  const listOpen = pane?.id === "clapboards";
  // The browser's live view is a side pane too: opening it starts the browser, and a Clapboard opened meanwhile replaces it (this button brings it back).
  const showBrowser = useOpenBrowser(clot, label);
  const browserOpen = pane?.id === BROWSER_PANE_ID && pane.clot === clot;

  // The setup chat holds its Clot: the box is off, and "Skip setup" is the way out. Until the daemon has said where setup stands,
  // the first Clot's box waits too.
  const onboarding = useOnboarding();
  const settingUp = onboarding?.running === true && onboarding.clot === clot;
  const locked = settingUp || (onboarding === undefined && clots[0]?.name === clot);
  const [skipping, setSkipping] = useState(false);
  const skip = () => void api("/onboarding/skip", { method: "POST", body: {} }).then(refetch, () => toast("Could not skip setup. Try again."));
  useSetupFocus({ settingUp, card: settingUp ? onboarding.card : undefined, scroller, composer });

  const state = clots.find((c) => c.name === clot);
  const stop = useCallback(() => void api(`/clots/${encodeURIComponent(clot)}/stop`, { method: "POST", body: {} }).catch(() => toast("Could not stop. Try again.")), [clot]);
  const lastIsStreaming = items.at(-1)?.streaming === true;

  // A card being discussed, with the window it was chosen in: a later window, or a card that moved on, never takes it over.
  const waiting = state?.closing?.phase === "waiting" ? state.closing.deadline : null;
  // After a reload or a visit elsewhere, the card that was being discussed comes back from storage (read after hydration).
  const storedPicked = useSyncExternalStore(
    () => () => undefined,
    () => pickedRaw(clot),
    () => "",
  );
  const [chosen, setChosen] = useState<{ clot: string; value: PickedDiscussion | undefined }>();
  const picked = chosen?.clot === clot ? chosen.value : parsePicked(storedPicked);
  const setPicked = useCallback(
    (next: PickedDiscussion | undefined) => {
      setChosen({ clot, value: next });
      writePicked(clot, next);
    },
    [clot],
  );
  const discussion = picked && picked.window === waiting && asks.some((a) => a.clot === clot && a.state === "open" && a.view.proposal?.id === picked.proposal && a.view.proposal.revision === picked.revision) ? picked : undefined;
  const discuss = (target: DiscussionTarget) => {
    if (waiting === null) return;
    setPicked({ ...target, window: waiting });
    composer.current?.focus();
  };
  // Leaving a discussion, by its button or with Escape, returns the focus to the card's own Discuss button (to the box if that card is gone).
  const exitDiscussion = () => {
    if (picked) {
      const trigger = scroller.current?.querySelector<HTMLElement>(`[data-discuss="${picked.proposal}:${picked.revision}"]`);
      if (trigger) trigger.focus({ preventScroll: true });
      else composer.current?.focus();
    }
    setPicked(undefined);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <EngineBanner engine={state?.engine} />
      <header className="grid h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center px-4 max-md:h-auto max-md:px-2 max-md:pt-[max(calc(env(safe-area-inset-top)-6px),42px)] max-md:pb-1.5">
        <Button asChild variant="ghost" size="lg" className="justify-self-start px-2 text-base font-medium md:hidden">
          <Link href="/clots">
            <CaretLeftIcon size={20} aria-hidden /> Clots
          </Link>
        </Button>
        <span className="max-md:hidden" />
        <h1 className="text-chat leading-normal font-[650] max-md:text-section">{label}</h1>
        <div className="flex items-center gap-1 justify-self-end">
          {/* Outside the group a phone does not show: with the box locked, this is the only way out. */}
          {settingUp ? (
            <Button variant="ghost" size="sm" onClick={() => setSkipping(true)}>
              Skip setup
            </Button>
          ) : null}
          <div className="flex max-md:hidden">
            <Button variant="ghost" size="icon" aria-label="Browser" aria-pressed={browserOpen} onClick={() => (browserOpen ? closePane() : showBrowser())} className={cn(browserOpen && "bg-muted")}>
              <BrowserIcon size={20} />
            </Button>
            {Array.isArray(clapboards) && clapboards.length > 0 ? (
              <Button variant="ghost" size="icon" aria-label="Clapboards" aria-pressed={listOpen} onClick={() => (listOpen ? closePane() : showClapboards())} className={cn(listOpen && "bg-muted")}>
                <ClapboardIcon size={20} />
              </Button>
            ) : null}
            <Button variant="ghost" size="icon" aria-label="Info" aria-pressed={infoOpen} onClick={() => (infoOpen ? closePane() : showInfo())} className={cn(infoOpen && "bg-muted")}>
              <InfoIcon size={20} />
            </Button>
          </div>
        </div>
      </header>
      <div className="relative min-h-0 flex-1">
        {/* Positioned, so that what is hidden for screen readers in a message is placed in here, not far below the page. */}
        <div ref={scroller} onScroll={onScroll} tabIndex={0} aria-label="Messages" role="region" className="relative h-full overflow-y-auto overscroll-contain outline-none [overflow-anchor:none] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" data-chat-scroller>
          <div ref={content} className="content-width chat-gutter flex min-h-full flex-col gap-4 px-4 pt-2 pb-4">
            {/* The welcome card is posted once the first Clot's container is up, which can take a while on a first start. */}
            {settingUp && items.length === 0 ? (
              <p className="flex items-center gap-2 text-body text-muted-foreground" role="status">
                <Spinner />
                Starting {label}. This can take a minute.
              </p>
            ) : null}
            <ChatRefetch value={refetch}>
              <DiscussContext value={waiting === null ? undefined : discuss}>
                <MessageList items={items} openAsks={asks} outcomes={outcomes} focusAsk={focusAsk} onRetry={retry} onRewind={locked || state?.closing ? undefined : (id) => void rewind.rewind(id)} rewinding={rewind.busy} />
              </DiscussContext>
            </ChatRefetch>
            {state?.state === "working" && !lastIsStreaming ? (
              <p className="flex items-center gap-2 text-caption text-muted-foreground" role="status">
                <span className="size-1.5 animate-pulse rounded-full bg-highlight" aria-hidden />
                {label} is working
              </p>
            ) : null}
            {state?.state === "failed" ? <p className="text-caption text-primary-ink">{readableText(state.reason, "The last turn failed.")}</p> : null}
          </div>
        </div>
        {loadingOlder ? <Skeleton className="absolute inset-x-4 top-2 mx-auto h-10 max-w-sm" role="status" aria-label="Loading earlier messages" /> : null}
        {newBelow ? (
          <Button size="sm" onClick={jumpToEnd} className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full shadow-pop">
            <ArrowDownIcon weight="bold" aria-hidden />
            New messages
          </Button>
        ) : null}
      </div>
      <div className="shrink-0 pt-1">
        <div className="content-width">
          <Composer ref={composer} clot={clot} label={label} onSend={send} disabled={connection === "down"} locked={locked} placeholder={settingUp ? COMPOSER_LOCKED : undefined} working={state?.state === "working"} onStop={stop} waiting={waiting !== null} discussion={discussion} ended={discussion ? undefined : picked} onExitDiscussion={exitDiscussion} />
        </div>
      </div>
      <ConfirmDialog open={skipping} onOpenChange={setSkipping} title="Skip setup?" description="You can do all of this later in Settings" confirmLabel="Skip setup" cancelLabel="Keep going" onConfirm={skip} />
      <ConfirmDialog
        open={rewind.confirming !== undefined}
        onOpenChange={(open) => !open && rewind.cancel()}
        title="Rewind to here?"
        description={
          <>
            This removes everything after this message. It does not undo:
            <span role="list" className="mt-2 flex flex-col gap-1">
              {rewind.confirming?.map((item, i) => (
                <span key={i} role="listitem" className="block">
                  {item.text}
                </span>
              ))}
            </span>
          </>
        }
        confirmLabel="Rewind"
        onConfirm={rewind.confirm}
      />
    </div>
  );
}
