"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { fetchImported } from "@/lib/import/current";
import type { Current, ImportClot } from "@/lib/import/rows";
import type { Manifest } from "@/lib/import/scan";
import { useOnboarding } from "@/lib/use-onboarding";
import { useAppState } from "../app-state";
import { ImportDialog } from "../import/import-dialog";
import { PickerCard } from "../import/picker-card";
import { AnswerError, type CardProps } from "./frame";
import { useSetupAnswer } from "./use-setup-answer";

const NOTHING: Current = { plugins: [], skills: [], tools: [], mcpServers: [], rules: [] };

/**
 * The import in the setup chat: the folder picker and the same dialog Settings opens. The card is answered when the dialog closes
 * after something was imported or set up; closed without, it stays.
 */
export function ImportSetup({ messageId }: CardProps<"import">) {
  const status = useOnboarding();
  const { send, retry, pending, error } = useSetupAnswer(messageId);
  const skip = () => void send({ step: "import", services: [], skipped: true }, "skip");

  if (status === undefined) return <Skeleton className="h-9 w-64" role="status" aria-label="Loading" />;
  return (
    <div className="flex flex-col gap-3">
      <Picker clot={status.clot} disabled={pending !== undefined} skipping={pending === "skip"} onSkip={skip} onImported={(importId, services) => void send({ step: "import", services, ...(importId === undefined ? {} : { importId }) })} />
      <AnswerError error={error} onRetry={retry} />
    </div>
  );
}

/** The folder picker card and the import dialog it opens. */
function Picker({ clot, disabled, skipping, onSkip, onImported }: { clot: string | undefined; disabled: boolean; skipping: boolean; onSkip: () => void; onImported: (importId: string | undefined, services: string[]) => void }) {
  const { clots } = useAppState();
  const [current, setCurrent] = useState<Current>();
  const [failed, setFailed] = useState(false);
  const [scanned, setScanned] = useState<Manifest>();
  const importId = useRef<string>(undefined);
  const services = useRef(new Set<string>());
  /** The dialog closed itself with everything in. */
  const finished = useRef(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setCurrent(await fetchImported());
    } catch {
      setFailed(true);
    }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- a fetch on mount: the state is set after the await, not in the effect's own run
  useEffect(() => void load(), [load]);

  // The setup chat's Clot first: the dialog posts its summary in the first one's chat.
  const importClots = useMemo<ImportClot[]>(() => [...clots].sort((a, b) => Number(b.name === clot) - Number(a.name === clot)).map((c) => ({ name: c.name, repository: c.repository })), [clots, clot]);

  return (
    <>
      <PickerCard disabled={disabled || current === undefined} skipping={skipping} onScanned={setScanned} onSkip={onSkip} />
      {failed ? <AnswerError error="What is imported already could not be read." onRetry={() => void load()} /> : null}
      <ImportDialog
        manifest={scanned}
        clots={importClots}
        current={current ?? NOTHING}
        onAccepted={() => undefined}
        onboarding={{
          onImported: (id) => void (importId.current = id),
          onServices: (names) => names.forEach((name) => services.current.add(name)),
          onFinished: () => void (finished.current = true),
        }}
        onClose={() => {
          setScanned(undefined);
          if (finished.current || importId.current !== undefined || services.current.size > 0) onImported(importId.current, [...services.current]);
          else void load();
        }}
      />
    </>
  );
}
