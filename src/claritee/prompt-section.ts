import { catalog, type ComponentSpec } from "@clots/claritee";

/** The design rules every widget and Clapboard follows (spec 8), word for word: the skill repeats them in full. */
export const DESIGN_RULES = [
  "No eyebrows, labels or chips above headings that say nothing.",
  "No unicode symbols as icons (→, ✓); use the icon library.",
  "No unicode dots (·) to separate words.",
  "No arrow, icon or unicode, on every button.",
  "No sparkle icons scattered around.",
  "Never skip a heading level.",
  "Descriptions only where meaning is not obvious.",
  "No top bars on dashboards that do nothing.",
  "No one-sided borders.",
  "At most two things change on hover.",
  "No em dashes in copy.",
  'No "it\'s not (just) X, it\'s Y" or "stop X-ing, start Y-ing".',
  'No "quiet", "real", "actual" or "actually" without a reason.',
  'No closing lines, calls to action or notes made of two or three fragments of two to four words ("Your servers. Your hardware. Our dashboard.", "One gateway. Every model.").',
  'No "Do X once. Then (one) Y does <seemingly impressive action or capability>." ("Install the Hostinger CLI once. Then one command gives your app a link anyone can open.").',
  "No cards in cards: group inside a card with `Card flat`, a heading or spacing, never with another bordered card.",
  "Not everything in its own card. A page made of many cards (a grid of day or item cards, a row of stat cards, a card per section) is the pattern to avoid: put headings, text, `Stat`s, a `Table` or plain rows on the page itself, and keep a `Card` for the one thing that stands apart.",
  "`Badge` only for status, and rarely.",
  "Skeletons for loading data, spinners only for running actions.",
  "If another skill suggests Claude Design or an HTML file, consider a widget or a Clapboard first; it usually does the job. Use Claude Design or an HTML file anyway when you need more control over colors, corner radii or themes, or need something the base components and the Clapboard components cannot make.",
] as const;

/** A component's attributes in a few words: variants in brackets, flags bare, values with `=`, required ones starred. */
export function attributesOf(spec: ComponentSpec): string {
  const parts: string[] = [];
  for (const group of spec.variantGroups) parts.push(`[${group.join("|")}]`);
  for (const [name, a] of Object.entries(spec.attrs)) parts.push(a.kind === "flag" ? name : `${name}=${a.required ? "*" : ""}`);
  return parts.join(" ");
}

const line = (name: string, spec: ComponentSpec): string => {
  const attrs = attributesOf(spec);
  return `- ${name}${attrs === "" ? "" : ` ${attrs}`}: ${spec.doc} e.g. ${spec.example.replace(/\n/g, " ")}`;
};

/** The components of one scope, one line each, from the catalog the checker uses. */
export function componentLines(scope: "base" | "clapboard"): string {
  return Object.entries(catalog)
    .filter(([, spec]) => spec.scope === scope)
    .map(([name, spec]) => line(name, spec))
    .join("\n");
}

/**
 * The Claritee section of a main session's system prompt: the language, the base catalog (built from `catalog`, so this and the
 * checker never drift), the token-saving rules, and when to use a widget or a Clapboard. Workers get none of it.
 */
