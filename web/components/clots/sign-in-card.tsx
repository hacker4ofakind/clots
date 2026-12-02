"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { claudeLoginStatusSchema, type ClaudeLoginAttempt, type ClaudeLoginStatus } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiParsed } from "@/lib/api-client";

const POLL_MS = 1500;
const REQUEST_ERROR = "Couldn't reach Clots. Check your connection.";

const isActive = (a: ClaudeLoginAttempt | null | undefined): boolean => a?.state === "starting" || a?.state === "waiting" || a?.state === "checking";
/** The daemon only ever sends these; a URL on any other host is not shown as a link. */
const isClaudeUrl = (url: string): boolean => url.startsWith("https://claude.ai/") || url.startsWith("https://console.anthropic.com/");

interface Props {
  clot: string;
  /** Called once when a sign-in made in this card finishes, with the account's email ("" when it is not known). */
  onSignedIn?: (email: string) => void;
  /** True while an attempt is starting, waiting for its code or checking it: closing a dialog around the card then asks first. */
  onBusyChange?: (busy: boolean) => void;
}

/**
 * Signs one Clot in to Claude: open claude.ai, sign in, paste the code it shows. The daemon runs the CLI's login in the Clot's container;
 * the card polls its attempt while one is under way. It is an app card, not Claritee, because it carries a code. The code is never kept:
 * the field is cleared as soon as Finish is pressed. There is no form here, so Enter in the field calls Finish itself, and nothing in the
 * card can submit a form it sits inside (Settings, General).
 */
