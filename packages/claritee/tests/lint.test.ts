import { describe, expect, it } from "vitest";
import { inferLiteral, lint } from "../src/index.js";

const ruleOf = (source: string, scope: "inline" | "clapboard" = "inline") => lint(source, scope).map((d) => `${d.severity}:${d.rule}@${d.line}`);
const has = (source: string, expected: string, scope: "inline" | "clapboard" = "inline") => expect(ruleOf(source, scope)).toContain(expected);
const clean = (source: string, scope: "inline" | "clapboard" = "inline") => expect(lint(source, scope)).toEqual([]);

describe("inference", () => {
  it("keeps a leading zero as a string, reads a float, and leaves a version a string", () => {
    expect(inferLiteral("0123")).toBe("0123");
    expect(inferLiteral("4.5")).toBe(4.5);
    expect(inferLiteral("1.2.3")).toBe("1.2.3");
    expect(inferLiteral("42")).toBe(42);
    expect(inferLiteral("0")).toBe(0);
    expect(inferLiteral("0.5")).toBe(0.5);
    expect(inferLiteral("true")).toBe(true);
    expect(inferLiteral("false")).toBe(false);
    expect(inferLiteral("null")).toBe(null);
    expect(inferLiteral("2m")).toBe("2m");
    expect(inferLiteral("#fff")).toBe("#fff");
  });
});

describe("source that lints clean", () => {
  it("accepts the counter example", () => {
    clean(`counter = reactful(2);
Card px=8 fg=muted-foreground {
    H1 { Example Widget }
    Desc { Click the button. Current count: [counter] }
    Button click=counter++ { Click me }
}`);
  });

  it("accepts a form with a submit", () => {
    clean(`Card {
  H2 { Plan }
  Label { Budget }
  Input type=number name=budget
  Label { Ship by }
  Calendar picker name=deadline
  Button submit { Send }
}`);
  });

  it("accepts a Clapboard with a title", () => {
    clean("Title { Tracker }\nH1 { Open issues }", "clapboard");
  });
});

describe("errors", () => {
  it("unknown component, with the name it looks like", () => {
    const d = lint("Crad px=4 { hi }", "inline");
    expect(d).toContainEqual(expect.objectContaining({ severity: "error", rule: "unknown-component", line: 1, suggestion: "Card" }));
  });

  it("unknown attribute, with a suggestion", () => {
    const d = lint("Card flot { Text { x } }", "inline");
    expect(d).toContainEqual(expect.objectContaining({ severity: "error", rule: "unknown-attribute", line: 1, suggestion: "flat" }));
  });

  it("two flags of one variant group", () => {
    has("Button primary ghost { Go }", "error:variant-conflict@1");
    has("Card row column { Text { x } }", "error:variant-conflict@1");
    clean("Button primary sm { Go }");
  });

  it("a Clapboard-only component in an inline widget points to a Clapboard", () => {
    const d = lint("Drawer right { Text { x } }", "inline");
    expect(d[0]).toMatchObject({ severity: "error", rule: "scope", line: 1 });
    expect(d[0].message).toContain("Clapboard");
  });

  it("a Clapboard without a Title, and with two", () => {
    has("H1 { x }", "error:title-required@1", "clapboard");
    has("Title { a }\nTitle { b }", "error:title-duplicate@2", "clapboard");
  });

  it("Item outside the components that hold it", () => {
    has("Card { Item { x } }", "error:item-parent@1");
    has("Item { x }", "error:item-parent@1");
    clean("List { Item { x } }");
  });

  it("a component that holds Items only", () => {
    has("Select name=a {\n  Text { x }\n}", "error:children-rule@2");
    clean("Select name=a { Item value=1 { One } }");
  });

  it("input name collisions and unnamed inputs in a submit", () => {
    has("Input name=a\nInput name=a\nButton submit { Go }", "error:input-name@2");
    has("Input\nButton submit { Go }", "error:input-name@1");
    clean("Label { Name }\nInput\nButton submit { Go }");
    clean("Input\nText { no submit, no problem }");
  });

  it("unknown icon, with the nearest name", () => {
    const d = lint("Button { @arrow-rite Go }", "inline");
    expect(d).toContainEqual(expect.objectContaining({ severity: "error", rule: "unknown-icon", line: 1, suggestion: "arrow-right" }));
  });

  it("size limits: 64 KB inline, 256 KB for a Clapboard", () => {
    const big = `Text { ${"a ".repeat(40_000)} }`;
    has(big, "error:size-limit@1", "inline");
    expect(ruleOf(big, "clapboard")).not.toContain("error:size-limit@1");
    has(`Title { x }\nText { ${"a ".repeat(140_000)} }`, "error:size-limit@1", "clapboard");
  });

  it("missing required attributes, bad values and bad styles", () => {
    has("Image { alt }", "error:missing-attribute@1");
    has("Slider name=a min=low", "error:bad-value@1");
    has("Input type=colour name=a", "error:bad-value@1");
    has("Card bg=chartreuse { Text { x } }", "error:bad-style@1");
    has("Card px=lots { Text { x } }", "error:bad-style@1");
    has('Card hoverStyle="bg=nonsense" { Text { x } }', "error:bad-style@1");
    has("Card z=100 { Text { x } }", "error:bad-style@1");
    has("Card z=1.5 { Text { x } }", "error:bad-style@1");
    clean("Card z=2 gap=3 { Text { x } }");
    clean("Card z=-10 { Text { x } }");
    has("Image src=http://a.b/c.png { x }", "error:bad-value@1");
    has("File path=out.csv", "error:bad-value@1");
    has("ClapboardLink to=Bad_Name", "error:bad-value@1");
    has("p = reactful(1);\nFile path=[p]", "error:bad-value@2");
  });

  it("takes a container path for an Image in a reply, written out; a Clapboard keeps to its own assets", () => {
    clean("Image src=~/checks/w1/01-home.png { Home page }");
    // Quotes are only a style warning, never an error.
    expect(ruleOf('Image src="~/checks/w1/01-home.png"', "inline")).toEqual(["warning:needless-quotes@1"]);
    clean("Image src=/home/clot/shot.png");
    clean("Image src=~/clapboards/assets/x.png");
    clean("Title { T }\nImage src=~/clapboards/assets/x.png", "clapboard");
    clean("Title { T }\nImage src=assets/x.png", "clapboard");
    has("Title { T }\nImage src=~/checks/w1/01-home.png", "error:bad-value@2", "clapboard");
    has("Image src=checks/w1/01-home.png", "error:bad-value@1");
    // A computed src that names a path is an error: the file is copied when the turn ends, so the path has to be written out.
    has('name = "01-home";\nImage src=["~/checks/w1/" + name + ".png"]', "error:bad-value@2");
    has('Image src=[true ? "~/a.png" : "/b.png"]', "error:bad-value@1");
    clean('u = "https://example.com/a.png";\nImage src=[u]');
  });

  it("warns when the first H1 repeats the Title, which the page header already shows", () => {
    const rules = (source: string) => ruleOf(source, "clapboard").filter((r) => r.includes("title-repeated"));
    expect(rules("Title { Open issues }\nH1 { Open issues }\nText { x }")).toEqual(["warning:title-repeated@2"]);
    expect(rules("Title { Open issues }\nCard { H1 { open  ISSUES } }")).toEqual(["warning:title-repeated@2"]);
    expect(rules("Title { Open issues }\nH1 { Seven issues are open }\nText { x }")).toEqual([]);
    // Only the first H1 counts.
    expect(rules("Title { Open issues }\nH1 { Seven }\nH1 { Open issues }")).toEqual([]);
  });

  it("links to unsafe addresses", () => {
    has("Text { [click](javascript:alert) }", "error:unsafe-link@1");
    clean("Text { [docs](https://example.com) }");
  });

  it("undefined variables, forbidden names and members, unknown methods", () => {
    has("Text { [nope] }", "error:undefined-variable@1");
    has("Text { [window.location] }", "error:forbidden-name@1");
    has("x = 1;\nText { [x.constructor] }", "error:forbidden-member@2");
    has("Text { [items.push(1)] }\nitems = [1];", "error:unknown-method@1");
    has("x = fetch(1);", "error:forbidden-name@1");
  });

  it("reactful and stored only as a top-level declaration", () => {
    has("fn f { reactful(1) }", "error:state-placement@1");
    clean("n = reactful(1);\nText { [n] }");
    clean("n = stored(1);\nText { [n] }");
  });

  it("toast only in a Clapboard that has a Toast", () => {
    has("Button click=toast(\"hi\") { Go }", "error:toast-scope@1");
    has("Title { t }\nButton click=toast(\"hi\") { Go }", "error:toast-needs-component@2", "clapboard");
    clean("Title { t }\nToast\nButton click=toast(\"hi\") { Go }", "clapboard");
  });

  it("a component used with a missing or unknown argument", () => {
    has("comp Row(name) { Text { [name] } }\nRow nam=x", "error:unknown-attribute@2");
    has("comp Row(name) { Text { [name] } }\nRow", "error:missing-argument@2");
    clean("comp Row(name, n?) { Text { [name] } }\nRow name=x");
  });

  it("carries the parser's errors", () => {
    has("Card {\n  Text { hi }", "error:unclosed-brace@1");
  });
});

