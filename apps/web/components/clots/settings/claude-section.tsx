"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { claudeLoginStatusSchema, type ClaudeAccountState, type ClaudeLoginStatus, type UsageWindowView } from "@clots/ui-api-schemas";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api, apiParsed } from "@/lib/api-client";
import { readableError } from "@/lib/readable-error";
import { useLoad } from "@/lib/use-load";
import { ConfirmDialog } from "../confirm-dialog";
import { LoadFailed } from "../load-failed";
import { SignInCard } from "../sign-in-card";
import { PlanRow, signedInAs, usageLine } from "./plan-row";
import { Section } from "./section";
import { PlanRowSkeleton } from "./settings-skeletons";

const TOKEN_LINE = "Your Clots use the server's token";
const stateText = (a: ClaudeAccountState): string => (a.state === "signed-in" ? signedInAs(a.email) : a.state === "expired" ? "Sign-in expired" : "Not signed in");

/**
 * Settings, Models: the Claude section. One row for the one sign-in that every Clot uses, with its state and a button that opens the
 * Sign-in card in a dialog. The button is inside the page's form, so it is `type="button"`.
 * `children` are the plan's models.
 */
export function ClaudeSection({ windows = [], children }: { windows?: UsageWindowView[]; children?: ReactNode }) {
  const { data, setData, status, failure, retrying, retry, reload } = useLoad(() => apiParsed(claudeLoginStatusSchema, "/claude-login"));
  const account = data?.account;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(closeTimer.current), []);

  const signOut = async () => {
    try {
      const next = await apiParsed(claudeLoginStatusSchema, "/claude-login/sign-out", { method: "POST", body: {} });
      setData(next);
      if (next.notice) toast(next.notice, { duration: 15_000 });
    } catch (error) {
      toast(readableError(error, "Couldn't sign out. Try again."));
    }
  };

  const close = () => {
    clearTimeout(closeTimer.current);
    setOpen(false);
    setBusy(false);
    setAsking(false);
    void reload({ loud: true });
  };

  /**
   * Stops what the dialog's card has under way, then closes. The card does not know it is going, so the attempt is looked up here.
   * The dialog closes only once the daemon has answered the stop: one opened again before then would take up the attempt being stopped.
   * One whose login is already being moved into place cannot be stopped: it is followed to its end, and the row then shows the outcome.
   */
  const stopAndClose = async () => {
    try {
      const { attempt } = await api<ClaudeLoginStatus>("/claude-login");
      if (!attempt || attempt.state === "done" || attempt.state === "failed") return close();
      let { attempt: left } = await api<ClaudeLoginStatus>("/claude-login/cancel", { method: "POST", body: { attemptId: attempt.id } });
      close();
      while (left?.id === attempt.id && left.state !== "done" && left.state !== "failed") {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        ({ attempt: left } = await api<ClaudeLoginStatus>("/claude-login"));
      }
      await reload({ loud: true });
    } catch {
      // The attempt ends by itself at its time limit.
      close();
    }
  };

  return (
    <Section title="Claude">
      {status === "loading" ? <PlanRowSkeleton /> : null}
      {status === "failed" ? <LoadFailed message={failure ?? "Couldn't load this page."} retrying={retrying} onRetry={() => void retry()} /> : null}
      {account !== undefined ? (
        <PlanRow data-claude-account title={stateText(account)} line={account.state === "signed-in" ? usageLine(windows) : TOKEN_LINE} signedIn={account.state === "signed-in"} onSignIn={() => setOpen(true)} onSignOut={() => setLeaving(true)} />
      ) : null}
      {children}
      <Dialog open={open} onOpenChange={(next) => !next && (busy ? setAsking(true) : close())}>
        <DialogContent aria-describedby={undefined} className="max-w-md">
          <DialogHeader>
            <DialogTitle>Sign in to Claude</DialogTitle>
          </DialogHeader>
          <SignInCard
            onBusyChange={setBusy}
            onSignedIn={() => {
              void reload({ loud: true });
              clearTimeout(closeTimer.current);
              closeTimer.current = setTimeout(close, 1000);
            }}
          />
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={leaving} onOpenChange={setLeaving} title="Sign out of Claude?" description="Your Clots go on with the server's token, without your claude.ai connectors." confirmLabel="Sign out" onConfirm={() => void signOut()} />
      <ConfirmDialog open={asking} onOpenChange={setAsking} title="Stop signing in?" description="The sign-in is cancelled, and you can start it again." confirmLabel="Stop signing in" cancelLabel="Keep going" onConfirm={() => void stopAndClose()} />
    </Section>
  );
}
