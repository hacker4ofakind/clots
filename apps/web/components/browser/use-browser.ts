"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { browserStateSchema, type BrowserState } from "@clots/ui-api-schemas";
import { useAppState } from "@/components/clots/app-state";
import { api, ApiFailure } from "@/lib/api-client";
import { readableError } from "@/lib/readable-error";
import { INPUT_REPORT_MS } from "./stream-math";

export type BrowserAction = "start" | "takeover" | "giveback" | "done" | "show" | "new-tab" | "close-tab" | "navigate" | "back" | "forward" | "reload" | "pane-closed" | "input" | "open-intervention" | "teach/stop";

/** Calls one of the live view's endpoints. Bodies are always JSON (`{}` when empty): a body-less POST is answered with 415. */
export function browserCall<T = unknown>(clot: string, action: BrowserAction, body: object = {}): Promise<T> {
  return api<T>(`/clots/${encodeURIComponent(clot)}/browser/${action}`, { method: "POST", body });
}

/** The worker a 409 asks the user to confirm closing a tab of, or undefined when the answer is anything else. */
function confirmAsked(body: unknown): string | undefined {
  const details = typeof body === "object" && body !== null && "details" in body ? (body as { details: unknown }).details : undefined;
  if (typeof details !== "object" || details === null || (details as { confirm?: unknown }).confirm !== "worker-running") return undefined;
  const worker = (details as { worker?: unknown }).worker;
  return typeof worker === "string" ? worker : "A worker";
}

/** The browser's state as the daemon last said it, or undefined before the first answer. */
export interface BrowserView {
  state: BrowserState | undefined;
  /**
   * Runs a user action; a refusal or a failure shows as a toast, and what the daemon answered is the state from then on. When the daemon
   * asks for a confirmation first (closing the tab of a running worker), `onConfirm` is told whose it is instead, and no toast shows.
   */
  run: (action: BrowserAction, body?: object, onConfirm?: (worker: string) => void) => Promise<boolean>;
  /** An action is on its way. */
  busy: boolean;
}

/**
 * One Clot's browser for the live view: loaded when asked for and kept live from `browser.state` events (each carries the whole state),
 * fetched again when the event stream comes back from a break. Opening the view starts the browser (a start counts as watching).
 */
export function useBrowser(clot: string): BrowserView {
  const { subscribe, onResync } = useAppState();
  const [state, setState] = useState<BrowserState>();
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setState(browserStateSchema.parse(await api(`/clots/${encodeURIComponent(clot)}/browser/state`)));
    } catch {
      // The banner says the daemon is away; the next event or resync asks again.
    }
  }, [clot]);

  const [clotBefore, setClotBefore] = useState(clot);
  if (clotBefore !== clot) {
    setClotBefore(clot);
    setState(undefined);
  }
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a fetch on mount: the state is set after the await, not in the effect's own run
    void load();
    // Opening the live view starts the browser. Its answer is the state, which an event may already have said.
    void browserCall<unknown>(clot, "start").then(
      (answer) => {
        const parsed = browserStateSchema.safeParse(answer);
        if (parsed.success) setState(parsed.data);
      },
      (error) => toast.error("The browser could not be started", { description: readableError(error, "Try again in a moment.") }),
    );
  }, [clot, load]);
  useEffect(() => onResync(() => void load()), [onResync, load]);

  // A browser that stops under an open view (it crashed, or was stopped from outside) is started again, so the view does not sit on
  // "Starting the browser" for good. It tries three times in a row; a minute of running resets the count.
  const clotRef = useRef(clot);
  useEffect(() => {
    clotRef.current = clot;
  }, [clot]);
  const restarts = useRef(0);
  const wasRunning = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const status = state?.status;
  // The pending retry belongs to the view: a status change in between (starting, waiting) does not cancel it, recovery, closing or another Clot does.
  useEffect(() => {
    if (status === "running" && retry.current !== undefined) {
      clearTimeout(retry.current);
      retry.current = undefined;
    }
  }, [status]);
  useEffect(
    () => () => {
      if (retry.current !== undefined) clearTimeout(retry.current);
      retry.current = undefined;
    },
    [clot],
  );
  useEffect(() => {
    if (status === "running") {
      wasRunning.current = true;
      const settled = setTimeout(() => (restarts.current = 0), 60_000);
      return () => clearTimeout(settled);
    }
    if (status === "stopped" && wasRunning.current && restarts.current < 3) {
      wasRunning.current = false;
      restarts.current += 1;
      const forClot = clot;
      void browserCall<unknown>(clot, "start").then(
        (answer) => {
          const parsed = browserStateSchema.safeParse(answer);
          if (parsed.success) setState(parsed.data);
        },
        () => {
          // The start failed (a cooldown refusal included, which waits it out): try again shortly, up to the three attempts.
          if (forClot !== clotRef.current) return;
          wasRunning.current = true;
          retry.current = setTimeout(() => setAttempt((n) => n + 1), 10_000);
        },
      );
    }
  }, [clot, status, attempt]);
  useEffect(() => {
    restarts.current = 0;
    wasRunning.current = false;
  }, [clot]);
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type !== "browser.state" || event.data?.clot !== clot) return;
        const parsed = browserStateSchema.safeParse(event.data);
        if (parsed.success) setState(parsed.data);
      }),
    [subscribe, clot],
  );

  const run = useCallback(
    async (action: BrowserAction, body: object = {}, onConfirm?: (worker: string) => void) => {
      setBusy(true);
      try {
        const answer = await browserCall<unknown>(clot, action, body);
        const parsed = browserStateSchema.safeParse(answer);
        if (parsed.success) setState(parsed.data);
        return true;
      } catch (error) {
        const asked = onConfirm && error instanceof ApiFailure && error.status === 409 ? confirmAsked(error.body) : undefined;
        if (asked !== undefined) {
          onConfirm!(asked);
          return false;
        }
        toast.error(error instanceof ApiFailure && error.status === 409 ? "That is not possible right now" : "That did not work", { description: readableError(error, "Try again in a moment.") });
        void load();
        return false;
      } finally {
        setBusy(false);
      }
    },
    [clot, load],
  );

  return { state, run, busy };
}

/**
 * Tells the daemon the user is really using the browser: a key or pointer press inside `area`, at most every 10 seconds (the daemon's
 * 30-minute lapse counts only this, never the stream's own traffic). Does nothing unless `active`.
 */
export function useInputReport(clot: string, area: { current: HTMLElement | null }, active: boolean): void {
  const last = useRef(0);
  useEffect(() => {
    const el = area.current;
    if (!active || !el) return;
    const report = () => {
      const now = Date.now();
      if (now - last.current < INPUT_REPORT_MS) return;
      last.current = now;
      void browserCall(clot, "input").catch(() => undefined);
    };
    el.addEventListener("keydown", report, true);
    el.addEventListener("pointerdown", report, true);
    return () => {
      el.removeEventListener("keydown", report, true);
      el.removeEventListener("pointerdown", report, true);
    };
  }, [clot, area, active]);
}