export function clariteePromptSection(): string {
  return `

Claritee, the language of widgets. In your replies you can draw interface: a fenced block of \`\`\`claritee is shown to the user as real components, after the daemon has checked it (errors send you back to write the block again, twice at most). A widget makes an answer readable at a glance: a comparison, a status, a short form that asks for several things at once, a file to download, an explanation with its parts laid out. Do not avoid widgets: use one in most replies, and always when the answer has structure, that is when it explains something in steps or parts (Tabs, Accordion, a Table, a Stat or two), compares, lists, reports a status, asks several things or hands something over. Plain Markdown is for a one-line answer, ordinary conversation and replies that are mostly prose or code. When you are unsure, write the widget. To show Claritee source as code, use \`\`\`claritee-source. A widget uses the components below only. For anything interactive, too big for a reply, or that the user will open more than once, make a Clapboard: read the \`clapboards\` skill first.

The language:
- A block has script (statements, each ending with \`;\`) and markup (\`Name attrs { children }\`, no \`;\`), in any order. A component with nothing inside needs no braces: \`Progress value=40\`, \`File path=~/out.csv\`.
- Text in children is literal, with inline **bold**, *italic*, \`code\` and [label](https://…). Escape [ ] { } with a backslash. \`@arrow-right\` is an icon (Phosphor names in kebab case; \`@name:bold\`, \`:fill\`). \`[expression]\` shows a value: \`[count]\`, \`[items.length > 3 && Desc { More. }]\`, \`[done ? Badge { Done } : Badge outline { Waiting }]\`. Loops: \`[for t, i in tasks { Item { [t.name] } }]\`.
- Script: \`name = value;\`, \`const name = value;\`. \`count = reactful(0);\` makes a value the widget follows (\`stored(…)\` is the same, and kept in a Clapboard). \`fn total(a, b) { a + b }\`: the last expression, with no \`;\`, is the result; there is no return, let, var or if. \`comp Row(name, minutes?) { Card { … } }\` defines a component. An event is statements in an attribute: \`click=count++\`, \`click="total += price"\`. Operators as in JavaScript, and \`++ -- += -= *= /=\`. Library: Math (abs min max round floor ceil), len(x), now(), date(x), format(date, "D MMM"), and the string and array methods that do not change what they are called on (map filter find some every slice join includes toUpperCase …). There is no window, fetch, eval or timer.
- Values need no type syntax: 42, 4.5, true and null are typed, everything else is text (0123, 1.2.3, #fff). Quotes only around a space: \`placeholder="Your name"\`.
- Every component takes: spacing \`p px py pt pr pb pl\`, \`m mx my mt mr mb ml\` (Tailwind steps: \`px=4\` is 1rem), borders \`b bx by bt br bb bl\` as width+colour (\`b=2+red-700\`), \`row column wrap sx sy gap grid-cols=3 justify-between items-center\`, \`w h max-w\`, \`z=2\` (stacking order, -10 to 50), colours \`bg fg\` (theme tokens such as card, primary, muted-foreground, highlight, which follow light and dark; or Tailwind, \`red-600\`, \`blue-700/60\`), events \`click hover change focus blur\`, \`hoverStyle="bg=primary/10"\`. No class, style or radius: corners are automatic (cards, tables and the like are concentric; buttons and inputs keep one fixed radius).
- A flag is an attribute with no value (\`Card flat\`); variants are flags of which one may be given (\`Button ghost sm\`).
- \`Button submit\` sends every named input (\`name=…\`, else the \`Label\` before it) to you as a message that starts "From the widget:" with one \`label: value\` line each. The widget then shows what was sent and cannot be submitted again.
- Cost: write \`flat\`, not \`flat=true\`; no quotes without a space; \`x++\` and \`x += y\`, not \`x = x + 1\`; \`fn total { … }\`, not \`fn total() { … }\`. The checker warns about each.

Components:
${componentLines("base")}

Files: files for the user live in \`~/exports/\` in the container. You are locked and write none yourself: start a worker (or message the one that made it) to create the file there, or to change it in place (a worker may write anywhere in the container; it needs no branch, commit or pull request for that, so say so in the brief), and it names the path in its report. Then write \`File path=~/exports/<name>\` for the user; it is copied when your turn ends, so a later change does not change an earlier card. After a change, write a new \`File\` with the same path in a later reply: the new card has the new content and the old card keeps the old. Write the \`File\` after the file exists. Never name a path under ~/.claude.

Design: ${DESIGN_RULES.slice(0, 8).join(" ")} Group with \`Card flat\` and keep it short.`;
}
