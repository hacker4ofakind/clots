"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiFailure } from "@/lib/api-client";
import { readableError } from "@/lib/readable-error";
import { useAppState } from "../app-state";
import { BuildProgress } from "../build-progress";
import { Markdown } from "../markdown";
import type { Build } from "../new-clot-state";
import type { CardProps } from "./frame";

const POLL_MS = 4000;

/**
 * How the project Clot's build goes. It is no step: the chat goes on beside it. After a daemon restart nothing is kept of a build,
 * so a Clot that is there was built, and one that is not failed.
 */
export function ProjectBuildSetup({ data, text }: CardProps<"project-build">) {
  const { subscribe, onResync } = useAppState();
  const { clot } = data;
  // An answered card is one whose Clot came up.
  const built = data.state === "answered";
  const [build, setBuild] = useState<Build>();
  const [retrying, setRetrying] = useState(false);

  const look = useCallback(async () => {
    try {
      setBuild(await api<Build>(`/clots/${encodeURIComponent(clot)}/build`));
    } catch (e) {
      if (!(e instanceof ApiFailure) || e.status !== 404) return;
      const list = await api<{ name: string }[]>("/clots").catch(() => undefined);
      if (list) setBuild({ step: list.some((c) => c.name === clot) ? "done" : "failed" });
    }
  }, [clot]);

  useEffect(() => subscribe((e) => e.type === "clot.build" && e.data.clot === clot && setBuild({ step: e.data.step, log: e.data.log })), [subscribe, clot]);
  useEffect(() => onResync(() => void look()), [onResync, look]);
  const over = built || build?.step === "done" || build?.step === "failed";
  useEffect(() => {
    if (over) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a fetch on mount: the state is set after the await, not in the effect's own run
    void look();
    const timer = setInterval(() => void look(), POLL_MS);
    return () => clearInterval(timer);
  }, [over, look]);

  const retry = async () => {
    setRetrying(true);
    try {
      await api(`/clots/${encodeURIComponent(clot)}/retry`, { method: "POST", body: {} });
      setBuild({ step: "cloning" });
    } catch (e) {
      setBuild({ step: "failed", log: readableError(e, "Another try could not be started.") });
    } finally {
      setRetrying(false);
    }
  };

  const now: Build | undefined = built ? { step: "done" } : build;
  return (
    <>
      {/* A failed build has its own heading, which "Setting up" above it would contradict. */}
      {now?.step === "failed" ? null : <Markdown text={now?.step === "done" ? `${clot} is set up.` : text} />}
      <BuildProgress name={clot} build={now} moving={false} clones failedHeading={`${clot} couldn't be set up.`} retrying={retrying} onRetry={() => void retry()} />
    </>
  );
}
