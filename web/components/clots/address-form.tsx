"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ADDRESS_THEN, funnelSteps, type AddressState } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { isUnreached } from "@/lib/address";
import { api } from "@/lib/api-client";
import { readableError } from "@/lib/readable-error";
import { InlineCode } from "./inline-code";

/**
 * Getting the server's public address where Clots could not find it: "Check again" once Funnel is on, or an address typed in. A typed
 * one that did not reach this server (`unreached`) can be saved all the same. The words saying what it is and how to get one are the
 * caller's. `children` sit in the buttons' row.
 */
export function AddressForm({ pending, error, unreached, onCheck, onSave, children }: { /** Which of the two is on its way. */ pending?: "check" | "save"; error?: string; unreached?: boolean; onCheck: () => void; onSave: (url: string, anyway?: boolean) => void; children?: ReactNode }) {
  const [value, setValue] = useState("");
  /** What was last sent to be saved: "Save anyway" is for that, and not for what has been typed since. */
  const [sent, setSent] = useState("");
  const id = useId();
  const typed = value.trim();
  const busy = pending !== undefined;
  const save = (anyway?: boolean) => {
    if (typed === "" || busy) return;
    setSent(typed);
    onSave(typed, anyway);
  };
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
        <Button type="button" variant="outline" disabled={busy || typed === ""} onClick={() => save()}>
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
      {error ? (
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <p role="alert" className="text-label font-normal text-primary-ink">
            {error}
          </p>
          {unreached && typed === sent ? (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => save(true)}>
              Save anyway
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Where something needs the public address and there is none: why, how to get one, and the form. It reads and saves the address
 * itself, and calls `onFound` once there is one, so what was waiting goes on.
 */
export function AddressNeeded({ lead, onFound }: { /** The first sentence: what needs it. */ lead: string; onFound: () => void }) {
  const [state, setState] = useState<AddressState & { pending?: "check" | "save"; error?: string; unreached?: boolean }>({ port: 8787 });
  const live = useRef(true);
  const found = useRef(onFound);
  /** `onFound` was called: two answers can each bring an address, and what waits must start once. */
  const gone = useRef(false);
  useEffect(() => {
    found.current = onFound;
  });

  const ask = useCallback(async (save?: { url: string; anyway?: boolean }) => {
    const next = save === undefined ? await api<AddressState>("/public-address") : await api<AddressState>("/public-address", { method: "POST", body: save });
    if (!live.current) return;
    if (next.url !== undefined && !gone.current) {
      gone.current = true;
      found.current();
    }
    return next;
  }, []);

  // What is missing, for the words; an address set meanwhile goes straight on.
  useEffect(() => {
    live.current = true;
    void ask().then(
      // Only the words' part of it: something the user has sent since keeps its own state.
      (next) => next && next.url === undefined && setState((s) => ({ ...s, problem: next.problem, port: next.port })),
      () => undefined,
    );
    return () => {
      live.current = false;
    };
  }, [ask]);

  const send = async (save?: { url: string; anyway?: boolean }) => {
    setState((s) => ({ ...s, error: undefined, unreached: false, pending: save === undefined ? "check" : "save" }));
    try {
      const next = await ask(save);
      if (next && next.url === undefined) setState({ ...next, error: "Tailscale still gives no address." });
    } catch (e) {
      setState((s) => ({ ...s, pending: undefined, error: readableError(e, "The address could not be saved."), unreached: isUnreached(e) }));
    }
  };

  return (
    <div className="flex flex-col gap-2 py-2" data-public-address>
      <p className="text-body">
        <InlineCode text={`${lead} ${funnelSteps(state.problem, state.port)} ${ADDRESS_THEN}`} />
      </p>
      <AddressForm pending={state.pending} error={state.error} unreached={state.unreached} onCheck={() => void send()} onSave={(url, anyway) => void send({ url, ...(anyway ? { anyway } : {}) })} />
    </div>
  );
}
