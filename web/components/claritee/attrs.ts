import type { CSSProperties } from "react";
import { commonAttrs, parseStyleString, parseStyleValue, type ColorValue, type StyleValue } from "@clots/claritee";

/**
 * Claritee's attributes reach the page at runtime, so no Tailwind class can be generated for them. Each one becomes an
 * inline style through the theme's CSS variables (`globals.css` imports Tailwind with `theme(static)`, so every colour and
 * spacing variable exists). A value is parsed against the grammar in `@clots/claritee` first and never put into CSS as written.
 */

/** A spacing step as a length. */
export const spacing = (n: number | "px" | "auto"): string => (n === "px" ? "1px" : n === "auto" ? "auto" : `calc(var(--spacing) * ${n})`);

const mix = (color: string, opacity: number | undefined): string => (opacity === undefined ? color : `color-mix(in oklab, ${color} ${opacity}%, transparent)`);

export function cssColor(c: ColorValue): string {
  switch (c.kind) {
    case "token":
      return mix(`var(--${c.name})`, c.opacity);
    case "tailwind":
      return mix(`var(--color-${c.palette}-${c.shade})`, c.opacity);
    case "keyword":
      return mix(c.name === "white" ? "#fff" : c.name === "black" ? "#000" : c.name === "current" ? "currentColor" : "transparent", c.opacity);
  }
}

function cssSize(v: Extract<StyleValue, { kind: "size" }>["value"], attr: string): string {
  switch (v.type) {
    case "scale":
      return spacing(v.n);
    case "fraction":
      return `${((v.num / v.den) * 100).toFixed(4).replace(/\.?0+$/, "")}%`;
    case "named":
      return v.name === "prose" ? "65ch" : `var(--container-${v.name})`;
    case "keyword":
      switch (v.name) {
        case "full":
          return "100%";
        case "screen":
          return attr === "h" ? "100vh" : "100vw";
        case "min":
          return "min-content";
        case "max":
          return "max-content";
        case "fit":
          return "fit-content";
        case "px":
          return "1px";
        default:
          return "auto";
      }
  }
}

const SIDES: Record<string, string[]> = { "": [""], x: ["Inline"], y: ["Block"], t: ["Top"], r: ["Right"], b: ["Bottom"], l: ["Left"] };

/** The CSS properties of a spacing attribute: padding and margin by side, and the space between children (`gap`, `sx` across, `sy` down). */
function spacingProps(name: string): string[] {
  if (name === "gap") return ["gap"];
  if (name === "sx") return ["columnGap"];
  if (name === "sy") return ["rowGap"];
  const sides = SIDES[name.slice(1)];
  if (!sides || (name[0] !== "p" && name[0] !== "m")) return [];
  const kind = name[0] === "p" ? "padding" : "margin";
  return sides.map((side) => `${kind}${side}`);
}

/** The inline style a style attribute stands for, or nothing when its value is not valid (the linter already said so). */
export function styleOf(name: string, parts: string[]): CSSProperties {
  const spec = commonAttrs[name];
  if (spec?.kind !== "style") return {};
  const parsed = parseStyleValue(spec.type, parts);
  if (!parsed.ok) return {};
  const v = parsed.value;
  const out: Record<string, string | number> = {};
  if (v.kind === "spacing") {
    for (const prop of spacingProps(name)) out[prop] = spacing(v.value);
  } else if (v.kind === "color") {
    out[name === "bg" ? "backgroundColor" : "color"] = cssColor(v.color);
  } else if (v.kind === "size") {
    out[name === "w" ? "width" : name === "h" ? "height" : "maxWidth"] = cssSize(v.value, name);
  } else if (v.kind === "border") {
    const side = SIDES[name.slice(1)]?.[0] ?? "";
    out[`border${side}Style`] = "solid";
    out[`border${side}Width`] = `${v.width ?? 1}px`;
    out[`border${side}Color`] = v.color ? cssColor(v.color) : "var(--border)";
  } else if (v.kind === "z") {
    out.zIndex = v.value;
  }
  return out as CSSProperties;
}

/** The style the flags and plain values of the layout attributes stand for. */
export function layoutStyle(flags: ReadonlySet<string>, values: Record<string, unknown>): CSSProperties {
  const out: Record<string, string | number> = {};
  const gridCols = Number(values["grid-cols"]);
  const gridRows = Number(values["grid-rows"]);
  if (flags.has("row") || flags.has("column")) {
    out.display = "flex";
    out.flexDirection = flags.has("row") ? "row" : "column";
  }
  if (Number.isInteger(gridCols) && gridCols > 0 && gridCols <= 24) {
    out.display = "grid";
    out.gridTemplateColumns = `repeat(${gridCols}, minmax(0, 1fr))`;
  }
  if (Number.isInteger(gridRows) && gridRows > 0 && gridRows <= 24) {
    out.display = "grid";
    out.gridTemplateRows = `repeat(${gridRows}, minmax(0, 1fr))`;
  }
  if (flags.has("wrap")) {
    out.display ??= "flex";
    out.flexWrap = "wrap";
  }
  const justify: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", between: "space-between", around: "space-around", evenly: "space-evenly" };
  for (const [k, css] of Object.entries(justify)) if (flags.has(`justify-${k}`)) out.justifyContent = css;
  const items: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch", baseline: "baseline" };
  for (const [k, css] of Object.entries(items)) if (flags.has(`items-${k}`)) out.alignItems = css;
  if ((out.justifyContent || out.alignItems) && out.display === undefined) out.display = "flex";
  return out as CSSProperties;
}

/** CSS text for a style, with `!important` so it beats the inline style it is the hover or active state of. */
export function styleToCss(style: CSSProperties): string {
  return Object.entries(style)
    .map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:${String(v).replace(/[;{}<>]/g, "")} !important`)
    .join(";");
}

/** The style of a `hoverStyle` or `activeStyle` string: only attributes of the grammar, each checked. */
export function stateStyle(raw: unknown): CSSProperties {
  if (typeof raw !== "string") return {};
  const out: CSSProperties = {};
  for (const entry of parseStyleString(raw).entries) Object.assign(out, styleOf(entry.name, entry.parts));
  return out;
}
