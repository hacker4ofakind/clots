import type { AttrValue, Child, Expr, Statement } from "../src/index.js";

/** A compact, readable form of a tree, for golden tests. */
export function dump(node: Child | Statement | Expr | { kind: "Program"; body: unknown[] }): string {
  const n = node as any;
  switch (n.kind) {
    case "Program":
      return n.body.map((b: any) => dump(b)).join("\n");
    case "Element": {
      const attrs = n.attrs.map((a: any) => ` ${a.name}${attrValue(a.value)}`).join("");
      const children = n.children.map((c: any) => dump(c)).join(" ");
      return n.braces ? `${n.name}${attrs} { ${children} }`.replace("{  }", "{}") : `${n.name}${attrs}`;
    }
    case "Text":
      return JSON.stringify(n.value);
    case "Strong":
      return `**${n.children.map((c: any) => dump(c)).join(" ")}**`;
    case "Emph":
      return `*${n.children.map((c: any) => dump(c)).join(" ")}*`;
    case "InlineCode":
      return `\`${n.value}\``;
    case "Link":
      return `link(${n.label} -> ${n.href})`;
    case "Icon":
      return `@${n.name}${n.weight ? `:${n.weight}` : ""}${n.unknown ? "?" : ""}`;
    case "Interp":
      return `[${dump(n.expr)}]`;
    case "For":
      return `for ${n.item}${n.index ? `, ${n.index}` : ""} in ${dump(n.iterable)} { ${n.body.map((c: any) => dump(c)).join(" ")} }`;
    case "ConstDecl":
      return `const ${n.name} = ${dump(n.value)}`;
    case "Assign":
      return `${dump(n.target)} ${n.op} ${dump(n.value)}`;
    case "ExprStmt":
      return `${dump(n.expr)}${n.result ? " (result)" : ""}`;
    case "FnDecl":
      return `fn ${n.name}(${n.params.join(", ")}) { ${n.body.map((s: any) => dump(s)).join("; ")} }`;
    case "CompDecl":
      return `comp ${n.name}(${n.params.map((p: any) => p.name + (p.optional ? "?" : "")).join(", ")}) { ${n.body.map((c: any) => dump(c)).join(" ")} }`;
    case "ForStmt":
      return `for ${n.item}${n.index ? `, ${n.index}` : ""} in ${dump(n.iterable)} { ${n.body.map((s: any) => dump(s)).join("; ")} }`;
    case "Literal":
      return typeof n.value === "string" ? JSON.stringify(n.value) : String(n.value);
    case "Ident":
      return n.name;
    case "Member":
      return `${dump(n.object)}.${n.property}`;
    case "Index":
      return `${dump(n.object)}[${dump(n.index)}]`;
    case "Call":
      return `${dump(n.callee)}(${n.args.map((a: any) => dump(a)).join(", ")})`;
    case "Unary":
      return `(${n.op}${dump(n.arg)})`;
    case "Binary":
      return `(${dump(n.left)} ${n.op} ${dump(n.right)})`;
    case "Ternary":
      return `(${dump(n.test)} ? ${dump(n.then)} : ${dump(n.otherwise)})`;
    case "Update":
      return n.prefix ? `(${n.op}${dump(n.target)})` : `(${dump(n.target)}${n.op})`;
    case "Array":
      return `[${n.items.map((i: any) => dump(i)).join(", ")}]`;
    case "Object":
      return `{${n.props.map((p: any) => `${p.key}: ${dump(p.value)}`).join(", ")}}`;
    case "Lambda":
      return `((${n.params.join(", ")}) => ${dump(n.body)})`;
    default:
      return `?${n.kind}`;
  }
}

function attrValue(v: AttrValue): string {
  switch (v.kind) {
    case "flag":
      return "";
    case "literal":
      return `=${v.quoted ? JSON.stringify(v.raw) : JSON.stringify(v.value)}`;
    case "dynamic":
      return `=[${dump(v.expr)}]`;
    case "style":
      return `=<${v.parts.join("+")}>`;
    case "event":
      return `=!{${v.statements.map((s) => dump(s)).join("; ")}}`;
  }
}
