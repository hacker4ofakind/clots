import type { AttrSpec } from "./types";

const flag: AttrSpec = { kind: "flag" };
const style = (type: AttrSpec["type"]): AttrSpec => ({ kind: "style", type });
const event: AttrSpec = { kind: "event" };

const names = (prefix: string, sides: string[]): string[] => sides.map((s) => `${prefix}${s}`);

/** Attributes every component takes: spacing, borders, layout, colours, size, interaction. */
export const commonAttrs: Record<string, AttrSpec> = {
  ...Object.fromEntries(names("p", ["", "x", "y", "t", "r", "b", "l"]).map((n) => [n, style("spacing")])),
  ...Object.fromEntries(names("m", ["", "x", "y", "t", "r", "b", "l"]).map((n) => [n, style("spacing")])),
  ...Object.fromEntries(["b", "bx", "by", "bt", "br", "bb", "bl"].map((n) => [n, style("border")])),
  row: flag,
  column: flag,
  wrap: flag,
  sx: style("spacing"),
  sy: style("spacing"),
  gap: style("spacing"),
  "grid-cols": { kind: "value", type: "number" },
  "grid-rows": { kind: "value", type: "number" },
  ...Object.fromEntries(["start", "center", "end", "between", "around", "evenly"].map((n) => [`justify-${n}`, flag])),
  ...Object.fromEntries(["start", "center", "end", "stretch", "baseline"].map((n) => [`items-${n}`, flag])),
  w: style("size"),
  h: style("size"),
  "max-w": style("size"),
  z: style("z"),
  bg: style("color"),
  fg: style("color"),
  hoverStyle: { kind: "value", type: "string" },
  activeStyle: { kind: "value", type: "string" },
  click: event,
  hover: event,
  change: event,
  submit: event,
  focus: event,
  blur: event,
};

/** Flags of the common attributes of which at most one may be given. */
export const commonVariantGroups: string[][] = [
  ["row", "column"],
  ["justify-start", "justify-center", "justify-end", "justify-between", "justify-around", "justify-evenly"],
  ["items-start", "items-center", "items-end", "items-stretch", "items-baseline"],
];

/** Attributes that set a corner radius. There are none: radii are automatic, and a Clot that writes one is told. */
export const RADIUS_ATTRS = ["r", "radius", "rounded", "round", "corner", "corners"];
