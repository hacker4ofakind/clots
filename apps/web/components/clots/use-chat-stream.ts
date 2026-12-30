"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { MessagePage, MessageView, TeachCard, WidgetBlock, WorkersResponse } from "@clots/ui-api-schemas";
import { api } from "@/lib/api-client";
import { useAppState } from "./app-state";
import { toItems, type Ended, type Item } from "./chat-items";

/**
 * A chat's messages, kept live: what the page came with, then what the stream brings (new messages, text growing, activity, workers),
 * and a fresh fetch merged in whenever the stream says to look again (it came back after a break).
 */
export function useChatStream(clot: string, initial: MessagePage) {
  const { subscribe, onResync } = useAppState();
  const [items, setItems] = useState<Item[]>(() => toItems(initial));
  const [hasMore, setHasMore] = useState(initial.hasMore);
  /** The items as last drawn, for the stream's handler to look at without being re-made for each change. */
  const shown = useRef(items);
  useEffect(() => {
    shown.current = items;
  });
  /** How asks ended, from the stream: a card folds to this line the moment it arrives. */
  const [outcomes, setOutcomes] = useState<Record<number, Ended>>({});

  /** The messages the stream brought while a refetch was on its way: newer than the page, whatever their time says. */
  const arrivals = useRef<Set<string>>(undefined);

  /** The messages the stream changed meanwhile, as it last sent them: newer than the page too. */
  const updates = useRef<Map<string, MessageView>>(undefined);

  /** Counts rewinds seen: a page requested before one is stale and is dropped. */
  const removals = useRef(0);
  /** Only the newest request's page is applied: an older one may have missed what came after it. */
  const latest = useRef(0);

  const refetch = useCallback(async () => {
    const stamp = removals.current;
    const mine = (latest.current += 1);
    const during = new Set<string>();
    arrivals.current = during;
    const updated = new Map<string, MessageView>();
    updates.current = updated;
    try {
      const page = await api<MessagePage>(`/clots/${encodeURIComponent(clot)}/messages`);
      // What the page fetched is merged into what the chat has, never swapped for it: a message the stream brought while the
      // request was on its way is newer than the page and must stay. The server's copy wins for a message both have,
      // unless the stream changed that one meanwhile.
      if (stamp !== removals.current || mine !== latest.current) return;
      const fresh = toItems(page);
      setItems((current) => {
        const byId = new Map(current.map((i) => [i.message.id, i]));
        // A message the server no longer has, from where the page begins on, was rewound away while this window was not listening.
        // One the stream brought meanwhile, and one not sent yet, stay.
        // An empty page with nothing older to load means the whole chat was rewound.
        const first = fresh[0]?.message.createdAt ?? (page.hasMore ? undefined : 0);
        if (first !== undefined) {
          const kept = new Set(fresh.map((f) => f.message.id));
          for (const [id, i] of byId) if (i.status === undefined && (!i.streaming || fresh.length === 0) && !kept.has(id) && !during.has(id) && i.message.createdAt >= first) byId.delete(id);
        }
        for (const f of fresh) byId.set(f.message.id, { ...f, message: updated.get(f.message.id) ?? f.message, images: byId.get(f.message.id)?.images });
        return [...byId.values()].sort((a, b) => a.message.createdAt - b.message.createdAt);
      });
      setHasMore((h) => h || page.hasMore);
    } catch {
      // The banner says the daemon is away; the next resync fetches again.
    } finally {
      if (arrivals.current === during) arrivals.current = undefined;
      if (updates.current === updated) updates.current = undefined;
    }
  }, [clot]);
  useEffect(() => onResync(() => void refetch()), [onResync, refetch]);

  const refetchWorkers = useCallback(async (turnId: string) => {
    try {
      const res = await api<WorkersResponse>(`/turns/${encodeURIComponent(turnId)}/workers`);
      setItems((list) => list.map((i) => (i.message.kind === "workers" && i.message.ref === turnId ? { ...i, workers: res.workers } : i)));
    } catch {
      // Nothing to show yet.
    }
  }, []);

  useEffect(
    () =>
      subscribe((event) => {
        const d = event.data;
        if (event.type === "ask.closed" && d.clot === clot) setOutcomes((o) => ({ ...o, [d.id]: { text: d.outcome, result: d.result } }));
        if (event.type === "workers.updated" && d.clot === clot) void refetchWorkers(d.turnId);
        // A Teach card moved on (writing, ready, saved): it takes the card the daemon sent, in the place its message is.
        if (event.type === "teach.updated" && d.clot === clot) {
          const card = d.card as TeachCard;
          setItems((list) => list.map((i) => (i.message.kind === "teach" && i.message.ref === card.id ? { ...i, teach: card } : i)));
        }
        if (d?.clot !== clot) return;
        // An ask's card is its message: if the page connected a moment before it, the message may have been missed; look again.
        if (event.type === "ask.opened") void refetch();
        if (event.type === "message.removed") {
          // A rewind: the message and everything after it are gone, here as in every window. A message this window never had is looked for on the server.
          const from = d.from as string;
          removals.current += 1;
          if (!shown.current.some((i) => i.message.id === from)) void refetch();
          setItems((list) => {
            const at = list.findIndex((i) => i.message.id === from);
            return at >= 0 ? list.slice(0, at) : list;
          });
          return;
        }
        if (event.type === "message.created" || event.type === "message.done") {
          const message = d.message as MessageView;
          arrivals.current?.add(message.id);
          setItems((list) => {
            const at = list.findIndex((i) => i.message.id === message.id);
            if (at >= 0) return list.map((i, j) => (j === at ? { ...i, message, status: undefined, streaming: false } : i));
            return [...list, { message }];
          });
          if (message.kind === "workers" && message.ref) void refetchWorkers(message.ref);
        } else if (event.type === "message.updated") {
          // A widget was written again: the message as it now stands, in the place the old one was.
          const message = d.message as MessageView;
          updates.current?.set(message.id, message);
          setItems((list) => list.map((i) => (i.message.id === message.id ? { ...i, message, streaming: false } : i)));
        } else if (event.type === "widget.status") {
          // One widget changed (checked, its files copied, submitted): its block is replaced, the rest of the message is as it was.
          const block = d.block as WidgetBlock;
          setItems((list) =>
            list.map((i) => {
              if (i.message.id !== d.messageId) return i;
              const blocks = i.message.blocks ?? [];
              const next = blocks.some((b) => b.index === block.index) ? blocks.map((b) => (b.index === block.index ? block : b)) : [...blocks, block].sort((a, b) => a.index - b.index);
              return { ...i, message: { ...i.message, blocks: next } };
            }),
          );
        } else if (event.type === "message.delta") {
          arrivals.current?.add(d.id);
          setItems((list) => {
            const at = list.findIndex((i) => i.message.id === d.id);
            if (at >= 0) return list.map((i, j) => (j === at ? { ...i, message: { ...i.message, text: i.message.text + d.delta }, streaming: true } : i));
            return [...list, { streaming: true, message: { id: d.id, clot, sessionId: null, kind: "clot", text: d.delta, ref: null, data: null, createdAt: Date.now(), images: 0 } }];
          });
        } else if (event.type === "activity") {
          arrivals.current?.add(d.message.id);
          setItems((list) => (list.some((i) => i.message.id === d.message.id) ? list : [...list, { message: d.message }]));
        }
      }),
    [subscribe, clot, refetch, refetchWorkers],
  );

  return { refetch, items, setItems, hasMore, setHasMore, outcomes };
}