describe("warnings", () => {
  it("=true and =false on a flag", () => {
    has("Card flat=true { Text { x } }", "warning:explicit-boolean@1");
    has("Card flat=false { Text { x } }", "warning:explicit-boolean@1");
  });

  it("quotes without a space", () => {
    has('Input name="budget"', "warning:needless-quotes@1");
    clean('Input name="two words"');
    clean('Input name=a placeholder="42"');
  });

  it("x = x + 1 style updates", () => {
    has("n = reactful(0);\nButton click=\"n = n + 1\" { Go }", "warning:verbose-update@2");
    has("n = reactful(0);\nfn bump { n = n + 1; }", "warning:verbose-update@2");
    has("t = reactful(0);\nfn add(p) { t = t + p; }", "warning:verbose-update@2");
  });

  it("() on a function with no arguments", () => {
    has("fn total() { 1 }", "warning:needless-parens@1");
    clean("fn total { 1 }");
  });

  it("any radius attribute", () => {
    has("Card rounded { Text { x } }", "warning:radius-attribute@1");
    has("Card r=4 { Text { x } }", "warning:radius-attribute@1");
  });

  it("a skipped heading level", () => {
    has("H1 { a }\nH3 { b }", "warning:heading-skip@2");
    clean("H1 { a }\nH2 { b }\nH3 { c }\nH2 { d }");
  });

  it("more than two Badges in one block", () => {
    has("Badge { a }\nBadge { b }\nBadge { c }", "warning:badge-overuse@3");
    clean("Badge { a }\nBadge { b }");
  });

  it("an icon-only button without a label", () => {
    has("Button icon { @plus }", "warning:icon-button-label@1");
    clean("Button icon label=Add { @plus }");
  });

  it("warnings never make a block an error", () => {
    expect(lint("Card flat=true { Text { x } }", "inline").every((d) => d.severity === "warning")).toBe(true);
  });

  it("the entries of a menu's Item are Items too, and a stray Item is still refused", () => {
    clean('Title { T }\nToast\nMenu { Item title=File { Item click=toast("x") { Reload } } }', "clapboard");
    has("Title { T }\nCard { Item { a } }", "error:item-parent@2", "clapboard");
  });
});
