import type { ComponentSpec } from "./types";

/** Headings, text and small display components. */
export const textComponents: Record<string, ComponentSpec> = {
  H1: { scope: "base", attrs: {}, variantGroups: [], children: "text", doc: "Main heading. Never skip a level.", example: "H1 { Q3 plan }" },
  H2: { scope: "base", attrs: {}, variantGroups: [], children: "text", doc: "Section heading.", example: "H2 { Costs }" },
  H3: { scope: "base", attrs: {}, variantGroups: [], children: "text", doc: "Subsection heading.", example: "H3 { Hosting }" },
  Desc: { scope: "base", attrs: {}, variantGroups: [], children: "text", doc: "Muted text, only where the meaning is not obvious.", example: "Desc { Updated 5 minutes ago }" },
  Text: { scope: "base", attrs: {}, variantGroups: [], children: "text", doc: "A paragraph.", example: "Text { Both options work. The cheaper one is louder. }" },
  Kbd: { scope: "base", attrs: {}, variantGroups: [], children: "text", doc: "A keyboard key.", example: "Text { Press Kbd { Ctrl } to continue. }" },
  Badge: {
    scope: "base",
    attrs: {},
    variantGroups: [["default", "secondary", "destructive", "outline"]],
    children: "text",
    doc: "A status, and rarely. Flags: default secondary destructive outline.",
    example: "Badge secondary { Draft }",
  },
  Stat: {
    scope: "base",
    attrs: { label: { kind: "value", type: "string" }, delta: { kind: "value", type: "string" } },
    variantGroups: [],
    children: "text",
    doc: "A figure that is the point, with its label (and a change).",
    example: 'Stat label="Open issues" delta=-3 { 12 }',
  },
  Alert: {
    scope: "base",
    attrs: { title: { kind: "value", type: "string" } },
    variantGroups: [["default", "destructive"]],
    children: "any",
    doc: "A real warning only. Flags: default destructive.",
    example: 'Alert destructive title="Payment failed" { Card ending 4242 was declined. }',
  },
  Code: {
    scope: "base",
    attrs: { lang: { kind: "value", type: "string" }, diff: { kind: "flag" } },
    variantGroups: [],
    children: "raw",
    doc: "A code block, never for a draft or email (use `Text`). Kept as written: braces must balance or be backslash-escaped. `diff` shows added and removed lines.",
    example: "Code lang=ts { const total = a + b; }",
  },
  Label: { scope: "base", attrs: {}, variantGroups: [], children: "text", doc: "The name of the input after it. A submit uses it as the input's name.", example: "Label { Budget }" },
};
