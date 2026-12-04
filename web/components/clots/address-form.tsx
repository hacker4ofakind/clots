"use client";

import { useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";

/**
 * Getting the server's public address where Clots could not find it: "Check again" once Funnel is on, or an address typed in. The
 * words saying what it is and how to get one are the caller's. `children` sit in the buttons' row.
 */
export function AddressForm({ pending, onCheck, onSave, children }: { /** Which of the two is on its way. */ pending?: "check" | "save"; onCheck: () => void; onSave: (url: string) => void; children?: ReactNode }) {
  const [value, setValue] = useState("");
  const id = useId();
  const typed = value.trim();
  const busy = pending !== undefined;
  const save = () => typed !== "" && !busy && onSave(typed);
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-label text-foreground-soft">
        Public address
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={id}
          value={value}
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="https://clots.your-tailnet.ts.net"
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            save();
          }}
          className="w-72 min-w-0 flex-1"
        />
        <Button type="button" variant="outline" disabled={busy || typed === ""} onClick={save}>
          {pending === "save" ? <Spinner /> : null}
          Save
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button type="button" disabled={busy} onClick={onCheck}>
          {pending === "check" ? <Spinner /> : null}
          Check again
        </Button>
        {children}
      </div>
    </div>
  );
}
