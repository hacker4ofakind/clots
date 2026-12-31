import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { UsageWindowView } from "@clots/ui-api-schemas";
import { usageText } from "@/lib/plan-usage";
import { ListCard, ListRow } from "../list-card";

/** Whose sign-in a plan's card names. */
export const signedInAs = (email: string | undefined): string => (email ? `Signed in as ${email}` : "Signed in");
/** The line under it: how much of the plan is used. The plan says so with a turn, so a new sign-in has none yet. */
export const usageLine = (windows: UsageWindowView[]): string => usageText(windows) || "Usage shows after the next turn";

/** A plan's card on the Models page: whose sign-in it is, a line under it, and signing in and out. The same for every plan. */
export function PlanRow({ title, line, signedIn, canSignIn = true, disabled = false, onSignIn, onSignOut, ...props }: { title: string; line: ReactNode; signedIn: boolean; canSignIn?: boolean; disabled?: boolean; onSignIn: () => void; onSignOut: () => void } & Record<`data-${string}`, boolean>) {
  return (
    <ListCard>
      <ListRow {...props} className="gap-3.5 py-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-ui font-[550]">{title}</p>
          <p className="text-label font-normal text-muted-foreground">{line}</p>
        </div>
        {signedIn ? (
          <Button type="button" variant="ghost" size="sm" onClick={onSignOut}>
            Sign out
          </Button>
        ) : null}
        {canSignIn ? (
          <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onSignIn}>
            {signedIn ? "Sign in again" : "Sign in"}
          </Button>
        ) : null}
      </ListRow>
    </ListCard>
  );
}
