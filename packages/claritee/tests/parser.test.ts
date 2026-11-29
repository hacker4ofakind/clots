import { describe, expect, it } from "vitest";
import { parse } from "../src/index.js";
import { dump } from "./dump.js";

const tree = (source: string) => dump(parse(source).ast);
const errors = (source: string) => parse(source).errors;

describe("the spec's examples", () => {
  it("parses the counter example to the expected tree", () => {
    const { ast, errors: errs } = parse(`counter = reactful(2);
Card px=8 fg=muted-foreground {
    H1 { Example Widget }
    Desc { Click the button. Current count: [counter] }
    Button click=counter++ { Click me }
}`);
    expect(errs).toEqual([]);
    expect(dump(ast)).toBe(
      [
        "counter = reactful(2)",
        'Card px=<8> fg=<muted-foreground> { H1 { "Example Widget" } Desc { "Click the button. Current count: " [counter] } Button click=!{(counter++) (result)} { "Click me" } }',
      ].join("\n"),
    );
  });

  it("parses tasks, loops, ternaries and && returning markup", () => {
    const { ast, errors: errs } = parse(`tasks = [{ name: "Xero", done: false }];
Card {
  [for t, i in tasks { Item { [t.name] } }]
  [tasks.length > 3 && Desc { Showing the first three. }]
  [done ? Badge { Done } : Badge { Waiting }]
}`);
    expect(errs).toEqual([]);
    expect(dump(ast)).toBe(
      [
        'tasks = [{name: "Xero", done: false}]',
        'Card { for t, i in tasks { Item { [t.name] } } [((tasks.length > 3) && Desc { "Showing the first three." })] " " [(done ? Badge { "Done" } : Badge { "Waiting" })] }',
      ].join("\n"),
    );
  });
});

describe("text versus markup", () => {
  it("reads a catalog name in a sentence as text", () => {
    expect(tree("Desc { Card payments failed. }")).toBe('Desc { "Card payments failed." }');
  });

  it("nests a component that has attributes and braces", () => {
    expect(tree("Desc { Card flat { Text { hi } } }")).toBe('Desc { Card flat { Text { "hi" } } }');
  });

  it("starts a component directly before a brace, and in the middle of a sentence", () => {
    expect(tree("Text { Press Kbd { Ctrl } to continue. }")).toBe('Text { "Press " Kbd { "Ctrl" } " to continue." }');
  });

  it("takes a component with no children by its attributes alone, at the end of the line", () => {
    expect(tree("Card {\n  Progress value=40\n  Text { Done }\n}")).toBe('Card { Progress value=40 Text { "Done" } }');
  });

  it("takes a component with no children by known attributes before the closing brace", () => {
    expect(tree("Card { Progress value=40 }")).toBe("Card { Progress value=40 }");
  });

  it("keeps the word as text when what follows is not attributes", () => {
    expect(tree("Text { The Progress tab shows it }")).toBe('Text { "The Progress tab shows it" }');
  });

  it("collapses whitespace like HTML and turns newlines in text into spaces", () => {
    expect(tree("Text {\n   one\n   two   three\n}")).toBe('Text { "one two three" }');
  });

  it("uses a comp before its definition", () => {
    expect(tree("Row name=Xero\ncomp Row(name, minutes?) { Text { [name] } }")).toBe('Row name="Xero"\ncomp Row(name, minutes?) { Text { [name] } }');
  });
});

describe("links, expressions, icons, escapes", () => {
  it("reads [label](url) as a link and [a + b] as an expression", () => {
    expect(tree("Text { [label](https://x.y) and [a + b] }")).toBe('Text { link(label -> https://x.y) " and " [(a + b)] }');
  });

  it("keeps an address as text and reads @name before a space as an icon", () => {
    expect(tree("Text { lukas@tady.ch }")).toBe('Text { "lukas@tady.ch" }');
    expect(tree("Button { @arrow-right Go }")).toBe('Button { @arrow-right " Go" }');
    expect(tree("Button { Go @arrow-right:bold }")).toBe('Button { "Go " @arrow-right:bold }');
  });

  it("keeps @name as text when it is no icon", () => {
    expect(tree("Text { thanks @lukas }")).toBe('Text { "thanks @lukas" }');
  });

  it("marks an unknown icon that was clearly meant as one", () => {
    expect(tree("Button { @arrow-rite Go }")).toBe('Button { @arrow-rite? " Go" }');
  });

  it("makes escaped brackets and braces literal characters", () => {
    expect(tree(String.raw`Text { a \[ b \] c \{ d \} e }`)).toBe('Text { "a [ b ] c { d } e" }');
  });

  it("reads inline markdown", () => {
    expect(tree("Text { **bold** and *italic* and `code` }")).toBe('Text { **"bold"** " and " *"italic"* " and " `code` }');
    expect(tree("Text { 5 * 3 = 15 and **unclosed }")).toBe('Text { "5 * 3 = 15 and **unclosed" }');
  });

  it("keeps code as written, with balanced braces and its indentation relative", () => {
    expect(tree("Code lang=ts {\n  const a = { b: 1 };\n  if (a) {\n    go();\n  }\n}")).toBe('Code lang="ts" { "const a = { b: 1 };\\nif (a) {\\n  go();\\n}" }');
  });
});

