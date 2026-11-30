"use client";

import { Suspense, useMemo } from "react";
import { phosphorByName } from "@/components/clots/clot-icon";

/** `arrow-right` as Phosphor names it: `ArrowRight`. */
export const pascalOf = (kebab: string): string =>
  kebab
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");

const WEIGHTS = ["thin", "light", "regular", "bold", "fill", "duotone"] as const;
type Weight = (typeof WEIGHTS)[number];

/** An icon written as `@name` or `@name:bold`, loaded on its own the first time it is drawn, never the whole library. */
export function ClIcon({ name, weight }: { name: string; weight?: string }) {
  const Named = useMemo(() => phosphorByName(pascalOf(name)), [name]);
  const w: Weight = (WEIGHTS as readonly string[]).includes(weight ?? "") ? (weight as Weight) : "regular";
  if (!Named) return null;
  return (
    <Suspense fallback={<span className="inline-block size-4 align-text-bottom" aria-hidden />}>
      {/* eslint-disable-next-line react-hooks/static-components -- the component comes from phosphorByName's module-level cache, one per name, so it is the same on every render */}
      <Named size={16} weight={w} className="inline-block shrink-0 align-text-bottom" aria-hidden />
    </Suspense>
  );
}
