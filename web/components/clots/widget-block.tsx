"use client";

import { useCallback, useMemo, useRef } from "react";
import type { WidgetBlock } from "@clots/ui-api-schemas";
import { ClariteeWidget } from "@/components/claritee/widget";
import { WidgetFailed } from "@/components/claritee/error-placeholder";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api-client";
import { widgetFailureText } from "@/lib/readable-error";
import { useOpenClapboard } from "./clapboard-link";

/** Stands where a widget will be: the Clot is still writing it, or being asked to write it again. */
export function WidgetSkeleton() {
  return <Skeleton role="status" aria-label="Preparing a widget" data-widget-skeleton="" className="my-2 h-24 w-full max-w-xl rounded-card" />;
}

export { WidgetFailed };

/**
 * A widget of a Clot's reply, drawn once the daemon has passed it. A submit goes to the Clot as an ordinary message, made once and
 * reused if it is sent again, so a retry never submits twice; what was submitted comes back with the block and freezes it everywhere.
 */
export function WidgetBlockView({ clot, messageId, block, source }: { clot: string; messageId: string; block: WidgetBlock; source: string }) {
  const openClapboard = useOpenClapboard();
  const submitId = useRef<string | undefined>(undefined);
  const reported = useRef(new Set<string>());
  const onSubmit = useCallback(
    async (lines: string, values: Record<string, string>) => {
      submitId.current ??= crypto.randomUUID();
      await api(`/clots/${encodeURIComponent(clot)}/messages`, { method: "POST", body: { id: submitId.current, text: `From the widget:\n${lines}`, widget: { messageId, block: block.index, values } } });
    },
    [clot, messageId, block.index],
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
  return <ClariteeWidget source={source} scope="inline" clot={clot} files={files} submitted={block.submitted} onSubmit={onSubmit} onError={onError} onOpenClapboard={(c, slug) => openClapboard(c, slug)} />;
}
