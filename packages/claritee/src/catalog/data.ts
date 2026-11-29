import type { ComponentSpec } from "./types";

const str = { kind: "value", type: "string" } as const;
const data = { kind: "value", type: "data" } as const;

/** Data, media and what points outside the widget. */
export const dataComponents: Record<string, ComponentSpec> = {
  Chart: {
    scope: "base",
    attrs: { data: { ...data, required: true }, x: { ...str, required: true }, y: { ...str, required: true }, title: str },
    variantGroups: [["line", "bar", "area", "pie", "radar"]],
    children: "none",
    doc: "Flags: line (default) bar area pie radar. `data` is a list of objects, `x` the field on the axis (the label of a pie slice), `y` the field or fields joined with `+`.",
    example: 'rows = [{ month: "Jan", sales: 4 }, { month: "Feb", sales: 7 }];\nChart bar data=[rows] x=month y=sales',
  },
  Table: {
    scope: "base",
    attrs: { data: { ...data, required: true }, columns: { kind: "value", type: "any" } },
    variantGroups: [],
    children: "none",
    doc: "Sortable and filterable. `data` is a list of objects; `columns` names the fields to show, joined with `+` (all, when left out), and is also the heading text: write it as it should read (`columns=Name+Price`); a field is found whatever its case.",
    example: 'rows = [{ name: "Pi", price: 80 }, { name: "NUC", price: 220 }];\nTable data=[rows] columns=Name+Price',
  },
  Image: {
    scope: "base",
    attrs: { src: { ...str, required: true } },
    variantGroups: [],
    children: "text",
    optionalChildren: true,
    doc: "A picture from an https address, or `src=~/a.png` (PNG, JPEG, WebP, GIF, 10 MB) in a reply; assets/ in a Clapboard. Child text is the alt.",
    example: "Image src=https://example.com/a.png w=64 { A photo of the office }",
  },
  File: {
    scope: "base",
    attrs: { path: { ...str, required: true } },
    variantGroups: [],
    children: "text",
    optionalChildren: true,
    doc: "A file from your container for the user to download (~/… or absolute, at most 100 MB). The child text replaces the name. Files next to each other share one card.",
    example: "File path=~/exports/issues.csv",
  },
  ClapboardLink: {
    scope: "base",
    attrs: { to: { ...str, required: true }, clot: str },
    variantGroups: [],
    children: "none",
    doc: "A card that opens one of your Clapboards; it shows the Clapboard's title.",
    example: "ClapboardLink to=issue-tracker",
  },
};
