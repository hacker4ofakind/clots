"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { claudeLoginListSchema, type ClaudeAccountState, type ClaudeLoginStatus } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { api, apiParsed } from "@/lib/api-client";
import { labelOfName } from "@/lib/clots";
import { ConfirmDialog } from "../confirm-dialog";
import { ListCard, ListRow } from "../list-card";
import { SignInCard } from "../sign-in-card";
import { Section } from "./section";

interface Row {
  name: string;
  account: ClaudeAccountState;
}

const stateText = (a: ClaudeAccountState): string => (a.state === "signed-in" ? (a.email === "" ? "Signed in" : `Signed in as ${a.email}`) : a.state === "expired" ? "Sign-in expired" : "Not signed in (uses the server's token)");

/**
 * Settings, General: the Claude section. One row per Clot (each signs in on its own, since a login's refresh token cannot be shared), with
 * its state and a button that opens that Clot's Sign-in card in a dialog. These buttons are inside General's form, so they are `type="button"`.
 */
export function ClaudeRows() {
  const [rows, setRows] = useState<Row[]>();
  const [failed, setFailed] = useState(false);
  // The Clot the dialog is for. It outlives `open`, so the dialog keeps its name and card while it fades out.
  const [target, setTarget] = useState<string>();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const load = useCallback(async () => {
    try {
      setRows((await apiParsed(claudeLoginListSchema, "/claude-login")).clots);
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
    const clot = target;
    close();
    if (clot === undefined) return;
    const path = `/claude-login/${encodeURIComponent(clot)}`;
    try {
      const { attempt } = await api<ClaudeLoginStatus>(path);
      if (!attempt || attempt.state === "done" || attempt.state === "failed") return;
      let { attempt: left } = await api<ClaudeLoginStatus>(`${path}/cancel`, { method: "POST", body: { attemptId: attempt.id } });
      while (left?.id === attempt.id && left.state !== "done" && left.state !== "failed") {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        ({ attempt: left } = await api<ClaudeLoginStatus>(path));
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
      {rows === undefined && !failed ? (
        <div className="flex flex-col gap-2" aria-busy="true" data-claude-loading>
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : null}
      {rows !== undefined ? (
        <ListCard>
          {rows.map((row) => (
            <ListRow key={row.name} data-claude-row={row.name} className="gap-3.5 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-ui font-[550]">{labelOfName(row.name)}</p>
                <p className="text-label font-normal text-muted-foreground">{stateText(row.account)}</p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setTarget(row.name);
                  setOpen(true);
                }}
              >
                {row.account.state === "signed-out" ? "Sign in" : "Sign in again"}
              </Button>
            </ListRow>
          ))}
        </ListCard>
      ) : null}
      <Dialog open={open} onOpenChange={(next) => !next && (busy ? setAsking(true) : close())}>
        <DialogContent aria-describedby={undefined} className="max-w-md">
          <DialogHeader>
            <DialogTitle>Sign in {target === undefined ? "" : labelOfName(target)} to Claude</DialogTitle>
          </DialogHeader>
          {target === undefined ? null : (
            <SignInCard
              key={target}
              clot={target}
              onBusyChange={setBusy}
              onSignedIn={() => {
                void load();
                clearTimeout(closeTimer.current);
                closeTimer.current = setTimeout(close, 1000);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={asking} onOpenChange={setAsking} title="Stop signing in?" description="The sign-in is cancelled, and you can start it again." confirmLabel="Stop signing in" cancelLabel="Keep going" onConfirm={() => void stopAndClose()} />
    </Section>
  );
}
