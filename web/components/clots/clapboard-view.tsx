"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { ClapboardState, ClapboardView as ClapboardData } from "@clots/ui-api-schemas";
import { ClariteeWidget } from "@/components/claritee/widget";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiFailure } from "@/lib/api-client";
import { widgetFailureText } from "@/lib/readable-error";
import { chunkChanges, StoredSync, type StoredChange } from "@/lib/stored-sync";
import { useAppState } from "./app-state";
import { useOpenClapboard } from "./clapboard-link";

const now = () => Date.now();

/**
 * One Clapboard, in the side pane or on its page, under a small heading with its `Title` (the Title itself draws nothing): its newest source drawn by Claritee, kept live (a new version arrives on the stream and
 * replaces the source, the widget keeping `reactful` values whose names remain), its `stored` values loaded first and saved as they change,
 * and its submit sent to the Clot that owns it, naming the Clapboard.
 */
export function ClapboardView({ clot, slug, initial, initialState }: { clot: string; slug: string; initial?: ClapboardData; initialState?: ClapboardState }) {
  const { subscribe, onResync } = useAppState();
  const [data, setData] = useState<ClapboardData | undefined>(initial);
  const [stored, setStored] = useState<Record<string, unknown> | undefined>(initialState?.values);
  const [gone, setGone] = useState(false);
  const open = useOpenClapboard();
  const base = `/clapboards/${encodeURIComponent(clot)}/${encodeURIComponent(slug)}`;

  // Only the newest read counts: an answer that was on its way when the board was taken down must not bring it back.
  const latestLoad = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latestLoad.current;
    try {
      const [view, state] = await Promise.all([api<ClapboardData>(base), stored === undefined ? api<ClapboardState>(`${base}/state`) : Promise.resolve(undefined)]);
      if (mine !== latestLoad.current) return;
      setData(view);
      if (state) setStored(state.values);
      setGone(false);
    } catch (error) {
      if (mine !== latestLoad.current) return;
      // A board the daemon no longer has is gone, whether or not the removal event arrived; any other failure is the banner's business, and the next event or resync asks again.
      if (error instanceof ApiFailure && error.status === 404) setGone(true);
    }
  }, [base, stored]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a fetch on mount: the state is set after the await, not in the effect's own run
    if (!data) void load();
  }, [data, load]);
  useEffect(() => onResync(() => void load()), [onResync, load]);
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type !== "clapboard.updated" || event.data?.clot !== clot || event.data?.slug !== slug) return;
        if (event.data.removed) {
          latestLoad.current++;
          setGone(true);
        } else void load();
      }),
    [subscribe, clot, slug, load],
  );

  // What the user changes is saved 500 ms later, and at once when the page is hidden or closed. A change is also kept in this browser until
  // the daemon has answered for it, so a reload that overtakes the request does not lose it: the next page shows it and sends it again.
  const sync = useMemo(() => {
    const pendingKey = `clots.stored-pending:${base}`;
    const ownKey = `${pendingKey}:${crypto.randomUUID()}`;
    return new StoredSync({
        send: async (changes) => {
          for (const part of chunkChanges(changes)) await api(`${base}/state`, { method: "PUT", body: { changes: part } });
        },
        sendNow: async (changes) => {
          const res = await fetch(`/api/d${base}/state`, { method: "PUT", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ changes }) });
          if (!res.ok) throw new Error(`The daemon answered ${res.status}.`);
        },
        schedule: (fn, ms) => setTimeout(fn, ms),
        cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
        now,
        store: {
          // Each page keeps its own entry, so one tab's save never erases another tab's unsent changes. A new page adopts the entries
          // other pages left (sending a change twice is harmless: the daemon keeps the newest write) and keeps them under its own.
          load: () => {
            const found: StoredChange[] = [];
            for (let i = localStorage.length - 1; i >= 0; i--) {
              const key = localStorage.key(i);
              // The key an earlier release used (no suffix) is adopted too, and removed once its changes are taken over.
              if (!key || key === ownKey || (key !== pendingKey && !key.startsWith(`${pendingKey}:`))) continue;
              try {
                found.push(...(JSON.parse(localStorage.getItem(key) ?? "[]") as StoredChange[]));
                localStorage.removeItem(key);
              } catch {
                localStorage.removeItem(key);
              }
            }
            return found;
          },
          save: (changes) => (changes.length === 0 ? localStorage.removeItem(ownKey) : localStorage.setItem(ownKey, JSON.stringify(changes))),
        },
      });
  }, [base]);
  // Changes an earlier page left unsent: shown over the daemon's values (its read may have come before that page's request did) and sent again.
  const [recovered, setRecovered] = useState<Record<string, unknown>>();
  useEffect(() => {
    const found = sync.recover();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage can only be read in the browser, after hydration
    if (found.length > 0) setRecovered(Object.fromEntries(found.map((c) => [c.name, c.value])));
  }, [sync]);
  const shown = useMemo(() => (stored === undefined || !recovered ? stored : { ...stored, ...recovered }), [stored, recovered]);
  // A board taken down drops what this page held for it: the name may be used again for a new board, which starts with its own values and none of these edits.
  useEffect(() => {
    if (!gone) return;
    sync.discard();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- runs once, when the board is taken down
    setStored(undefined);
    setRecovered(undefined);
  }, [gone, sync]);
  useEffect(() => {
    const hide = () => document.visibilityState === "hidden" && sync.flushNow();
    const leave = () => sync.flushNow();
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", leave);
      sync.flushNow();
    };
  }, [sync]);

  const files = useMemo(() => Object.fromEntries((data?.files ?? []).map((f) => [f.path, { id: f.id, name: f.name, size: f.size }])), [data?.files]);
  const onSubmit = useCallback(
    async (lines: string) => {
      await api(`/clots/${encodeURIComponent(clot)}/messages`, { method: "POST", body: { id: crypto.randomUUID(), text: `From the widget in the Clapboard "${data?.title ?? slug}":\n${lines}`, clapboard: slug } });
      toast("Sent");
    },
    [clot, slug, data?.title],
  );

  // A part that failed to draw is told to the Clot (the checker cannot see it), once per version and kind of failure.
  const reported = useRef(new Set<string>());
  const version = data?.version;
  const onError = useCallback(
    (error: unknown) => {
      console.warn("Clapboard:", error);
      if (version === undefined) return;
      const message = widgetFailureText(error);
      const key = `${version}:${message}`;
      if (reported.current.has(key)) return;
      reported.current.add(key);
      void api(`${base}/render-errors`, { method: "POST", body: { version, message } }).catch(() => undefined);
    },
    [base, version],
  );

  if (gone) return <p className="text-body text-muted-foreground">This Clapboard was taken down.</p>;
  if (!data || stored === undefined) return <Skeleton role="status" aria-label="Loading the Clapboard" className="h-40 w-full rounded-card" />;
  return (
    <>
      <header className="mb-4">
        <h1 data-clapboard-title="" className="text-[15px] leading-6 font-semibold text-foreground">
          {data.title}
        </h1>
      </header>
      <ClariteeWidget
        key={recovered ? "recovered" : "loaded"}
        source={data.source}
        scope="clapboard"
        clot={clot}
        files={files}
        stored={shown}
        onStored={(name, value) => sync.change(name, value)}
        onSubmit={onSubmit}
        onOpenClapboard={(c, s) => open(c, s)}
        onError={onError}
      />
    </>
  );
}
