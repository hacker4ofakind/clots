import { WarningCircleIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/**
 * What a page or a section of one shows in place of its content when its first load failed: the sentence and a Retry. It sits
 * under the page's header (which stays) as a bordered card like ListCard, with StatusPage's tile at a smaller size.
 */
export function LoadFailed({ message, retrying, onRetry }: { message: string; retrying: boolean; onRetry: () => void }) {
  return (
    <Card size="flush" role="alert" data-slot="load-failed" className="items-center gap-3 px-6 py-8 text-center">
      <span data-slot="load-failed-tile" className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground-soft">
        <WarningCircleIcon size={22} aria-hidden />
      </span>
      <p className="max-w-sm text-balance text-body text-muted-foreground">{message}</p>
      {/* A real type: some of these panels sit inside a form, where a default submit button would save a half-made edit. */}
      <Button type="button" variant="outline" disabled={retrying} onClick={onRetry}>
        {retrying ? "Retrying…" : "Retry"}
      </Button>
    </Card>
  );
}
