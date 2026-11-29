/**
 * What a component accepts. The linter checks source against it, the renderer maps it to React, and the
 * prompt section and the skill's component list are generated from it, so none of them can drift.
 */
export interface AttrSpec {
  /** `flag`: no value (`flat`). `value`: a value, inferred (`value=40`). `style`: arguments joined with `+` (`b=2+red-700`). `event`: statements. */
  kind: "flag" | "value" | "style" | "event";
  type?: "string" | "number" | "boolean" | "color" | "spacing" | "size" | "border" | "z" | "data" | "any";
  required?: boolean;
  /** For a value that is one of a few words. */
  values?: readonly string[];
}

export interface ComponentSpec {
  scope: "base" | "clapboard";
  attrs: Record<string, AttrSpec>;
  /** Flags of which at most one may be given. */
  variantGroups: string[][];
  /**
   * `any`: text and components. `none`: nothing, so the braces may be left out. `items`: only `Item`s.
   * `text`: text and inline components. `raw`: text kept as written (code).
   */
  children: "any" | "none" | "items" | "text" | "raw";
  /** The children may be left out, braces and all (`File path=~/a.csv`), though there may be some (the label). */
  optionalChildren?: boolean;
  /** Its value is sent when the widget is submitted. */
  input?: boolean;
  /** Where `Item` may sit, for `Item` only. */
  parents?: string[];
  /** One line for the prompt and the skill: what it is for. */
  doc: string;
  /** Source that lints clean, for the prompt and the skill. */
  example: string;
}
