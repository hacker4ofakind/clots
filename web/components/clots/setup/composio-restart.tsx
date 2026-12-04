"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { OnboardingStatus } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api-client";
import { InlineCode } from "../inline-code";

const POLL_MS = 2000;
/** This long without an answer, and the daemon is not coming back by itself. */
const UNREACHABLE_MS = 2 * 60_000;

const RESTARTING = "Restarting Clots to add Composio…";
const BY_HAND = "Restart Clots to use Composio: `sudo systemctl restart clots` on a Pi, or stop the daemon and run `pnpm run daemon` again.";
const UNREACHABLE = "Couldn't reach Clots. Check that the daemon is running.";

/**
 * Between saving a Composio key and the daemon that has Composio: what holds the restart, or that it is to be done by hand. The
 * daemon is asked until it says Composio is there; a call that fails is only the daemon being down for the restart.
 */
export function ComposioRestart({ status, onSkip, skipping }: { status: OnboardingStatus; /** `byHand`: no restart is coming by itself. */ onSkip: (byHand: boolean) => void; skipping?: boolean }) {
  const [polled, setPolled] = useState<OnboardingStatus>();
  const [failing, setFailing] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const since = useRef<number>(undefined);

  const poll = useCallback(async () => {
    try {
      setPolled(await api<OnboardingStatus>("/onboarding"));
      since.current = undefined;
      setFailing(false);
      setUnreachable(false);
    } catch {
      since.current ??= Date.now();
      setFailing(true);
      if (Date.now() - since.current >= UNREACHABLE_MS) setUnreachable(true);
    }
  }, []);
  useEffect(() => {
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => clearInterval(timer);
  }, [poll]);

  const latest = polled ?? status;
  const byHand = latest.restart === "gave-up";
  const line = !failing && byHand ? BY_HAND : !failing && latest.restart === "waiting-build" ? `Waiting for ${latest.project ?? "the new Clot"} to finish building first.` : RESTARTING;

  return (
    <div className="flex flex-col items-start gap-3">
      <p role="status" className="flex items-center gap-2 text-body">
        {unreachable ? (
          <span className="text-primary-ink">{UNREACHABLE}</span>
        ) : line === BY_HAND ? (
          <span>
            <InlineCode text={BY_HAND} />
          </span>
        ) : (
          <>
            <Spinner /> {line}
          </>
        )}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {unreachable ? (
          <Button
            type="button"
            onClick={() => {
              since.current = undefined;
              setUnreachable(false);
              void poll();
            }}
          >
            Try again
          </Button>
        ) : null}
        <Button type="button" variant="ghost" disabled={skipping} onClick={() => onSkip(byHand)}>
          {skipping ? <Spinner /> : null}
          Skip
        </Button>
      </div>
    </div>
  );
}
