"use client";

import { useCallback, useEffect, useState } from "react";
import type { ClapboardSummary } from "@clots/ui-api-schemas";
import { api, ApiFailure } from "@/lib/api-client";
import { useAppState } from "./app-state";

/** What is known of each Clot's Clapboards, shared by everything on the page that shows them. */
const known = new Map<string, ClapboardSummary[] | "unavailable">();

/** The title of a Clapboard the page already knows of, for a pane's name. */
export function knownTitle(clot: string, slug: string): string | undefined {
  const list = known.get(clot);
  return Array.isArray(list) ? list.find((c) => c.slug === slug)?.title : undefined;
}

/**
 * A Clot's published Clapboards, newest first, kept live: fetched when first asked for, and again when one of them has a new version or
 * is taken down, and when the stream comes back from a break. `"unavailable"` is a Clot the user does not have (a link to it opens nothing).
 */
export function useClapboards(clot: string | undefined): ClapboardSummary[] | "unavailable" | undefined {
  const { subscribe, onResync } = useAppState();
  const [value, setValue] = useState<ClapboardSummary[] | "unavailable" | undefined>(() => (clot === undefined ? undefined : known.get(clot)));

  const load = useCallback(async () => {
    if (clot === undefined) return;
    try {
      const list = await api<ClapboardSummary[]>(`/clapboards/${encodeURIComponent(clot)}`);
      known.set(clot, list);
      setValue(list);
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 404) {
        known.set(clot, "unavailable");
        setValue("unavailable");
      }
      // Otherwise the banner says the daemon is away; the next event or resync asks again.
    }
  }, [clot]);

  const [clotBefore, setClotBefore] = useState(clot);
  if (clotBefore !== clot) {
    setClotBefore(clot);
    setValue(clot === undefined ? undefined : known.get(clot));
  }
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a fetch on mount: the state is set after the await, not in the effect's own run
    void load();
  }, [load]);
  useEffect(() => onResync(() => void load()), [onResync, load]);
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === "clapboard.updated" && event.data?.clot === clot) void load();
      }),
    [subscribe, clot, load],
  );
  return value;
}
