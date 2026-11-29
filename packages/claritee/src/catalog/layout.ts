import type { ComponentSpec } from "./types";

const str = { kind: "value", type: "string" } as const;
const num = { kind: "value", type: "number" } as const;
const flag = { kind: "flag" } as const;

/** Containers and structure. */
export const layoutComponents: Record<string, ComponentSpec> = {
  Card: {
    scope: "base",
    attrs: { flat: flag },
    variantGroups: [],
    children: "any",
    doc: "A bordered surface. `flat` removes border, shadow and background: it groups without a card in a card.",
    example: "Card { H2 { Totals } Text { Three open. } }",
  },
  List: { scope: "base", attrs: { ordered: flag }, variantGroups: [], children: "items", doc: "A list of `Item`s; `ordered` numbers them.", example: "List { Item { First } Item { Second } }" },
  Item: {
    scope: "base",
    attrs: { value: { kind: "value", type: "any" }, title: str, size: num, disabled: flag },
    variantGroups: [],
    children: "any",
    parents: ["List", "Select", "Options", "Tabs", "Accordion", "Menu", "Crumb", "Resizable"],
    doc: "A child of List, Select and Options (value), Tabs and Accordion (title), Menu and Crumb, Resizable (size, a percentage).",
    example: "Item title=Details { Text { More here. } }",
  },
  Accordion: { scope: "base", attrs: {}, variantGroups: [], children: "items", doc: "Sections that open one at a time; children are `Item title=… { … }`.", example: "Accordion { Item title=Why { Because. } Item title=When { Soon. } }" },
  Tabs: { scope: "base", attrs: { value: str }, variantGroups: [], children: "items", doc: "Tabs; children are `Item title=… { … }`; `value` is the open tab's title.", example: "Tabs { Item title=One { Text { First. } } Item title=Two { Text { Second. } } }" },
  Progress: { scope: "base", attrs: { value: num }, variantGroups: [], children: "none", doc: "A bar from 0 to 100.", example: "Progress value=40" },
};
