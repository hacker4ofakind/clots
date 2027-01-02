"use client";

import { Suspense, lazy, useMemo, type ComponentType } from "react";
import Image from "next/image";
import type { IconProps } from "@phosphor-icons/react";
import { HouseIcon, SlidersIcon } from "@phosphor-icons/react";
import type { ClotIcon as ClotIconValue } from "@clots/ui-api-schemas";
import { cn } from "@/lib/utils";
import { ClapboardIcon } from "./clapboard-icon";
import { DEFAULT_ICON } from "./new-clot-state";

/** The colours the picker offers, "red" being the brand's Rose. A Clot saved with "green" before keeps it. */
export const ICON_COLORS = ["ink", "red", "orange", "amber", "teal", "blue", "violet", "pink"] as const;
export type IconColor = (typeof ICON_COLORS)[number];

const KNOWN_COLORS: readonly string[] = [...ICON_COLORS, "green"];

/** A saved colour as one the tokens have; anything else is the brand red. */
export const iconColorName = (color: string): string => (KNOWN_COLORS.includes(color) ? color : "red");

const colorVar = (color: string): string => (color === "currentColor" ? "currentColor" : `var(--icon-${iconColorName(color)})`);

/** Phosphor icons loaded by name, one at a time: the library has about 1,500, and the app uses the ones a Clot picks. */
const loaded = new Map<string, ComponentType<IconProps>>();
export function phosphorByName(name: string): ComponentType<IconProps> | undefined {
  if (!/^[A-Z][A-Za-z0-9]{0,40}$/.test(name)) return undefined;
  let icon = loaded.get(name);
  if (!icon) {
    icon = lazy(() => import(`@phosphor-icons/react/dist/csr/${name}`).then((m: Record<string, ComponentType<IconProps>>) => ({ default: m[name] ?? SlidersIcon })).catch(() => ({ default: SlidersIcon }))) as unknown as ComponentType<IconProps>;
    loaded.set(name, icon);
  }
  return icon;
}

/** A Phosphor icon by its component name ("GithubLogo"), loaded when first shown; an unknown name draws nothing. "Clapboard" is the design system's own icon, not a Phosphor one. */
export function NamedIcon({ name, size = 16, className }: { name: string; size?: number; className?: string }) {
  const Named = useMemo(() => (name === "Clapboard" ? undefined : phosphorByName(name)), [name]);
  if (name === "Clapboard") return <ClapboardIcon size={size} className={className} />;
  if (!Named) return null;
  return (
    <Suspense fallback={<span style={{ width: size, height: size }} className="inline-block" aria-hidden />}>
      {/* eslint-disable-next-line react-hooks/static-components -- the component comes from phosphorByName's module-level cache, one per name, so it is the same on every render */}
      <Named size={size} className={className} aria-hidden />
    </Suspense>
  );
}

/**
 * A Clot's icon. A Phosphor icon is drawn in its colour, bold when its Clot is the active item; an uploaded image is
 * shown as the daemon gives it for the theme: as it is, or with its colours swapped where it could not be seen.
 */
export function ClotIcon({ icon, noRepo, active = false, size = 24, tile, label }: { icon: ClotIconValue | undefined; noRepo?: boolean; active?: boolean; size?: number; tile?: number; label?: string }) {
  const Named = useMemo(() => (icon && "phosphor" in icon ? phosphorByName(icon.phosphor) : undefined), [icon]);
  if (icon && "upload" in icon) {
    const side = tile ?? size + 8;
    const drawn = (theme: "light" | "dark") => (
      <Image src={`/api/d/clots/icons/${encodeURIComponent(icon.upload)}?theme=${theme}`} alt={label ?? ""} width={side} height={side} unoptimized className={cn("rounded-tile-sm object-contain", theme === "light" ? "dark:hidden" : "hidden dark:block")} style={{ width: side, height: side, maxWidth: "none" }} />
    );
    return (
      <>
        {drawn("light")}
        {drawn("dark")}
      </>
    );
  }
  const weight = active ? "bold" : "regular";
  // No icon at all (or a name that is not an icon): a Clot with no repository gets a house, every other Clot the default, in the default's colour.
  const fallback = noRepo ? <HouseIcon size={size} weight={weight} color="currentColor" aria-hidden /> : <SlidersIcon size={size} weight={weight} color={colorVar(DEFAULT_ICON.color)} aria-hidden />;
  const color = icon && "phosphor" in icon ? colorVar(icon.color) : "currentColor";
  if (Named) {
    return (
      <Suspense fallback={<span style={{ width: size, height: size }} className="inline-block" aria-hidden />}>
        {/* eslint-disable-next-line react-hooks/static-components -- the component comes from phosphorByName's module-level cache, one per name, so it is the same on every render */}
        <Named size={size} weight={weight} color={color} aria-hidden aria-label={label} />
      </Suspense>
    );
  }
  return fallback;
}
