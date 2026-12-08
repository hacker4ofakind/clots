"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { claudeLoginStatusSchema, type ClaudeAccountState, type ClaudeLoginStatus } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { api, apiParsed } from "@/lib/api-client";
import { ConfirmDialog } from "../confirm-dialog";
import { ListCard, ListRow } from "../list-card";
import { SignInCard } from "../sign-in-card";
import { Section } from "./section";

const stateText = (a: ClaudeAccountState): string => (a.state === "signed-in" ? (a.email === "" ? "Signed in" : `Signed in as ${a.email}`) : a.state === "expired" ? "Sign-in expired" : "Not signed in (Clots use the server's token)");

/**
 * Settings, General: the Claude section. One row for the one sign-in that every Clot uses, with its state and a button that opens the
 * Sign-in card in a dialog. The button is inside General's form, so it is `type="button"`.
 */
export function ClaudeSection() {
  const [account, setAccount] = useState<ClaudeAccountState>();
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const load = useCallback(async () => {
    try {
      setAccount((await apiParsed(claudeLoginStatusSchema, "/claude-login")).account);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- a fetch on mount: the state is set after the await, not in the effect's own run
  useEffect(() => void load(), [load]);
  useEffect(() => () => clearTimeout(closeTimer.current), []);

  const close = () => {
    clearTimeout(closeTimer.current);
    setOpen(false);
    setBusy(false);
    setAsking(false);
    void load();
  };

  /**
   * Stops what the dialog's card has under way, then closes. The card does not know it is going, so the attempt is looked up here.
   * One whose login is already being moved into place cannot be stopped: it is followed to its end, and the row then shows the outcome.
   */
  const stopAndClose = async () => {
    close();
    try {
      const { attempt } = await api<ClaudeLoginStatus>("/claude-login");
      if (!attempt || attempt.state === "done" || attempt.state === "failed") return;
      let { attempt: left } = await api<ClaudeLoginStatus>("/claude-login/cancel", { method: "POST", body: { attemptId: attempt.id } });
      while (left?.id === attempt.id && left.state !== "done" && left.state !== "failed") {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        ({ attempt: left } = await api<ClaudeLoginStatus>("/claude-login"));
      }
      await load();
    } catch {
      // The attempt ends by itself at its time limit.
    }
  };

  return (
    <Section title="Claude">
      {failed ? (
        <p role="alert" className="text-body text-primary-ink">
          Couldn&apos;t reach Clots. Check your connection.
        </p>
      ) : null}
      {account === undefined && !failed ? <Skeleton className="h-14 w-full" data-claude-loading aria-busy="true" /> : null}
      {account !== undefined ? (
        <ListCard>
          <ListRow data-claude-account className="gap-3.5 py-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-ui font-[550]">{stateText(account)}</p>
              <p className="text-label font-normal text-muted-foreground">One sign-in for all your Clots</p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
              {account.state === "signed-out" ? "Sign in" : "Sign in again"}
            </Button>
          </ListRow>
        </ListCard>
      ) : null}
      <Dialog open={open} onOpenChange={(next) => !next && (busy ? setAsking(true) : close())}>
        <DialogContent aria-describedby={undefined} className="max-w-md">
          <DialogHeader>
            <DialogTitle>Sign in to Claude</DialogTitle>
          </DialogHeader>
          <SignInCard
            onBusyChange={setBusy}
            onSignedIn={() => {
              void load();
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
