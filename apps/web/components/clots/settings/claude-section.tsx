"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { claudeLoginStatusSchema, type ClaudeAccountState, type ClaudeLoginStatus, type UsageWindowView } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api, apiParsed } from "@/lib/api-client";
import { usageText } from "@/lib/plan-usage";
import { useLoad } from "@/lib/use-load";
import { ConfirmDialog } from "../confirm-dialog";
import { ListCard, ListRow } from "../list-card";
import { LoadFailed } from "../load-failed";
import { SignInCard } from "../sign-in-card";
import { Section } from "./section";
import { PlanRowSkeleton } from "./settings-skeletons";

const stateText = (a: ClaudeAccountState): string => (a.state === "signed-in" ? (a.email === "" ? "Signed in" : `Signed in as ${a.email}`) : a.state === "expired" ? "Sign-in expired" : "Not signed in (Clots use the server's token)");

/**
 * Settings, Models: the Claude section. One row for the one sign-in that every Clot uses, with its state and a button that opens the
 * Sign-in card in a dialog. The button is inside the page's form, so it is `type="button"`.
 * `children` are the plan's models.
 */
export function ClaudeSection({ windows = [], children }: { windows?: UsageWindowView[]; children?: ReactNode }) {
  const { data, status, failure, retrying, retry, reload } = useLoad(() => apiParsed(claudeLoginStatusSchema, "/claude-login"));
  const account = data?.account;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(closeTimer.current), []);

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
        <ListCard>
          <ListRow data-claude-account className="gap-3.5 py-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-ui font-[550]">{stateText(account)}</p>
              <p className="text-label font-normal text-muted-foreground">{["One sign-in for all your Clots", usageText(windows)].filter(Boolean).join(" · ")}</p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
              {account.state === "signed-out" ? "Sign in" : "Sign in again"}
            </Button>
          </ListRow>
        </ListCard>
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
      <ConfirmDialog open={asking} onOpenChange={setAsking} title="Stop signing in?" description="The sign-in is cancelled, and you can start it again." confirmLabel="Stop signing in" cancelLabel="Keep going" onConfirm={() => void stopAndClose()} />
    </Section>
  );
}
