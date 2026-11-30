/**
 * Writes `plugin/skills/clapboards/components.md` from the Claritee catalog, so the skill's component list cannot drift from the
 * checker. Run with `pnpm run gen:components` after changing `packages/claritee/src/catalog/`; `tests/skill.test.ts` fails when the
 * file is stale or an example stops linting clean.
 */
import fs from "node:fs";
import { catalog, commonAttrs, commonVariantGroups } from "../packages/claritee/src/index.js";
import { exampleOf } from "../src/claritee/examples.js";
import { attributesOf } from "../src/claritee/prompt-section.js";

export { exampleOf };

const fence = (source: string): string => `\`\`\`claritee\n${source}\n\`\`\``;

export function componentsMarkdown(): string {
  const out: string[] = [];
  out.push("# Claritee components", "");
  out.push("Generated from the checker's catalog by `pnpm run gen:components`; do not edit by hand. Every example below passes the checker in a Clapboard (a Clapboard also needs one `Title { … }`, which the examples leave out except where they show it).", "");
  out.push("## Attributes every component takes", "");
  const groups = new Map<string, string[]>();
  for (const [name, a] of Object.entries(commonAttrs)) {
    const kind = a.kind === "style" ? `style (${a.type})` : a.kind === "event" ? "event" : a.kind === "flag" ? "flag" : "value";
    groups.set(kind, [...(groups.get(kind) ?? []), name]);
  }
  for (const [kind, names] of groups) out.push(`- ${kind}: ${names.map((n) => `\`${n}\``).join(" ")}`);
  out.push("- `gap` is the space between children, `sx` across and `sy` down; `z=2` sets the stacking order (a whole number from -10 to 50). There is no radius attribute: Card, Table, Accordion, Alert, Image and File take concentric corners, and Button, Input, Select, Checkbox, Switch, Badge and the tab list keep one fixed radius.");
  out.push(`- Flags of which one may be given: ${commonVariantGroups.map((g) => g.map((n) => `\`${n}\``).join(" | ")).join("; ")}`, "");
  out.push("In the lists below, bracketed words are flags of which one may be given, a bare word is a flag, `name=` takes a value and `name=*` is required.", "");
  for (const [heading, scope] of [["Components for widgets and Clapboards", "base"], ["Components for Clapboards only", "clapboard"]] as const) {
    out.push(`## ${heading}`, "");
    for (const [name, spec] of Object.entries(catalog).filter(([, s]) => s.scope === scope)) {
      const attrs = attributesOf(spec);
      out.push(`### \`${name}\``, "", spec.doc, "");
      if (attrs !== "") out.push(`Attributes: ${attrs}`, "");
      out.push(fence(exampleOf(name)), "");
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").slice(-1)[0]!)) {
  fs.mkdirSync("plugin/skills/clapboards", { recursive: true });
  fs.writeFileSync("plugin/skills/clapboards/components.md", componentsMarkdown());
  console.log("wrote plugin/skills/clapboards/components.md");
}
