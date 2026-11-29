/**
 * The grammar of style attribute values (`b=2+red-700`, `bg=primary/10`, `px=4`). The linter checks values
 * against it and the renderer maps the result to CSS, so a value is never put into a stylesheet as written.
 */

export const THEME_TOKENS = [
  "background", "foreground", "foreground-soft", "card", "card-foreground", "popover", "popover-foreground",
  "primary", "primary-foreground", "primary-soft", "primary-ink", "secondary", "secondary-foreground",
  "muted", "muted-foreground", "muted-strong", "accent", "accent-foreground", "destructive", "border", "input", "ring",
  "highlight", "highlight-foreground", "highlight-soft", "highlight-ink", "brand",
  "chart-1", "chart-2", "chart-3", "chart-4", "chart-5",
] as const;

export const TAILWIND_PALETTES = ["slate", "gray", "zinc", "neutral", "stone", "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal", "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose"] as const;
export const TAILWIND_SHADES = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950] as const;

export type ColorValue =
  | { kind: "token"; name: string; opacity?: number }
  | { kind: "tailwind"; palette: string; shade: number; opacity?: number }
  | { kind: "keyword"; name: "white" | "black" | "transparent" | "current"; opacity?: number };

export type StyleValue =
  | { kind: "spacing"; value: number | "auto" | "px" }
  | { kind: "size"; value: { type: "scale"; n: number } | { type: "fraction"; num: number; den: number } | { type: "keyword"; name: string } | { type: "named"; name: string } }
  | { kind: "color"; color: ColorValue }
  | { kind: "border"; width?: number; color?: ColorValue }
  | { kind: "z"; value: number };

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const TOKEN_SET = new Set<string>(THEME_TOKENS);
const PALETTE_SET = new Set<string>(TAILWIND_PALETTES);
const SHADE_SET = new Set<number>(TAILWIND_SHADES);
const KEYWORD_COLORS = new Set(["white", "black", "transparent", "current"]);
const SIZE_KEYWORDS = new Set(["full", "auto", "screen", "min", "max", "fit", "px"]);
const NAMED_SIZES = new Set(["3xs", "2xs", "xs", "sm", "md", "lg", "xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "prose"]);

/** `primary`, `red-600`, `white`, with an optional `/opacity` of 0 to 100. */
export function parseColor(raw: string): Parsed<ColorValue> {
  let name = raw;
  let opacity: number | undefined;
  const slash = raw.indexOf("/");
  if (slash !== -1) {
    name = raw.slice(0, slash);
    const o = raw.slice(slash + 1);
    if (!/^(0|[1-9][0-9]?|100)$/.test(o)) return { ok: false, error: `opacity must be a whole number from 0 to 100, not "${o}"` };
    opacity = Number(o);
  }
  const withOpacity = <T extends ColorValue>(c: T): Parsed<ColorValue> => ({ ok: true, value: opacity === undefined ? c : { ...c, opacity } });
  if (TOKEN_SET.has(name)) return withOpacity({ kind: "token", name });
  if (KEYWORD_COLORS.has(name)) return withOpacity({ kind: "keyword", name: name as "white" });
  const m = /^([a-z]+)-([0-9]+)$/.exec(name);
  if (m && PALETTE_SET.has(m[1]) && SHADE_SET.has(Number(m[2]) as 50)) return withOpacity({ kind: "tailwind", palette: m[1], shade: Number(m[2]) });
  return { ok: false, error: `"${name}" is not a theme colour or a Tailwind colour` };
}

/** A Tailwind spacing step: a whole or half number up to 96, `px` or `auto`. */
export function parseSpacing(raw: string): Parsed<StyleValue> {
  if (raw === "px" || raw === "auto") return { ok: true, value: { kind: "spacing", value: raw } };
  if (/^(0|[1-9][0-9]?(\.5)?|0\.5)$/.test(raw) && Number(raw) <= 96) return { ok: true, value: { kind: "spacing", value: Number(raw) } };
  return { ok: false, error: `"${raw}" is not a spacing step (a number such as 2, 4 or 8, or px)` };
}

export function parseSize(raw: string): Parsed<StyleValue> {
  if (SIZE_KEYWORDS.has(raw)) return { ok: true, value: { kind: "size", value: { type: "keyword", name: raw } } };
  if (NAMED_SIZES.has(raw)) return { ok: true, value: { kind: "size", value: { type: "named", name: raw } } };
  const frac = /^([1-9][0-9]?)\/([1-9][0-9]?)$/.exec(raw);
  if (frac && Number(frac[1]) < Number(frac[2])) return { ok: true, value: { kind: "size", value: { type: "fraction", num: Number(frac[1]), den: Number(frac[2]) } } };
  const n = /^(0|[1-9][0-9]{0,2}(\.5)?|0\.5)$/.exec(raw);
  if (n && Number(raw) <= 384) return { ok: true, value: { kind: "size", value: { type: "scale", n: Number(raw) } } };
  return { ok: false, error: `"${raw}" is not a size (a number, a fraction such as 1/2, or full, screen, fit, auto)` };
}

/** A border: a width (0, 1, 2, 4 or 8), a colour, or both in either order. */
export function parseBorder(parts: string[]): Parsed<StyleValue> {
  if (parts.length === 0 || parts.length > 2) return { ok: false, error: "a border takes a width, a colour, or both joined with +, such as b=2+red-700" };
  let width: number | undefined;
  let color: ColorValue | undefined;
  for (const part of parts) {
    if (/^(0|1|2|4|8)$/.test(part)) {
      if (width !== undefined) return { ok: false, error: "a border has one width" };
      width = Number(part);
      continue;
    }
    const c = parseColor(part);
    if (!c.ok) return { ok: false, error: `"${part}" is neither a border width (0, 1, 2, 4, 8) nor a colour: ${c.error}` };
    if (color !== undefined) return { ok: false, error: "a border has one colour" };
    color = c.value;
  }
  return { ok: true, value: { kind: "border", ...(width === undefined ? {} : { width }), ...(color === undefined ? {} : { color }) } };
}

/** The stacking order of `z`: a whole number from Z_MIN to Z_MAX. */
export const Z_MIN = -10;
export const Z_MAX = 50;

export function parseZ(raw: string): Parsed<StyleValue> {
  if (/^-?(0|[1-9][0-9]?)$/.test(raw) && Number(raw) >= Z_MIN && Number(raw) <= Z_MAX) return { ok: true, value: { kind: "z", value: Number(raw) } };
  return { ok: false, error: `"${raw}" is not a stacking order (a whole number from ${Z_MIN} to ${Z_MAX}, such as 2)` };
}

/** Parses the value of a style attribute by its type, from the parts joined with `+`. */
export function parseStyleValue(type: string | undefined, parts: string[]): Parsed<StyleValue> {
  if (type === "border") return parseBorder(parts);
  if (parts.length !== 1) return { ok: false, error: `takes one value, not ${parts.length} joined with +` };
  const raw = parts[0];
  if (type === "spacing") return parseSpacing(raw);
  if (type === "size") return parseSize(raw);
  if (type === "z") return parseZ(raw);
  if (type === "color") {
    const c = parseColor(raw);
    return c.ok ? { ok: true, value: { kind: "color", color: c.value } } : c;
  }
  return { ok: false, error: "is not a style attribute" };
}

/** A hover or active style string: `bg=primary/10;fg=foreground`, in the same grammar, nothing else. */
export function parseStyleString(raw: string): { entries: { name: string; parts: string[] }[]; errors: string[] } {
  const entries: { name: string; parts: string[] }[] = [];
  const errors: string[] = [];
  for (const piece of raw.split(";")) {
    const text = piece.trim();
    if (text === "") continue;
    const eq = text.indexOf("=");
    if (eq <= 0) {
      errors.push(`"${text}" is not name=value`);
      continue;
    }
    entries.push({ name: text.slice(0, eq).trim(), parts: text.slice(eq + 1).trim().split("+") });
  }
  return { entries, errors };
}
