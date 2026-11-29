"use client";

import { useRouter } from "next/navigation";
import { CaretLeftIcon } from "@phosphor-icons/react";
import type { ClapboardState, ClapboardView as ClapboardData } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { labelOfName } from "@/lib/clots";
import { ClapboardView } from "./clapboard-view";

/** A Clapboard filling the page, with a back button: to where the user came from, or to the Clot's chat when nothing came before. */
export function ClapboardPage({ clot, slug, initial, initialState }: { clot: string; slug: string; initial?: ClapboardData; initialState?: ClapboardState }) {
  const router = useRouter();
  const back = () => (window.history.length > 1 ? router.back() : router.push(`/c/${encodeURIComponent(clot)}`));
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 px-2 max-md:h-auto max-md:pt-[max(calc(env(safe-area-inset-top)-6px),42px)] max-md:pb-1.5">
        <Button variant="ghost" size="lg" className="px-2 text-base font-medium" onClick={back}>
          <CaretLeftIcon size={20} aria-hidden /> {labelOfName(clot)}
        </Button>
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6">
        <div className="content-width">
          <ClapboardView clot={clot} slug={slug} initial={initial} initialState={initialState} />
        </div>
      </main>
    </div>
  );
}