describe("attributes", () => {
  it("parses value, style, event and dynamic attributes by what the catalog says they are", () => {
    expect(tree("Card px=4 b=2+red-700 bg=primary/10 {}")).toBe("Card px=<4> b=<2+red-700> bg=<primary/10> {}");
    expect(tree("Progress value=[count * 2]")).toBe("Progress value=[(count * 2)]");
    expect(tree('Button click="total += price" { Add }')).toBe('Button click=!{total += price} { "Add" }');
    expect(tree("Button click=save();close() { Go }")).toBe('Button click=!{save(); close() (result)} { "Go" }');
  });

  it("infers types: leading zero, floats and versions stay strings", () => {
    expect(tree("Input value=42 placeholder=0123 name=4.5")).toBe('Input value=42 placeholder="0123" name=4.5');
    expect(tree("Input value=1.2.3 name=2m")).toBe('Input value="1.2.3" name="2m"');
    expect(tree("Input value=true placeholder=null")).toBe("Input value=true placeholder=null");
  });

  it("keeps quoted values as strings", () => {
    expect(tree('Input placeholder="42" name="a b"')).toBe('Input placeholder="42" name="a b"');
  });

  it("reads flags", () => {
    expect(tree("Card flat { Text { x } }")).toBe('Card flat { Text { "x" } }');
  });
});

describe("script", () => {
  it("reads functions with the last expression as the result, and components", () => {
    expect(tree("fn total(a, b) { a + b }\nfn zero { 0 }")).toBe("fn total(a, b) { (a + b) (result) }\nfn zero() { 0 (result) }");
    expect(tree("comp Location(name, minutes?) { Card { Text { [name] } } }")).toBe('comp Location(name, minutes?) { Card { Text { [name] } } }');
  });

  it("reads operators, compound assignment, update and arrow functions", () => {
    expect(tree("x += 2 * 3;\ny--;\nz = a ? b : c ?? d;")).toBe("x += (2 * 3)\n(y--)\nz = (a ? b : (c ?? d))");
    expect(tree("n = items.filter(i => i.done).map((a, b) => a);")).toBe("n = items.filter(((i) => i.done)).map(((a, b) => a))");
  });

  it("reads const and a for statement, and skips comments", () => {
    expect(tree("// the total\nconst max = 10;\nfor t in xs { sum += t }")).toBe("const max = 10\nfor t in xs { sum += t }");
  });

  it("refuses return, let and if with a message that says what to write", () => {
    expect(errors("fn f { return 1 }")[0]).toMatchObject({ severity: "error", rule: "no-return", line: 1 });
    expect(errors("let x = 1;")[0].rule).toBe("no-let");
    expect(errors("if (a) { b }")[0].rule).toBe("no-statement");
  });

  it("asks for a semicolon after a statement", () => {
    expect(errors("a = 1\nb = 2;")[0]).toMatchObject({ rule: "missing-semicolon", line: 2 });
  });
});

describe("errors", () => {
  it("reports an unclosed { once, at the line it opened", () => {
    const errs = errors("Card {\n  Text { hi }\n  Text { there\n");
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({ rule: "unclosed-brace", line: 3 });
  });

  it("reports one mistake once and parses on", () => {
    const { ast, errors: errs } = parse("a = ;\nb = 2;\nText { fine }");
    expect(errs).toHaveLength(1);
    expect(errs[0].line).toBe(1);
    expect(dump(ast)).toBe('b = 2\nText { "fine" }');
  });

  it("recovers from a broken expression inside markup", () => {
    const { ast, errors: errs } = parse("Text { before [a +] after }");
    expect(errs).toHaveLength(1);
    expect(dump(ast)).toBe('Text { "before after" }');
  });

  it("refuses an unescaped brace in text and a stray closing brace", () => {
    expect(errors("Text { a { b }")[0].rule).toBe("unescaped-brace");
    expect(errors("Text { a } }")[0]).toMatchObject({ rule: "syntax", line: 1 });
  });

  it("reports what is not an attribute", () => {
    expect(errors("Card px=4 :x { hi }")[0].rule).toBe("bad-attribute");
  });

  it("refuses a top-level component that needs braces", () => {
    expect(errors("Card px=4")[0].rule).toBe("missing-braces");
  });

  it("stops at an absurd depth instead of overflowing the stack", () => {
    const deep = `${"Card { ".repeat(200)}${"}".repeat(200)}`;
    expect(errors(deep).some((e) => e.rule === "too-deep")).toBe(true);
    const parens = `x = ${"(".repeat(500)}1${")".repeat(500)};`;
    expect(errors(parens).some((e) => e.rule === "too-deep")).toBe(true);
  });

  it("gives positions as line and column", () => {
    const { ast } = parse("Card {\n  Text { x }\n}");
    const card = ast.body[0] as any;
    expect(card.pos).toEqual({ line: 1, column: 1 });
    expect(card.children[0].pos).toEqual({ line: 2, column: 3 });
  });

  it("reports an error inside an event handler at its place in the file", () => {
    const errs = errors("Card {\n  Button click=return(1) { Go }\n}");
    expect(errs[0]).toMatchObject({ line: 2 });
  });
});