export function SignInCard({ clot, onSignedIn, onBusyChange }: Props) {
  const [status, setStatus] = useState<ClaudeLoginStatus>();
  const [failed, setFailed] = useState(false);
  const [code, setCode] = useState("");
  /** What the card is waiting for the daemon to answer after a press of its own, shown until the answer is in. */
  const [pending, setPending] = useState<"starting" | "checking">();
  const seq = useRef(0);
  const applied = useRef(0);
  /** Attempts started over, whose late answers are ignored. */
  const retired = useRef(new Set<string>());
  /** Attempts this card has seen under way. */
  const seen = useRef(new Set<string>());
  const reported = useRef<string | undefined>(undefined);
  const fieldId = useId();
  const path = `/claude-login/${encodeURIComponent(clot)}`;

  const call = useCallback(
    async (suffix: string, body?: unknown): Promise<boolean> => {
      const n = ++seq.current;
      try {
        const next = await apiParsed(claudeLoginStatusSchema, `${path}${suffix}`, body === undefined ? {} : { method: "POST", body });
        // An answer that arrives after a newer one, or about an attempt that was started over, is out of date.
        if (n < applied.current || (next.attempt && retired.current.has(next.attempt.id))) return true;
        applied.current = n;
        if (isActive(next.attempt)) seen.current.add(next.attempt!.id);
        // A finished attempt this card never saw running is an old one (the daemon keeps it readable): it is not shown.
        setStatus({ account: next.account, attempt: next.attempt && (isActive(next.attempt) || seen.current.has(next.attempt.id)) ? next.attempt : null });
        setFailed(false);
        return true;
      } catch {
        setFailed(true);
        return false;
      }
    },
    [path],
  );
  const poll = useCallback(() => call(""), [call]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a fetch on mount: the state is set after the await, not in the effect's own run
    void poll();
  }, [poll]);

  const attempt = status?.attempt ?? null;
  const active = isActive(attempt);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void poll(), POLL_MS);
    const back = () => document.visibilityState === "visible" && void poll();
    document.addEventListener("visibilitychange", back);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", back);
    };
  }, [active, poll]);

  const busy = active || pending !== undefined;
  useEffect(() => onBusyChange?.(busy), [busy, onBusyChange]);

  const shown = attempt;
  const doneId = shown?.state === "done" ? shown.id : undefined;
  const doneEmail = shown?.state === "done" ? (shown.email ?? (status?.account.state === "signed-in" ? status.account.email : "")) : "";
  useEffect(() => {
    if (doneId === undefined || reported.current === doneId) return;
    reported.current = doneId;
    onSignedIn?.(doneEmail);
  }, [doneId, doneEmail, onSignedIn]);

  const start = async () => {
    setPending("starting");
    await call("", {});
    setPending(undefined);
  };
  const finish = async () => {
    if (shown?.state !== "waiting" || code.trim() === "") return;
    const attemptId = shown.id;
    const value = code;
    setCode("");
    setPending("checking");
    await call("/code", { attemptId, code: value });
    setPending(undefined);
  };
  const startOver = async () => {
    if (shown && isActive(shown)) {
      retired.current.add(shown.id);
      setPending("starting");
      setCode("");
      const after = await apiParsed(claudeLoginStatusSchema, `${path}/cancel`, { method: "POST", body: { attemptId: shown.id } }).catch(() => undefined);
      // Not confirmed gone: the request failed, or the daemon kept an attempt whose login is being moved into place. Keep following it.
      if (after === undefined || after.attempt?.id === shown.id) {
        retired.current.delete(shown.id);
        await poll();
      } else await call("", {});
      setPending(undefined);
    } else await start();
  };

  const account = status?.account;
  const accountLine = account?.state === "signed-in" ? (account.email === "" ? "Signed in" : `Signed in as ${account.email}`) : account?.state === "expired" ? "Sign-in expired" : undefined;
  const waiting = shown?.state === "waiting" || shown?.state === "checking";
  const stateLine = pending === "starting" || shown?.state === "starting" ? "Starting sign-in…" : pending === "checking" || shown?.state === "checking" ? "Checking the code…" : shown?.state === "failed" ? shown.error : "";

  return (
    <div className="flex flex-col gap-3" data-sign-in={clot}>
      {accountLine ? (
        <p data-account className="text-label font-normal text-muted-foreground">
          {accountLine}
        </p>
      ) : null}
      <p aria-live="polite" role="status" data-state-line className={stateLine === "" ? "sr-only" : shown?.state === "failed" ? "text-label font-normal text-primary-ink" : "text-label font-normal text-muted-foreground"}>
        {stateLine}
      </p>
      {failed ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-label font-normal text-primary-ink">
            {REQUEST_ERROR}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={() => void poll()}>
            Try again
          </Button>
        </div>
      ) : null}
      {pending === undefined && !waiting && shown?.state !== "starting" ? (
        <Button type="button" className="w-fit" onClick={() => void start()}>
          Sign in with Claude
        </Button>
      ) : null}
      {pending !== "starting" && waiting ? (
        <div className="flex flex-col gap-3">
          {attemptUrl(status?.attempt) ? (
            <Button asChild variant="outline" size="sm" className="w-fit">
              <a href={attemptUrl(status?.attempt)} target="_blank" rel="noopener noreferrer">
                Open Claude <ArrowSquareOutIcon />
              </a>
            </Button>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <label htmlFor={fieldId} className="text-label text-foreground-soft">
              Paste the code
            </label>
            <div className="flex items-center gap-2">
              <Input
                id={fieldId}
                value={code}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                disabled={shown?.state === "checking" || pending === "checking"}
                onChange={(e) => setCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  void finish();
                }}
                className="font-mono text-code md:text-code"
              />
              <Button type="button" disabled={code.trim() === "" || shown?.state === "checking" || pending === "checking"} onClick={() => void finish()}>
                Finish
              </Button>
            </div>
          </div>
          <Button type="button" variant="ghost" size="sm" className="w-fit" onClick={() => void startOver()}>
            Start over
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** The sign-in URL of a waiting attempt, when it is one the page may link to. A checking attempt no longer shows it. */
function attemptUrl(attempt: ClaudeLoginAttempt | null | undefined): string | undefined {
  return attempt?.state === "waiting" && isClaudeUrl(attempt.url) ? attempt.url : undefined;
}
