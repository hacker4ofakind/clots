"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { ArrowSquareOutIcon, CheckIcon, CopyIcon } from "@phosphor-icons/react";
import { chatGptStatusSchema, type ChatGptLoginAttempt, type ChatGptStatus } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { apiParsed } from "@/lib/api-client";
import { usageText } from "@/lib/plan-usage";
import { readableError } from "@/lib/readable-error";
import { ConfirmDialog } from "../confirm-dialog";
import { ListCard, ListRow } from "../list-card";
import { Section } from "./section";

const POLL_MS = 1500;
const PAGE = "https://auth.openai.com/";

function texts(status: ChatGptStatus): { title: string; line: string } {
  const by = status.clot === undefined ? "" : `Used by ${status.clot}`;
  if (status.state === "unused") return { title: "Not in use", line: "To try it with one Clot, name a new Clot as engineTest in clots.config.json and restart Clots." };
  if (status.state === "failed") return { title: "The engine can't start", line: status.reason ?? "The reason is not known. Check the server log." };
  if (status.state === "starting") return { title: "Starting the engine…", line: by };
  return { title: status.state === "signed-in" ? "Signed in" : "Not signed in", line: [by, status.state === "signed-in" ? usageText(status.windows) : ""].filter(Boolean).join(" · ") };
}

/** Settings, Models: the ChatGPT plan, signed in to with a code typed at OpenAI's page. `children` are its models. */
export function ChatGptSection({ status, onStatus, children }: { status: ChatGptStatus; onStatus: (next: ChatGptStatus) => void; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const { title, line } = texts(status);
  const signedIn = status.state === "signed-in";

  const signOut = async () => {
    try {
      onStatus(await apiParsed(chatGptStatusSchema, "/chatgpt-login/sign-out", { method: "POST", body: {} }));
    } catch (error) {
      toast(readableError(error, "Couldn't sign out. Try again."));
    }
  };

  return (
    <Section title="ChatGPT">
      <ListCard>
        <ListRow data-chatgpt-account className="gap-3.5 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-ui font-[550]">{title}</p>
            <p className="text-label font-normal text-muted-foreground">{line}</p>
          </div>
          {signedIn ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => setLeaving(true)}>
              Sign out
            </Button>
          ) : null}
          {status.state === "unused" || status.state === "failed" ? null : (
            <Button type="button" variant="outline" size="sm" disabled={status.state === "starting"} onClick={() => setOpen(true)}>
              {signedIn ? "Sign in again" : "Sign in"}
            </Button>
          )}
        </ListRow>
      </ListCard>
      {children}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-describedby={undefined} className="max-w-md">
          <DialogHeader>
            <DialogTitle>Sign in to ChatGPT</DialogTitle>
          </DialogHeader>
          <CodeSignIn onStatus={onStatus} onDone={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={leaving} onOpenChange={setLeaving} title="Sign out of ChatGPT?" description={`${status.clot ?? "Its Clot"} waits until you sign in again.`} confirmLabel="Sign out" onConfirm={() => void signOut()} />
    </Section>
  );
}

/**
 * The dialog's content: get a code, type it at OpenAI's page, done. The daemon holds the attempt, so closing the dialog leaves the code
 * valid, and opening it again shows the same one.
 */
function CodeSignIn({ onStatus, onDone }: { onStatus: (next: ChatGptStatus) => void; onDone: () => void }) {
  const [attempt, setAttempt] = useState<ChatGptLoginAttempt | null>(null);
  const [error, setError] = useState<string>();
  const [starting, setStarting] = useState(false);
  /** The attempts seen under way here: one that ended before is an old one, and not shown. */
  const seen = useRef(new Set<string>());
  const latest = useRef({ onStatus, onDone });
  useEffect(() => {
    latest.current = { onStatus, onDone };
  });

  /** Asks the daemon. An answer that arrives after a newer one is dropped. */
  const asked = useRef(0);
  const applied = useRef(0);
  const ask = useCallback(async (options?: { method: "POST"; body: unknown }) => {
    const call = ++asked.current;
    const status = await apiParsed(chatGptStatusSchema, "/chatgpt-login", options);
    if (call < applied.current) return;
    applied.current = call;
    const next = status.attempt;
    const running = next?.state === "starting" || next?.state === "waiting";
    if (next && running) seen.current.add(next.id);
    setAttempt(next && (running || seen.current.has(next.id)) ? next : null);
    setError(undefined);
    latest.current.onStatus(status);
  }, []);
  const look = useCallback(async () => {
    try {
      await ask();
    } catch (failure) {
      setError(readableError(failure, "Couldn't reach Clots. Check your connection."));
    }
  }, [ask]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a fetch on mount: the state is set after the await, not in the effect's own run
    void look();
  }, [look]);
  const running = attempt?.state === "starting" || attempt?.state === "waiting";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void look(), POLL_MS);
    return () => clearInterval(timer);
  }, [running, look]);
  const done = attempt?.state === "done";
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => latest.current.onDone(), 1000);
    return () => clearTimeout(timer);
  }, [done]);

  const start = async () => {
    setStarting(true);
    try {
      await ask({ method: "POST", body: {} });
    } catch (failure) {
      setError(readableError(failure, "Couldn't start the sign-in. Try again."));
    } finally {
      setStarting(false);
    }
  };

  const waiting = attempt?.state === "waiting" ? attempt : undefined;
  return (
    <div className="flex flex-col gap-4" data-chatgpt-sign-in>
      {waiting ? (
        <ol className="flex list-decimal flex-col gap-4 pl-5 text-body">
          <li>
            Copy this code.
            <Code value={waiting.code} />
          </li>
          <li>
            Enter it on OpenAI&apos;s page.
            {waiting.url.startsWith(PAGE) ? (
              <Button asChild variant="outline" className="mt-2 flex w-fit">
                <a href={waiting.url} target="_blank" rel="noopener noreferrer">
                  Open ChatGPT <ArrowSquareOutIcon />
                </a>
              </Button>
            ) : null}
          </li>
        </ol>
      ) : null}
      <div role="status" className="text-label font-normal text-muted-foreground empty:hidden">
        {starting || attempt?.state === "starting" ? (
          <span className="flex items-center gap-2">
            <Spinner /> Getting a code…
          </span>
        ) : waiting ? (
          <span className="flex items-center gap-2">
            <Spinner /> Waiting for you to enter the code…
          </span>
        ) : done ? (
          <span className="flex items-center gap-2 text-highlight-ink">
            <CheckIcon aria-hidden /> Signed in
          </span>
        ) : attempt?.state === "failed" ? (
          <span className="text-primary-ink">{attempt.error}</span>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-label font-normal text-primary-ink">
          {error}
        </p>
      ) : null}
      {running || done || starting ? null : (
        <Button type="button" className="w-fit" onClick={() => void start()}>
          Get a code
        </Button>
      )}
    </div>
  );
}

function Code({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("Could not copy. Select the code and copy it by hand.");
    }
  };
  return (
    <div className="mt-2 flex items-center gap-2">
      <code className="flex h-9 items-center rounded-control border bg-card px-3 font-mono text-code tracking-wide select-all">{value}</code>
      <Button type="button" variant="outline" size="icon" aria-label={copied ? "Copied" : "Copy the code"} onClick={() => void copy()}>
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </div>
  );
}
