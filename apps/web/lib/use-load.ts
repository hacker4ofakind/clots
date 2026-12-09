"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useAppState } from "@/components/clots/app-state";
import { readableError } from "@/lib/readable-error";

export interface UseLoadOptions<T> {
  /** Runs after each successful load (not after `setData`). */
  onData?: (data: T) => void;
  /** One value: the hook loads again when it changes. */
  reloadOn?: unknown;
}

export interface UseLoad<T> {
  data: T | undefined;
  /** For a page that writes the data itself (a save's response): counts as an applied answer, so an older load cannot land after it. */
  setData: (next: T) => void;
  status: "loading" | "ready" | "failed";
  /** The sentence for a failed first load. */
  failure: string | undefined;
  retrying: boolean;
  /** Loads again, as `retrying` shows. Settles with its own call and never rejects. */
  retry: () => Promise<void>;
  /** A quiet load: it never changes the status once there is data. `loud` also toasts a failure that leaves old data showing. Never rejects. */
  reload: (options?: { loud?: boolean }) => Promise<void>;
  /** One more ordered read, for a page that asks again on its own timer: the answer is applied like a load's (an older one is dropped) and returned, or the current data when it was dropped. Rejects when the fetch fails. */
  poll: () => Promise<T>;
}

/**
 * The load of a page the person waits on, on the client: loading until the first answer, failed when the first load fails (with
 * Retry), and reloaded by itself when the stream resyncs (which the app state also calls when the tab becomes visible again) or `reloadOn` changes. A failed reload never
 * replaces data that is on screen.
 *
 * Each call gets an increasing number. An answer is applied if it is newer than the last one applied and dropped if older.
 */
export function useLoad<T>(fetcher: () => Promise<T>, options: UseLoadOptions<T> = {}): UseLoad<T> {
  const { onResync } = useAppState();
  const [data, setDataState] = useState<T>();
  const [status, setStatus] = useState<UseLoad<T>["status"]>("loading");
  const [failure, setFailure] = useState<string>();
  const [retrying, setRetrying] = useState(false);
  const fetcherRef = useRef(fetcher);
  const onDataRef = useRef(options.onData);
  const alive = useRef(false);
  const issued = useRef(0);
  const applied = useRef(0);
  const hasData = useRef(false);

  // Callers pass inline functions: the latest ones are read at call time, and a new identity never reloads.
  useEffect(() => {
    fetcherRef.current = fetcher;
    onDataRef.current = options.onData;
  });

  const current = useRef<T>(undefined);

  const run = useCallback(async (loud: boolean, rethrow = false): Promise<T | undefined> => {
    const call = ++issued.current;
    let value: T;
    try {
      value = await fetcherRef.current();
    } catch (error) {
      // An answer applied since this call began is newer than its failure: the failure says nothing about the page now.
      if (call < applied.current) return rethrow ? current.current : undefined;
      if (rethrow) throw error;
      if (!alive.current) return;
      if (hasData.current) {
        if (loud) toast(readableError(error, "Couldn't refresh this page."));
        return;
      }
      setStatus("failed");
      setFailure(readableError(error, "Couldn't load this page."));
      return;
    }
    if (!alive.current || call < applied.current) return current.current;
    applied.current = call;
    hasData.current = true;
    current.current = value;
    setDataState(value);
    setStatus("ready");
    setFailure(undefined);
    onDataRef.current?.(value);
    return value;
  }, []);

  const reload = useCallback(async (o?: { loud?: boolean }) => void (await run(o?.loud ?? false)), [run]);
  const poll = useCallback(async () => (await run(false, true)) as T, [run]);

  const retry = useCallback(async () => {
    setRetrying(true);
    try {
      await run(false);
    } finally {
      // Cleared by the call's own end, whatever its number: a reload that overtook it must not leave "Retrying…" showing.
      if (alive.current) setRetrying(false);
    }
  }, [run]);

  const setData = useCallback((next: T) => {
    applied.current = ++issued.current;
    hasData.current = true;
    current.current = next;
    setDataState(next);
    setStatus("ready");
    setFailure(undefined);
  }, []);

  // `alive` is set here and not only initialised: Strict Mode mounts, cleans up and mounts again.
  const { reloadOn } = options;
  useEffect(() => {
    alive.current = true;
    void run(false);
    return () => {
      alive.current = false;
    };
  }, [run, reloadOn]);

  useEffect(() => onResync(() => void run(false)), [run, onResync]);

  return { data, setData, status, failure, retrying, retry, reload, poll };
}
