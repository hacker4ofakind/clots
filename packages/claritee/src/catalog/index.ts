import { clapboardComponents } from "./clapboard";
import { commonAttrs, commonVariantGroups } from "./common";
import { dataComponents } from "./data";
import { inputComponents } from "./inputs";
import { layoutComponents } from "./layout";
import { textComponents } from "./text";
import type { AttrSpec, ComponentSpec } from "./types";

export type { AttrSpec, ComponentSpec } from "./types";
export { commonAttrs, commonVariantGroups, RADIUS_ATTRS } from "./common";

/** Every component by name. */
export const catalog: Record<string, ComponentSpec> = {
  ...layoutComponents,
  ...textComponents,
  ...inputComponents,
  ...dataComponents,
  ...clapboardComponents,
};

/** Components that may be written with attributes alone, braces left out. */
export const NO_CHILDREN: ReadonlySet<string> = new Set(Object.entries(catalog).filter(([, spec]) => spec.children === "none" || spec.optionalChildren).map(([name]) => name));

/** The attribute a component takes by that name: its own first, then the common ones. */
export function attrSpec(component: string, attr: string): AttrSpec | undefined {
  return catalog[component]?.attrs[attr] ?? commonAttrs[attr];
}

/** Flag groups of a component: its own and the common ones. */
export function variantGroupsOf(component: string): string[][] {
  return [...(catalog[component]?.variantGroups ?? []), ...commonVariantGroups];
}
