"use client";

import { ArrowLeftIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import type { Toolkit } from "@/lib/integrations";
import { AddressNeeded } from "../address-form";
import { ToolLogo } from "../tool-logo";
import { StepFrame } from "./step-frame";

/** A connection refused for want of the server's public address: it is given here, and connecting goes on. */
export function AddressStep({ toolkit, onBack, onFound }: { toolkit: Toolkit; onBack: () => void; onFound: () => void }) {
  return (
    <StepFrame
      title={`Connect ${toolkit.name}`}
      logo={<ToolLogo toolkit={toolkit.slug} name={toolkit.name} logo={toolkit.logo} size="sm" />}
      closable
      footer={
        <Button type="button" variant="outline" onClick={onBack}>
          <ArrowLeftIcon /> Back
        </Button>
      }
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        <AddressNeeded lead="This needs the server's public address first, where other services reach it." onFound={onFound} />
      </div>
    </StepFrame>
  );
}
