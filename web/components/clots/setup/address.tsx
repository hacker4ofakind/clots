"use client";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { AddressForm } from "../address-form";
import type { CardProps } from "./frame";
import { useSetupAnswer } from "./use-setup-answer";

/** The setup chat's card for the public address, asked for only when a project Clot needs it and Tailscale gives none. */
export function AddressSetup({ messageId }: CardProps<"address">) {
  const { send, pending, error, unreached } = useSetupAnswer(messageId);
  return (
    <AddressForm
      pending={pending === "check" || pending === "save" ? pending : undefined}
      error={error}
      unreached={unreached}
      onCheck={() => void send({ step: "address", check: true }, "check")}
      onSave={(url, anyway) => void send({ step: "address", url, ...(anyway ? { anyway } : {}) }, "save")}
    >
      <Button type="button" variant="ghost" disabled={pending !== undefined} onClick={() => void send({ step: "address", skip: true }, "skip")}>
        {pending === "skip" ? <Spinner /> : null}
        Skip
      </Button>
    </AddressForm>
  );
}
