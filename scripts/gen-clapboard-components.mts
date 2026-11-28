/**
 * Writes `plugin/skills/clapboards/components.md` from the Claritee catalog, so the skill's component list cannot drift from the
 * checker. Run with `npm run gen:components` after changing `packages/claritee/src/catalog/`; `tests/skill.test.ts` fails when the
 * file is stale or an example stops linting clean.
 */
import fs from "node:fs";
import { catalog, commonAttrs, commonVariantGroups } from "../packages/claritee/src/index.js";
import { attributesOf } from "../src/claritee/prompt-section.js";

/** Examples that need something around them to stand alone (a variable they use, the parent they sit in). */
export const EXAMPLES: Record<string, string> = {
  Item: 'Tabs {\n  Item title=Details { Text { More here. } }\n  Item title=History { Text { Earlier changes. } }\n}',
  Button: "count = reactful(0);\nButton secondary sm click=count++ { Add one }\nText { Clicked [count] times. }",
  Menu: 'Toast\nMenu {\n  Item title=File {\n    Item click=toast("Reloaded") { Reload }\n  }\n}',
  Drawer: 'menu = reactful(false);\nButton click=menu=true { Open }\nDrawer right open=[menu] close=menu=false title=Menu { Text { Hi. } }',
  Dialog: 'sure = reactful(false);\nButton destructive click=sure=true { Delete }\nDialog open=[sure] close=sure=false title="Delete this?" { Button destructive click=sure=false { Delete } }',
  Paginate: "page = reactful(1);\nPaginate page=[page] pages=5 change=page=value",
  Crumb: "page = reactful(0);\nCrumb { Item click=page=0 { Home } Item { Settings } }",
  Toast: 'Toast bottom\nButton click=toast("Saved") { Save }',
};

/** The example of a component as it appears in the skill. */
export const exampleOf = (name: string): string => EXAMPLES[name] ?? catalog[name]!.example;

const fence = (source: string): string => `\`\`\`claritee\n${source}\n\`\`\``;

export function componentsMarkdown(): string {
  const out: string[] = [];
  out.push("# Claritee components", "");
  out.push("Generated from the checker's catalog by `npm run gen:components`; do not edit by hand. Every example below passes the checker in a Clapboard (a Clapboard also needs one `Title { … }`, which the examples leave out except where they show it).", "");
  out.push("## Attributes every component takes", "");
  const groups = new Map<string, string[]>();
  for (const [name, a] of Object.entries(commonAttrs)) {
    const kind = a.kind === "style" ? `style (${a.type})` : a.kind === "event" ? "event" : a.kind === "flag" ? "flag" : "value";
    groups.set(kind, [...(groups.get(kind) ?? []), name]);
  }
  for (const [kind, names] of groups) out.push(`- ${kind}: ${names.map((n) => `\`${n}\``).join(" ")}`);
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
