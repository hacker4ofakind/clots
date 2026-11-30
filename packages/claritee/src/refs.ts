import type { Child, Element, Expr, Program, Statement } from "./ast";

/** Calls `fn` for every element of a program, wherever it is (children, loops, components, expressions, handlers). */
export function eachElement(ast: Program, fn: (el: Element) => void): void {
  const expr = (e: Expr): void => {
    switch (e.kind) {
      case "Element":
        element(e);
        break;
      case "Member":
        expr(e.object);
        break;
      case "Index":
        expr(e.object);
        expr(e.index);
        break;
      case "Call":
        expr(e.callee);
        e.args.forEach(expr);
        break;
      case "Unary":
        expr(e.arg);
        break;
      case "Binary":
        expr(e.left);
        expr(e.right);
        break;
      case "Ternary":
        expr(e.test);
        expr(e.then);
        expr(e.otherwise);
        break;
      case "Update":
        expr(e.target);
        break;
      case "Array":
        e.items.forEach(expr);
        break;
      case "Object":
        e.props.forEach((p) => expr(p.value));
        break;
      case "Lambda":
        expr(e.body);
        break;
      default:
        break;
    }
  };
  const stmt = (s: Statement): void => {
    switch (s.kind) {
      case "ConstDecl":
        expr(s.value);
        break;
      case "Assign":
        expr(s.target);
        expr(s.value);
        break;
      case "ExprStmt":
        expr(s.expr);
        break;
      case "FnDecl":
        s.body.forEach(stmt);
        break;
      case "CompDecl":
        s.body.forEach(child);
        break;
      case "ForStmt":
        expr(s.iterable);
        s.body.forEach(stmt);
        break;
    }
  };
  const child = (c: Child): void => {
    if (c.kind === "Element") element(c);
    else if (c.kind === "Interp") expr(c.expr);
    else if (c.kind === "For") {
      expr(c.iterable);
      c.body.forEach(child);
    } else if (c.kind === "Strong" || c.kind === "Emph") c.children.forEach(child);
  };
  const element = (el: Element): void => {
    fn(el);
    for (const a of el.attrs) {
      if (a.value.kind === "dynamic") expr(a.value.expr);
      else if (a.value.kind === "event") a.value.statements.forEach(stmt);
    }
    el.children.forEach(child);
  };
  for (const item of ast.body) {
    if (item.kind === "Element") element(item);
    else stmt(item);
  }
}

/** The paths the `File` components of a program name, written out, in order and without repeats. */
export function filePaths(ast: Program): string[] {
  const out: string[] = [];
  eachElement(ast, (el) => {
    if (el.name !== "File") return;
    const path = el.attrs.find((a) => a.name === "path");
    if (path?.value.kind === "literal" && !out.includes(String(path.value.raw))) out.push(String(path.value.raw));
  });
  return out;
}

/** Whether a `File` names its path in some way other than writing it out (`path=[x]`). */
export function hasComputedFilePath(ast: Program): boolean {
  let computed = false;
  eachElement(ast, (el) => {
    if (el.name === "File" && el.attrs.some((a) => a.name === "path" && a.value.kind !== "literal")) computed = true;
  });
  return computed;
}

/** Whether a written-out value is a path in the Clot's container (`~/…` or absolute). */
export const isContainerPath = (value: string): boolean => /^(~\/|\/)/.test(value);

/** A picture of a Clapboard's `assets/`, which the daemon serves from the container itself: it is never copied. */
export const isClapboardAsset = (value: string): boolean => /^(~\/clapboards\/)?assets\/[A-Za-z0-9._-]+$/.test(value);

/** The container paths the `Image` components of a program name, written out, in order and without repeats (a Clapboard's own pictures excluded). */
export function imagePaths(ast: Program): string[] {
  const out: string[] = [];
  eachElement(ast, (el) => {
    if (el.name !== "Image") return;
    const src = el.attrs.find((a) => a.name === "src");
    if (src?.value.kind === "literal" && isContainerPath(String(src.value.raw)) && !isClapboardAsset(String(src.value.raw)) && !out.includes(String(src.value.raw))) out.push(String(src.value.raw));
  });
  return out;
}

/** Whether an expression writes out a container path somewhere in it (a computed `src` that names a file). */
export function namesContainerPath(e: Expr): boolean {
  switch (e.kind) {
    case "Literal":
      return typeof e.value === "string" && isContainerPath(e.value);
    case "Member":
      return namesContainerPath(e.object);
    case "Index":
      return namesContainerPath(e.object) || namesContainerPath(e.index);
    case "Call":
      return namesContainerPath(e.callee) || e.args.some(namesContainerPath);
    case "Unary":
      return namesContainerPath(e.arg);
    case "Binary":
      return namesContainerPath(e.left) || namesContainerPath(e.right);
    case "Ternary":
      return namesContainerPath(e.then) || namesContainerPath(e.otherwise) || namesContainerPath(e.test);
    case "Array":
      return e.items.some(namesContainerPath);
    default:
      return false;
  }
}

/** The names of the `stored` variables a program declares at its top level. */
export function storedVariables(ast: Program): string[] {
  const out: string[] = [];
  for (const item of ast.body) {
    if (item.kind === "Assign" && item.op === "=" && item.target.kind === "Ident" && item.value.kind === "Call" && item.value.callee.kind === "Ident" && item.value.callee.name === "stored") out.push(item.target.name);
  }
  return out;
}

/** The text of the `Title` of a Clapboard, or undefined when it has none. */
export function titleOf(ast: Program): string | undefined {
  let title: string | undefined;
  eachElement(ast, (el) => {
    if (el.name !== "Title" || title !== undefined) return;
    title = el.children.map((c) => (c.kind === "Text" || c.kind === "InlineCode" ? c.value : "")).join("").trim() || undefined;
  });
  return title;
}
