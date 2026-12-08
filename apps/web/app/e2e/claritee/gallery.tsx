"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ClariteeWidget } from "@/components/claritee/widget";
import { SAMPLES, SAMPLE_FILES } from "./samples";

function Sample({ id, scope, source, submitted }: { id: string; scope: "inline" | "clapboard"; source: string; submitted?: Record<string, string> }) {
  const [sent, setSent] = useState<string>();
  return (
    <section data-sample={id} className="flex max-w-xl flex-col gap-2">
      <h2 className="text-label text-muted-foreground">{id}</h2>
      <ClariteeWidget
        source={source}
        scope={scope}
        files={SAMPLE_FILES}
        clot="Truecast"
        submitted={submitted}
        onSubmit={(lines) => setSent(lines)}
        onError={(e) => typeof window !== "undefined" && ((window as unknown as { __errors?: string[] }).__errors ??= []).push(e instanceof Error ? e.message : String(e))}
      />
      {sent === undefined ? null : (
        <pre data-testid="sent" className="text-code">
          {sent}
        </pre>
      )}
    </section>
  );
}

function Content() {
  const params = useSearchParams();
  const source = params.get("source");
  const only = params.get("sample");
  if (source !== null) return <Sample id="custom" scope={params.get("scope") === "clapboard" ? "clapboard" : "inline"} source={source} />;
  return (
    <>
      {Object.entries(SAMPLES)
        .filter(([id]) => only === null || id === only)
        .map(([id, s]) => (
          <Sample key={id} id={id} scope={s.scope} source={s.source} />
        ))}
    </>
  );
}

export function Gallery() {
  return (
    <main className="flex min-h-screen flex-col gap-8 bg-background p-4">
      <Suspense>
        <Content />
      </Suspense>
    </main>
  );
}
