import type { ComponentSpec } from "./types";

const str = { kind: "value", type: "string" } as const;
const num = { kind: "value", type: "number" } as const;
const bool = { kind: "value", type: "boolean" } as const;
const event = { kind: "event" } as const;

/** Components only a Clapboard may use. */
export const clapboardComponents: Record<string, ComponentSpec> = {
  Title: { scope: "clapboard", attrs: {}, variantGroups: [], children: "text", doc: "Sets the Clapboard's title and its link's label. Required, once. It is metadata: the page header shows it and nothing is drawn in the body, so do not repeat it as an `H1`.", example: "Title { Issue tracker }" },
  Menu: { scope: "clapboard", attrs: {}, variantGroups: [], children: "items", doc: "A menu bar at the top left; each `Item title=…` is a menu whose child `Item`s are its entries, each with click.", example: "Menu { Item title=File { Item click=reload() { Reload } } }" },
  Crumb: { scope: "clapboard", attrs: {}, variantGroups: [], children: "items", doc: "A breadcrumb; the last `Item` is the current page. An Item with click is a link.", example: "Crumb { Item click=page=0 { Home } Item { Settings } }" },
  Drawer: {
    scope: "clapboard",
    attrs: { open: bool, title: str, close: event },
    variantGroups: [["left", "right"]],
    children: "any",
    doc: "A panel from the side. Flags: left right (default). `open` is true or a variable; `close` runs when the user closes it.",
    example: "Drawer right open=[menu] close=menu=false title=Menu { Text { Hi. } }",
  },
  Dialog: {
    scope: "clapboard",
    attrs: { open: bool, title: str, close: event },
    variantGroups: [],
    children: "any",
    doc: "A dialog. `open` is true or a variable; `close` runs when the user closes it.",
    example: "Dialog open=[sure] close=sure=false title=Delete? { Button destructive click=sure=false { Delete } }",
  },
  Toast: { scope: "clapboard", attrs: {}, variantGroups: [["top", "bottom"]], children: "none", doc: 'Where toasts appear (flags top, bottom). Needed once to use `toast("Saved")` in a handler.', example: "Toast bottom" },
  Tooltip: { scope: "clapboard", attrs: { tip: { ...str, required: true } }, variantGroups: [], children: "any", doc: "Wraps one thing with a hint on hover. Desktop only: never the only place information lives.", example: 'Tooltip tip="Copy link" { Button ghost icon { @copy } }' },
  Paginate: { scope: "clapboard", attrs: { page: num, pages: { ...num, required: true } }, variantGroups: [], children: "none", doc: "Page numbers. Handler change (the new page is `value`).", example: "Paginate page=[page] pages=5 change=page=value" },
  Spinner: { scope: "clapboard", attrs: {}, variantGroups: [["sm", "lg"]], children: "none", doc: "For an action that is running, never for loading data (use a skeleton).", example: "Spinner sm" },
  Resizable: { scope: "clapboard", attrs: { vertical: { kind: "flag" } }, variantGroups: [], children: "items", doc: "Panels with a drag handle; each `Item size=<percent>` is a panel.", example: "Resizable { Item size=30 { Text { Left } } Item size=70 { Text { Right } } }" },
  Empty: { scope: "clapboard", attrs: { title: str }, variantGroups: [], children: "any", doc: "An empty state: what will appear here and how to add the first.", example: 'Empty title="No tasks yet" { Text { Tasks you add show up here. } }' },
};
