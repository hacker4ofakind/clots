import type { Child, Element } from "./ast";
import { catalog } from "./catalog/index";

/** The plain text of some children: the text nodes and the inline markup around them, nothing computed. */
export function textOf(children: Child[]): string {
  let out = "";
  for (const c of children) {
    if (c.kind === "Text" || c.kind === "InlineCode") out += c.value;
    else if (c.kind === "Strong" || c.kind === "Emph") out += textOf(c.children);
    else if (c.kind === "Link") out += c.label;
  }
  return out.trim();
}

/** Whether a component is an input: its value is sent when the widget is submitted. */
export const isInput = (el: Element): boolean => catalog[el.name]?.input === true;

/**
 * The name an input is sent under (spec 3.6): its `name=`, else the text of its own children (a Checkbox's
 * label), else the text of the `Label` just before it among its siblings. Undefined when it has none, or when
 * `name` is computed.
 */
export function inputName(el: Element, siblings: Child[], index: number): string | undefined {
  const named = el.attrs.find((a) => a.name === "name");
  if (named?.value.kind === "literal") return String(named.value.raw);
  if (named) return undefined;
  const own = textOf(el.children);
  if (own !== "") return own;
  for (let i = index - 1; i >= 0; i -= 1) {
    const s = siblings[i];
    if (s.kind === "Element" && s.name === "Label") return textOf(s.children) || undefined;
    if (s.kind === "Text" && s.value.trim() === "") continue;
    if (s.kind === "Element" && isInput(s)) return undefined;
    // Anything else between the label and the input still belongs to the same row.
  }
  return undefined;
}
