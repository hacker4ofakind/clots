"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import type { WidgetBlock } from "@clots/ui-api-schemas";
import { ClariteeWidget } from "@/components/claritee/widget";
import { WidgetFailed } from "@/components/claritee/error-placeholder";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiFailure } from "@/lib/api-client";
import { readableError, widgetFailureText } from "@/lib/readable-error";
import { isStepDone } from "@/lib/use-onboarding";
import { useChatRefetch } from "./chat-refetch";
import { useOpenClapboard } from "./clapboard-link";

/** Stands where a widget will be: the Clot is still writing it, or being asked to write it again. */
export function WidgetSkeleton() {
  return <Skeleton role="status" aria-label="Preparing a widget" data-widget-skeleton="" className="my-2 h-24 w-full max-w-xl rounded-card" />;
}

export { WidgetFailed };

/**
 * A widget of a Clot's reply, drawn once the daemon has passed it. A submit goes to the Clot as an ordinary message, made once and
 * reused if it is sent again, so a retry never submits twice; what was submitted comes back with the block and freezes it everywhere.
 * A refused submit says why under the widget, which unlocks again. A `withdrawn` one was replaced and cannot be used.
 */
export function WidgetBlockView({ clot, messageId, block, source, withdrawn }: { clot: string; messageId: string; block: WidgetBlock; source: string; withdrawn?: boolean }) {
  const openClapboard = useOpenClapboard();
  const submitId = useRef<string | undefined>(undefined);
  const [refused, setRefused] = useState<string>();
  const refetch = useChatRefetch();
  const reported = useRef(new Set<string>());
  const onSubmit = useCallback(
    async (lines: string, values: Record<string, string>) => {
      submitId.current ??= crypto.randomUUID();
      setRefused(undefined);
      try {
        await api(`/clots/${encodeURIComponent(clot)}/messages`, { method: "POST", body: { id: submitId.current, text: `From the widget:\n${lines}`, widget: { messageId, block: block.index, values } } });
      } catch (error) {
        if (error instanceof ApiFailure) {
          setRefused(readableError(error, "That could not be sent. Try again."));
          // The step was answered elsewhere or replaced: the chat is fetched again, and the widget shows as it now is.
          if (isStepDone(error)) void refetch();
        }
        throw error;
      }
    },
    [clot, messageId, block.index, refetch],
  );
  // A part that failed to draw is told to the Clot, once per kind of failure.
  const onError = useCallback(
    (error: unknown) => {
      const message = widgetFailureText(error);
      if (reported.current.has(message)) return;
      reported.current.add(message);
      void api(`/clots/${encodeURIComponent(clot)}/messages/${encodeURIComponent(messageId)}/widget-errors`, { method: "POST", body: { block: block.index, message } }).catch(() => undefined);
    },
    [clot, messageId, block.index],
  );
  const files = useMemo(() => Object.fromEntries((block.files ?? []).map((f) => [f.path, { id: f.id, name: f.name, size: f.size }])), [block.files]);
  return (
    // A change to the widget, or another press, clears what the last one was refused for.
    <div onClickCapture={() => setRefused(undefined)} onInput={() => setRefused(undefined)}>
      <ClariteeWidget source={source} scope="inline" clot={clot} files={files} submitted={block.submitted} withdrawn={withdrawn} onSubmit={onSubmit} onError={onError} onOpenClapboard={(c, slug) => openClapboard(c, slug)} />
      {refused !== undefined && !withdrawn && block.submitted === undefined ? (
        <p role="alert" className="mt-2 text-label font-normal text-primary-ink">
          {refused}
        </p>
      ) : null}
    </div>
  );
}
