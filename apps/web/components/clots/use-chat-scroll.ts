"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { MessagePage } from "@clots/ui-api-schemas";
import { api } from "@/lib/api-client";
import { toItems, type Item } from "./chat-items";

const NEAR_BOTTOM = 80;
/** Scrolling up to within this many pixels of the top asks for the earlier messages. */
const NEAR_TOP = 200;

/** How many pages of earlier messages are loaded to find an ask. */
const MOST_PAGES = 40;

const RESTORE_KEY = "clots:chat-scroll";

/** Remembers where a chat was scrolled to before it is left for a Clapboard's page, so back puts it there. */
export function rememberChatScroll(clot: string): void {
  const el = document.querySelector<HTMLElement>("[data-chat-scroller]");
  if (!el) return;
  try {
    sessionStorage.setItem(RESTORE_KEY, JSON.stringify({ clot, top: el.scrollTop, atEnd: el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM }));
  } catch {
    // Without storage the chat opens at its end, as it always does.
  }
}

/**
 * A chat's scrolling: it follows the end while the user is at it, says there is something new below when they are not, loads earlier
 * messages when they scroll up and puts the view back where it was when those come in above it, and scrolls to an ask it was told to focus.
 */
export function useChatScroll({ clot, items, setItems, hasMore, setHasMore, focusAsk }: { clot: string; items: Item[]; setItems: Dispatch<SetStateAction<Item[]>>; hasMore: boolean; setHasMore: Dispatch<SetStateAction<boolean>>; focusAsk: number | undefined }) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  /** Whether the view is at the end of the chat, and so follows what arrives. */
  const stick = useRef(true);
  /** Where the view was at the last scroll, to tell the user scrolling up from the chat growing below. */
  const lastTop = useRef(0);
  /** Set while older messages are being added above: where the view was, so it can be put back. */
  const anchor = useRef<{ height: number; top: number }>(undefined);
  const known = useRef(items.length);
  const restored = useRef(false);
  const [newBelow, setNewBelow] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const toEnd = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    // So a scroll up that comes before this one's event is still seen as going up from here.
    lastTop.current = el.scrollTop;
  }, []);

  /**
   * Whether to move to the end now. A scroll up whose event has not been handled yet counts as leaving: what arrives, or is drawn,
   * in the moment between must not pull the user back down. A view moved up by less than that is the browser's own doing (a line
   * that was taken out) and still follows.
   */
  const follows = useCallback(() => {
    const el = scroller.current;
    if (!el || anchor.current) return false;
    if (el.scrollTop < lastTop.current && el.scrollHeight - el.scrollTop - el.clientHeight >= NEAR_BOTTOM) stick.current = false;
    return stick.current;
  }, []);

  // After every change of the messages: put the view back where it was when older ones came in above it, follow the end when
  // the user is at it, and otherwise say there is something new below.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (!restored.current) {
      restored.current = true;
      try {
        const saved = JSON.parse(sessionStorage.getItem(RESTORE_KEY) ?? "null") as { clot: string; top: number; atEnd: boolean } | null;
        sessionStorage.removeItem(RESTORE_KEY);
        if (saved && saved.clot === clot && !saved.atEnd) {
          stick.current = false;
          known.current = items.length;
          el.scrollTop = saved.top;
          return;
        }
      } catch {
        // Nothing saved.
      }
    }
    const added = items.length - known.current;
    known.current = items.length;
    if (anchor.current) {
      el.scrollTop = anchor.current.top + (el.scrollHeight - anchor.current.height);
      anchor.current = undefined;
    } else if (follows()) {
      toEnd();
    } else if (added > 0 && items.slice(-added).some((i) => i.message.kind !== "user" && i.message.kind !== "activity")) {
      setNewBelow(true);
    }
  }, [items, toEnd, follows, clot]);

  // What changes the height without changing the messages (a picture arriving, the composer growing, the keyboard opening)
  // keeps the end in view too, when that is where the user is.
  useEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(() => {
      if (follows()) toEnd();
    });
    watch.observe(el);
    watch.observe(inner);
    // A line that goes and comes back within one frame (a card's error, cleared and said again) leaves the height as it was, so
    // no resize is seen, while the browser has already moved the view up by what was gone. What was put in is seen here.
    const added = new MutationObserver(() => {
      if (follows()) toEnd();
    });
    added.observe(inner, { childList: true, subtree: true });
    return () => {
      watch.disconnect();
      added.disconnect();
    };
  }, [toEnd, follows]);

  const loadOlder = useCallback(async () => {
    const first = items[0]?.message.id;
    const el = scroller.current;
    if (!hasMore || loadingOlder || !first || !el) return;
    setLoadingOlder(true);
    try {
      const page = await api<MessagePage>(`/clots/${encodeURIComponent(clot)}/messages?before=${encodeURIComponent(first)}`);
      // The layout effect puts the view back below what came in above it.
      anchor.current = { height: el.scrollHeight, top: el.scrollTop };
      setItems((list) => [...toItems(page), ...list]);
      setHasMore(page.hasMore);
    } catch {
      // Scrolling up again tries again.
    }
    setLoadingOlder(false);
  }, [items, hasMore, loadingOlder, clot, setItems, setHasMore]);

  /** The ask the view was put at, which is done once: what arrives later does not pull the user back to it. */
  const focused = useRef<number>(undefined);
  /** How many messages there were when earlier ones were last asked for on an ask's account, and how often that was. */
  const looked = useRef({ ask: 0, at: -1, times: 0 });
  useEffect(() => {
    if (focusAsk === undefined || focused.current === focusAsk) return;
    const target = document.querySelector<HTMLElement>(`[data-ask-id="${focusAsk}"]`);
    if (target) {
      focused.current = focusAsk;
      stick.current = false;
      target.scrollIntoView({ block: "center" });
      target.focus();
      return;
    }
    // Its card is further back: the earlier messages are loaded until it is there. A load that failed is not tried again from here.
    const { ask, at, times } = looked.current;
    if (!hasMore || loadingOlder || (ask === focusAsk && (at === items.length || times >= MOST_PAGES))) return;
    looked.current = { ask: focusAsk, at: items.length, times: ask === focusAsk ? times + 1 : 1 };
    stick.current = false;
    void loadOlder();
  }, [focusAsk, items.length, hasMore, loadingOlder, loadOlder]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    // The end is left only by scrolling up. A scroll event can be handled after a card below has grown (it drew its controls a
    // moment late), and the distance alone would then read as the user having gone away from the end.
    if (el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM) stick.current = true;
    else if (el.scrollTop < lastTop.current) stick.current = false;
    lastTop.current = el.scrollTop;
    if (stick.current) setNewBelow(false);
    if (el.scrollTop < NEAR_TOP) void loadOlder();
  };

  /** Sending a message follows the end, wherever the view was. */
  const followEnd = useCallback(() => {
    stick.current = true;
    lastTop.current = scroller.current?.scrollTop ?? 0;
  }, []);
  const jumpToEnd = useCallback(() => {
    stick.current = true;
    toEnd();
    setNewBelow(false);
  }, [toEnd]);

  return { scroller, content, onScroll, newBelow, loadingOlder, followEnd, jumpToEnd };
}
