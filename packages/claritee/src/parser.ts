import { WEIGHTS } from "./ast";
import type { Assign, Attr, AttrValue, Child, CompDecl, Diagnostic, Element, Expr, ForStmt, FnDecl, For, Icon, Pos, Program, Statement } from "./ast";
import { attrSpec, catalog, NO_CHILDREN } from "./catalog/index";
import { ICON_NAMES } from "./icon-names";
import { inferLiteral } from "./infer";
import { isIdentPart, isIdentStart, Scanner } from "./lexer";
import type { Tok } from "./lexer";

/** How deep markup, brackets and calls may nest. */
export const MAX_DEPTH = 64;
/** The most items in an array written out in the source. */
export const MAX_LITERAL_ITEMS = 10_000;

const ICONS = new Set(ICON_NAMES);

class ParseError extends Error {
  constructor(
    message: string,
    readonly offset: number,
    readonly rule = "syntax",
    readonly suggestion?: string,
  ) {
    super(message);
  }
}

/** Stops the whole parse (the source nests too deep to go on). */
class ParseAbort extends Error {}

const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/="]);
const LEVELS: string[][] = [["??"], ["||"], ["&&"], ["==", "!=", "===", "!=="], ["<", ">", "<=", ">="], ["+", "-"], ["*", "/", "%"]];
const isSpace = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\n" || c === "\r";
const isEol = (c: string | undefined): boolean => c === undefined || c === "\n" || c === "\r";

/** The names of the `comp` declarations in a source, found before parsing so a component may be used above its definition. */
function collectComps(src: string): Set<string> {
  const names = new Set<string>();
  for (const m of src.matchAll(/(?:^|[;}\n])[ \t]*comp[ \t]+([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(m[1]);
  return names;
}

/** The distance between two short strings, for suggesting the name that was meant. */
export function distance(a: string, b: string): number {
  // Optimal string alignment: insertions, deletions, substitutions and swapped neighbours each cost one.
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** The candidate closest to `name`, when one is close enough to be what was meant. */
export function closest(name: string, candidates: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const d = distance(name.toLowerCase(), candidate.toLowerCase());
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best !== undefined && bestDistance <= Math.max(1, Math.floor(name.length / 3)) ? best : undefined;
}

interface RawAttr {
  name: string;
  nameStart: number;
  valueKind?: "bracket" | "quoted" | "bare";
  /** The value's first and last character offsets (inside the brackets or quotes). */
  valueStart?: number;
  valueEnd?: number;
  /** The offset after the attribute. */
  end: number;
}

type Context = "children" | "top" | "expr";

class Parser {
  readonly sc: Scanner;
  readonly diags: Diagnostic[];
  private comps: Set<string>;
  private depth = 0;
  private eofReported = false;

  constructor(src: string, o: { diags?: Diagnostic[]; comps?: Set<string>; base?: Pos } = {}) {
    this.sc = new Scanner(src, o.base);
    this.diags = o.diags ?? [];
    this.comps = o.comps ?? collectComps(src);
  }

  private get src(): string {
    return this.sc.src;
  }

  // Diagnostics ---------------------------------------------------------------------------------

  private report(message: string, offset: number, rule = "syntax", suggestion?: string): void {
    const p = this.sc.posOf(offset);
    this.diags.push({ severity: "error", message, line: p.line, column: p.column, rule, ...(suggestion === undefined ? {} : { suggestion }) });
  }

  private fail(message: string, offset: number, rule = "syntax", suggestion?: string): never {
    throw new ParseError(message, offset, rule, suggestion);
  }

  private describe(t: Tok): string {
    return t.type === "eof" ? "the end of the block" : t.type === "str" ? "a string" : `\`${this.src.slice(t.start, t.end)}\``;
  }

  private expect(value: string, why: string): void {
    const t = this.sc.peek();
    if (t.type === "punct" && t.value === value) {
      this.sc.next();
      return;
    }
    this.fail(`Expected \`${value}\` ${why}, found ${this.describe(t)}.`, t.start);
  }

  private enter(offset: number): void {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) {
      this.report(`This nests more than ${MAX_DEPTH} levels deep. Flatten it.`, offset, "too-deep");
      throw new ParseAbort();
    }
  }

  private leave(): void {
    this.depth -= 1;
  }

  // Program and statements ----------------------------------------------------------------------

  parseProgram(): Program {
    const body: Program["body"] = [];
    const top = this.sc.posOf(0);
    for (;;) {
      this.sc.skipTrivia();
      if (this.sc.eof) break;
      const t = this.sc.peek();
      const at = this.sc.pos;
      try {
        if (t.type === "punct" && t.value === ";") {
          this.sc.next();
          continue;
        }
        if (t.type === "punct" && t.value === "}") {
          this.sc.next();
          this.fail("A `}` with no `{` to close.", t.start);
        }
        if (t.type === "ident" && this.isComponent(t.value) && this.startsElement(t)) {
          body.push(this.parseElement("top"));
          continue;
        }
        if (t.type === "ident" && this.startsUnknownElement(t)) {
          body.push(this.parseElement("top"));
          continue;
        }
        const stmt = this.parseStatement();
        body.push(stmt);
        this.endStatement(stmt, false);
      } catch (error) {
        if (!(error instanceof ParseError)) throw error;
        this.report(error.message, error.offset, error.rule, error.suggestion);
        if (this.sc.pos <= at) this.sc.pos = Math.max(at, error.offset);
        this.recover(true);
      }
    }
    return { kind: "Program", pos: top, body };
  }

  /** Statements until the closing `}` (consumed) or, with `braces` false, the end of the source. */
  parseStatements(braces: boolean, open: number): Statement[] {
    const out: Statement[] = [];
    for (;;) {
      this.sc.skipTrivia();
      if (this.sc.eof) {
        if (braces) this.unclosed(open);
        break;
      }
      if (braces && this.sc.isPunct("}")) {
        this.sc.next();
        break;
      }
      const at = this.sc.pos;
      try {
        if (this.sc.eat(";")) continue;
        const stmt = this.parseStatement();
        out.push(stmt);
        this.endStatement(stmt, braces);
      } catch (error) {
        if (!(error instanceof ParseError)) throw error;
        this.report(error.message, error.offset, error.rule, error.suggestion);
        if (this.sc.pos <= at) this.sc.pos = Math.max(at, error.offset);
        this.recover(false);
      }
    }
    return out;
  }

  /** After a statement: `;` ends it. The last statement of a body may omit it, and then its value is the result. */
  private endStatement(stmt: Statement, inBody: boolean): void {
    if (stmt.kind === "FnDecl" || stmt.kind === "CompDecl" || stmt.kind === "ForStmt") {
      this.sc.eat(";");
      return;
    }
    if (this.sc.eat(";")) return;
    const t = this.sc.peek();
    if (inBody && t.type === "punct" && t.value === "}") {
      if (stmt.kind === "ExprStmt") stmt.result = true;
      return;
    }
    if (stmt.kind === "ExprStmt" && !inBody && t.type === "eof" && this.isHandler) {
      stmt.result = true;
      return;
    }
    // A handler is a list of statements, and its last needs no `;`.
    if (!inBody && t.type === "eof" && this.isHandler) return;
    this.fail(`Expected \`;\` after this statement, found ${this.describe(t)}.`, t.start, "missing-semicolon");
  }

  /** Set on the parser of an event handler, where the last statement needs no `;`. */
  isHandler = false;

  /** Skips to after the next `;` (at the same depth) or up to a `}` that closes an outer block, so one mistake reports once. */
  private recover(consumeStrayBrace: boolean): void {
    let depth = 0;
    for (;;) {
      const t = this.sc.peek();
      if (t.type === "eof") return;
      if (t.type === "punct") {
        if (t.value === "(" || t.value === "[" || t.value === "{") depth += 1;
        else if (t.value === ")" || t.value === "]") depth = Math.max(0, depth - 1);
        else if (t.value === "}") {
          if (depth === 0) {
            if (consumeStrayBrace) this.sc.next();
            return;
          }
          depth -= 1;
        } else if (t.value === ";" && depth === 0) {
          this.sc.next();
          return;
        }
      }
      this.sc.next();
    }
  }

  private unclosed(open: number): void {
    if (this.eofReported) return;
    this.eofReported = true;
    this.report("This `{` is never closed. Add a `}`.", open, "unclosed-brace");
  }

  private parseStatement(): Statement {
    const t = this.sc.peek();
    const pos = this.sc.posOf(t.start);
    if (t.type === "ident") {
      if (t.value === "fn") return this.parseFn();
      if (t.value === "comp") return this.parseComp();
      if (t.value === "for") return this.parseScriptFor();
      if (t.value === "return") this.fail("There is no `return`: the last expression of a function, with no `;`, is its result.", t.start, "no-return");
      if (t.value === "let" || t.value === "var") this.fail(`There is no \`${t.value}\`: write \`name = value;\`.`, t.start, "no-let");
      if (t.value === "if" || t.value === "while") this.fail(`There is no \`${t.value}\`: use a ternary (\`a ? b : c\`) or \`a && b\`.`, t.start, "no-statement");
      if (t.value === "const") {
        this.sc.next();
        const name = this.sc.next();
        if (name.type !== "ident") this.fail("Expected a name after `const`.", name.start);
        this.expect("=", "after the name");
        return { kind: "ConstDecl", pos, name: name.value, value: this.parseExpr() };
      }
    }
    const target = this.parseExpr();
    const op = this.sc.peek();
    if (op.type === "punct" && ASSIGN_OPS.has(op.value)) {
      if (target.kind !== "Ident" && target.kind !== "Member" && target.kind !== "Index") this.fail("Only a variable or one of its fields can be assigned to.", op.start);
      this.sc.next();
      const value = this.parseExpr();
      return { kind: "Assign", pos, op: op.value as Assign["op"], target, value };
    }
    return { kind: "ExprStmt", pos, expr: target };
  }

  private parseParams(): string[] {
    const params: string[] = [];
    if (!this.sc.eat("(")) return params;
    while (!this.sc.isPunct(")")) {
      const t = this.sc.next();
      if (t.type !== "ident") this.fail("Expected a parameter name.", t.start);
      params.push(t.value);
      if (!this.sc.eat(",")) break;
    }
    this.expect(")", "after the parameters");
    return params;
  }

  private parseFn(): FnDecl {
    const start = this.sc.next();
    const pos = this.sc.posOf(start.start);
    const name = this.sc.next();
    if (name.type !== "ident") this.fail("Expected a name after `fn`.", name.start);
    const parens = this.sc.isPunct("(");
    const params = this.parseParams();
    this.sc.skipTrivia();
    const open = this.sc.pos;
    this.expect("{", "to open the function body");
    this.enter(open);
    try {
      return { kind: "FnDecl", pos, name: name.value, params, parens, body: this.parseStatements(true, open) };
    } finally {
      this.leave();
    }
  }

  private parseComp(): CompDecl {
    const start = this.sc.next();
    const pos = this.sc.posOf(start.start);
    const name = this.sc.next();
    if (name.type !== "ident") this.fail("Expected a name after `comp`.", name.start);
    const params: CompDecl["params"] = [];
    if (this.sc.eat("(")) {
      while (!this.sc.isPunct(")")) {
        const p = this.sc.next();
        if (p.type !== "ident") this.fail("Expected a parameter name.", p.start);
        const optional = this.sc.eat("?");
        params.push({ name: p.value, optional });
        if (!this.sc.eat(",")) break;
      }
      this.expect(")", "after the parameters");
    }
    this.sc.skipTrivia();
    const open = this.sc.pos;
    this.expect("{", "to open the component's markup");
    this.enter(open);
    try {
      return { kind: "CompDecl", pos, name: name.value, params, body: this.parseChildren(open) ?? [] };
    } finally {
      this.leave();
    }
  }

  private parseForHeader(): { item: string; index?: string; iterable: Expr } {
    this.sc.next(); // for
    const item = this.sc.next();
    if (item.type !== "ident") this.fail("Expected a name after `for`.", item.start);
    let index: string | undefined;
    if (this.sc.eat(",")) {
      const i = this.sc.next();
      if (i.type !== "ident") this.fail("Expected a name for the index.", i.start);
      index = i.value;
    }
    const inTok = this.sc.next();
    if (inTok.type !== "ident" || inTok.value !== "in") this.fail("Expected `in` in the loop: `for item in list { … }`.", inTok.start);
    return { item: item.value, ...(index === undefined ? {} : { index }), iterable: this.parseExpr() };
  }

  private parseScriptFor(): ForStmt {
    const pos = this.sc.posOf(this.sc.peek().start);
    const header = this.parseForHeader();
    this.sc.skipTrivia();
    const open = this.sc.pos;
    this.expect("{", "to open the loop body");
    this.enter(open);
    try {
      return { kind: "ForStmt", pos, ...header, body: this.parseStatements(true, open) };
    } finally {
      this.leave();
    }
  }

  // Expressions ---------------------------------------------------------------------------------

  parseExpr(): Expr {
    this.enter(this.sc.pos);
    try {
      return this.parseTernary();
    } finally {
      this.leave();
    }
  }

  private parseTernary(): Expr {
    const test = this.parseBinary(0);
    if (!this.sc.isPunct("?")) return test;
    const q = this.sc.next();
    const then = this.parseTernary();
    this.expect(":", "in the `? :` expression");
    const otherwise = this.parseTernary();
    return { kind: "Ternary", pos: this.sc.posOf(q.start), test, then, otherwise };
  }

  private parseBinary(level: number): Expr {
    if (level === LEVELS.length) return this.parseUnary();
    let left = this.parseBinary(level + 1);
    for (;;) {
      const t = this.sc.peek();
      if (t.type !== "punct" || !LEVELS[level].includes(t.value)) return left;
      this.sc.next();
      const right = this.parseBinary(level + 1);
      left = { kind: "Binary", pos: this.sc.posOf(t.start), op: t.value, left, right };
    }
  }

  private parseUnary(): Expr {
    const t = this.sc.peek();
    if (t.type === "punct" && (t.value === "!" || t.value === "-" || t.value === "+")) {
      this.sc.next();
      this.enter(t.start);
      try {
        return { kind: "Unary", pos: this.sc.posOf(t.start), op: t.value, arg: this.parseUnary() };
      } finally {
        this.leave();
      }
    }
    if (t.type === "punct" && (t.value === "++" || t.value === "--")) {
      this.sc.next();
      const target = this.parseUnary();
      return { kind: "Update", pos: this.sc.posOf(t.start), op: t.value, prefix: true, target };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let e = this.parsePrimary();
    for (;;) {
      const t = this.sc.peek();
      if (t.type !== "punct") return e;
      const pos = this.sc.posOf(t.start);
      if (t.value === ".") {
        this.sc.next();
        const name = this.sc.next();
        if (name.type !== "ident") this.fail("Expected a field name after `.`.", name.start);
        e = { kind: "Member", pos, object: e, property: name.value };
      } else if (t.value === "[") {
        this.sc.next();
        const index = this.parseExpr();
        this.expect("]", "after the index");
        e = { kind: "Index", pos, object: e, index };
      } else if (t.value === "(") {
        this.sc.next();
        const args: Expr[] = [];
        while (!this.sc.isPunct(")")) {
          args.push(this.parseExpr());
          if (!this.sc.eat(",")) break;
        }
        this.expect(")", "after the arguments");
        e = { kind: "Call", pos, callee: e, args };
      } else if ((t.value === "++" || t.value === "--") && (e.kind === "Ident" || e.kind === "Member" || e.kind === "Index")) {
        this.sc.next();
        e = { kind: "Update", pos, op: t.value, prefix: false, target: e };
      } else {
        return e;
      }
    }
  }

  private parsePrimary(): Expr {
    const t = this.sc.peek();
    const pos = this.sc.posOf(t.start);
    if (t.type === "num") {
      this.sc.next();
      return { kind: "Literal", pos, value: t.value };
    }
    if (t.type === "str") {
      if (t.error) this.fail(`This is invalid: ${t.error}.`, t.start, "string");
      this.sc.next();
      return { kind: "Literal", pos, value: t.value };
    }
    if (t.type === "ident") {
      if (t.value === "true" || t.value === "false" || t.value === "null") {
        this.sc.next();
        return { kind: "Literal", pos, value: t.value === "null" ? null : t.value === "true" };
      }
      if (this.isComponent(t.value) && this.startsElement(t, "expr")) return this.parseElement("expr");
      this.sc.next();
      if (this.sc.isPunct("=>")) {
        this.sc.next();
        return { kind: "Lambda", pos, params: [t.value], body: this.parseExpr() };
      }
      return { kind: "Ident", pos, name: t.value };
    }
    if (t.type === "punct") {
      if (t.value === "(") {
        if (this.arrowAfterParen(t.start)) {
          this.sc.next();
          const params: string[] = [];
          while (!this.sc.isPunct(")")) {
            const p = this.sc.next();
            if (p.type !== "ident") this.fail("Expected a parameter name.", p.start);
            params.push(p.value);
            if (!this.sc.eat(",")) break;
          }
          this.expect(")", "after the parameters");
          this.expect("=>", "after the parameters");
          return { kind: "Lambda", pos, params, body: this.parseExpr() };
        }
        this.sc.next();
        const inner = this.parseExpr();
        this.expect(")", "to close the parenthesis");
        return inner;
      }
      if (t.value === "[") {
        this.sc.next();
        const items: Expr[] = [];
        while (!this.sc.isPunct("]")) {
          items.push(this.parseExpr());
          if (items.length > MAX_LITERAL_ITEMS) this.fail(`A list written out in the source has more than ${MAX_LITERAL_ITEMS} items.`, t.start, "too-many-items");
          if (!this.sc.eat(",")) break;
        }
        this.expect("]", "to close the list");
        return { kind: "Array", pos, items };
      }
      if (t.value === "{") {
        this.sc.next();
        const props: { key: string; value: Expr }[] = [];
        while (!this.sc.isPunct("}")) {
          const k = this.sc.next();
          if (k.type !== "ident" && k.type !== "str" && k.type !== "num") this.fail("Expected a field name.", k.start);
          this.expect(":", "after the field name");
          props.push({ key: String(k.value), value: this.parseExpr() });
          if (!this.sc.eat(",")) break;
        }
        this.expect("}", "to close the object");
        return { kind: "Object", pos, props };
      }
    }
    return this.fail(`Unexpected ${this.describe(t)}.`, t.start);
  }

  /** Whether the `(` at this offset starts an arrow function's parameters: its `)` is followed by `=>`. */
  private arrowAfterParen(open: number): boolean {
    let depth = 0;
    for (let i = open; i < this.src.length; i += 1) {
      const c = this.src[i];
      if (c === '"' || c === "'") {
        i = this.skipString(i);
        if (i < 0) return false;
      } else if (c === "(") depth += 1;
      else if (c === ")") {
        depth -= 1;
        if (depth === 0) {
          let j = i + 1;
          while (isSpace(this.src[j])) j += 1;
          return this.src.startsWith("=>", j);
        }
      }
    }
    return false;
  }

  /** The offset of the quote that closes the string opened at `open`, or -1. */
  private skipString(open: number, sameLine = false): number {
    const q = this.src[open];
    for (let i = open + 1; i < this.src.length; i += 1) {
      const c = this.src[i];
      if (c === "\\") i += 1;
      else if (c === q) return i;
      else if (sameLine && c === "\n") return -1;
    }
    return -1;
  }

  /** The offset of the `]` that matches the `[` at `open`, or -1. */
  private matchBracket(open: number, sameLine: boolean): number {
    let depth = 0;
    for (let i = open; i < this.src.length; i += 1) {
      const c = this.src[i];
      if (c === "\\") i += 1;
      else if ((c === '"' || c === "'") && !sameLine) {
        i = this.skipString(i);
        if (i < 0) return -1;
      } else if (c === "[") depth += 1;
      else if (c === "]") {
        depth -= 1;
        if (depth === 0) return i;
      } else if (sameLine && c === "\n") return -1;
    }
    return -1;
  }

  // Markup --------------------------------------------------------------------------------------

  private isComponent(name: string): boolean {
    return name in catalog || this.comps.has(name);
  }

  /** A component of the language's own or one the block defines takes no children when it has none to take. */
  private noChildren(name: string): boolean {
    return NO_CHILDREN.has(name) || (this.comps.has(name) && !(name in catalog));
  }

  /** The attribute at this offset, as written: its name and where its value is. Undefined when it is not one. */
  private scanAttr(at: number): RawAttr | undefined {
    const m = /^[A-Za-z][A-Za-z0-9-]*/.exec(this.src.slice(at, at + 64));
    if (!m) return undefined;
    const name = m[0];
    let p = at + name.length;
    const after = this.src[p];
    if (after !== "=") {
      if (after !== undefined && !isSpace(after) && after !== "{" && after !== "}" && after !== "]") return undefined;
      return { name, nameStart: at, end: p };
    }
    p += 1;
    const c = this.src[p];
    if (c === undefined || isSpace(c) || c === "{" || c === "}") return undefined;
    if (c === "[") {
      const close = this.matchBracket(p, false);
      if (close < 0) return undefined;
      return { name, nameStart: at, valueKind: "bracket", valueStart: p + 1, valueEnd: close, end: close + 1 };
    }
    if (c === '"' || c === "'") {
      const close = this.skipString(p, true);
      if (close < 0) return undefined;
      return { name, nameStart: at, valueKind: "quoted", valueStart: p + 1, valueEnd: close, end: close + 1 };
    }
    let depth = 0;
    let i = p;
    for (; i < this.src.length; i += 1) {
      const ch = this.src[i];
      if (ch === '"' || ch === "'") {
        const close = this.skipString(i, true);
        if (close < 0) return undefined;
        i = close;
      } else if (ch === "(" || ch === "[") depth += 1;
      else if (ch === ")" || ch === "]") {
        if (depth === 0) break;
        depth -= 1;
      } else if (ch === "{") {
        if (depth === 0) break;
        depth += 1;
      } else if (ch === "}") {
        if (depth === 0) break;
        depth -= 1;
      } else if (isSpace(ch) && depth === 0) break;
      else if (isSpace(ch) && ch !== " " && ch !== "\t") return undefined;
    }
    if (depth !== 0) return undefined;
    return { name, nameStart: at, valueKind: "bare", valueStart: p, valueEnd: i, end: i };
  }

  /**
   * Whether the word `name`, read at `t`, begins a component rather than prose (spec 3.2): it is followed on the
   * same line by `{`, or by attributes and `{`, or, for a component with no children, by attributes and the end of
   * the line. At the top level a component name is always markup.
   */
  private startsElement(t: Tok, ctx: Context = "top"): boolean {
    const name = t.value as string;
    let p = t.end;
    if (ctx === "top") {
      // `Badge = 1;` or `Badge(x)` is script.
      let q = p;
      while (this.src[q] === " " || this.src[q] === "\t") q += 1;
      const c = this.src[q];
      if (c === "=" && this.src[q + 1] !== "=") return false;
      if (c === "(" || c === "." || c === ";" || c === ",") return false;
      return true;
    }
    let count = 0;
    let known = true;
    for (;;) {
      while (this.src[p] === " " || this.src[p] === "\t") p += 1;
      const c = this.src[p];
      if (c === "{") return true;
      if (isEol(c)) return ctx === "children" && this.noChildren(name) && count > 0;
      if (c === "}") return ctx === "children" && this.noChildren(name) && count > 0 && known;
      if (c === "]") return ctx === "expr" && this.noChildren(name) && count > 0;
      const attr = this.scanAttr(p);
      if (!attr) return false;
      count += 1;
      if (attrSpec(name, attr.name) === undefined && !(this.comps.has(name) && !(name in catalog))) known = false;
      p = attr.end;
    }
  }

  /**
   * A capitalised word that is no component but is written like one (attributes and a `{`): a misspelt name.
   * It is reported with the closest name and parsed as an element, so what is inside it is still checked.
   */
  private startsUnknownElement(t: Tok): boolean {
    const name = t.value as string;
    if (!/^[A-Z]/.test(name) || this.isComponent(name)) return false;
    let p = t.end;
    let attrs = 0;
    let valued = false;
    for (;;) {
      while (this.src[p] === " " || this.src[p] === "\t") p += 1;
      if (this.src[p] === "{") break;
      const attr = this.scanAttr(p);
      // Prose is not taken for a misspelt component: its attributes are lowercase, and at least one has a value.
      if (!attr || !/^[a-z]/.test(attr.name)) return false;
      attrs += 1;
      if (attr.valueKind !== undefined) valued = true;
      p = attr.end;
    }
    if (attrs > 0 && !valued) return false;
    const suggestion = closest(name, [...Object.keys(catalog), ...this.comps]);
    this.report(`\`${name}\` is not a component.${suggestion === undefined ? "" : ` Did you mean \`${suggestion}\`?`}`, t.start, "unknown-component", suggestion);
    return true;
  }

  parseElement(ctx: Context): Element {
    const nameTok = this.sc.next();
    const name = nameTok.value as string;
    const pos = this.sc.posOf(nameTok.start);
    this.enter(nameTok.start);
    try {
      const attrs = this.parseAttrs(name);
      const afterAttrs = this.sc.pos;
      this.sc.skipInline();
      let children: Child[] = [];
      let braces = false;
      if (this.src[this.sc.pos] === "{") {
        braces = true;
        const open = this.sc.pos;
        this.sc.pos += 1;
        children = catalog[name]?.children === "raw" ? this.parseRaw(open) : (this.parseChildren(open) ?? []);
      } else {
        this.sc.pos = afterAttrs;
        if (ctx === "top" && !this.noChildren(name)) this.report(`\`${name}\` needs its children in braces: \`${name} { … }\`.`, nameTok.start, "missing-braces");
      }
      return { kind: "Element", pos, name, attrs, children, braces };
    } finally {
      this.leave();
    }
  }

  private parseAttrs(element: string): Attr[] {
    const attrs: Attr[] = [];
    for (;;) {
      this.sc.skipInline();
      const c = this.src[this.sc.pos];
      if (c === "{" || isEol(c) || c === "}" || c === "]") return attrs;
      const raw = this.scanAttr(this.sc.pos);
      if (!raw) {
        this.report(`\`${this.src.slice(this.sc.pos, this.sc.pos + 12).split(/\s/)[0]}\` is not an attribute: write \`name\` or \`name=value\`.`, this.sc.pos, "bad-attribute");
        // Skip to the children or the end of the line.
        while (!isEol(this.src[this.sc.pos]) && this.src[this.sc.pos] !== "{") this.sc.pos += 1;
        return attrs;
      }
      const pos = this.sc.posOf(raw.nameStart);
      try {
        attrs.push({ name: raw.name, pos, value: this.attrValue(element, raw) });
      } catch (error) {
        if (!(error instanceof ParseError)) throw error;
        this.report(error.message, error.offset, error.rule, error.suggestion);
      }
      this.sc.pos = raw.end;
    }
  }

  private attrValue(element: string, raw: RawAttr): AttrValue {
    const spec = this.comps.has(element) && !(element in catalog) ? undefined : attrSpec(element, raw.name);
    const kind = spec?.kind ?? "value";
    if (raw.valueKind === undefined) {
      if (kind === "event" || kind === "style") this.fail(`\`${raw.name}\` needs a value: \`${raw.name}=…\`.`, raw.nameStart, "missing-value");
      return { kind: "flag" };
    }
    if (raw.valueKind === "bracket") {
      this.sc.pos = raw.valueStart!;
      const expr = this.parseExpr();
      this.sc.skipTrivia();
      if (this.sc.pos !== raw.valueEnd) this.fail(`Unexpected ${this.describe(this.sc.peek())} inside the brackets.`, this.sc.pos);
      if (kind === "event") this.fail(`\`${raw.name}\` takes statements, not \`[expression]\`: \`${raw.name}=counter++\`.`, raw.valueStart! - 1, "event-value");
      return { kind: "dynamic", expr };
    }
    const quoted = raw.valueKind === "quoted";
    const text = this.src.slice(raw.valueStart!, raw.valueEnd!);
    const value = quoted ? text.replace(/\\(["'\\])/g, "$1") : text;
    if (kind === "event") {
      const sub = new Parser(value, { diags: this.diags, comps: this.comps, base: this.sc.posOf(raw.valueStart!) });
      sub.isHandler = true;
      const statements = sub.parseStatements(false, 0);
      return { kind: "event", raw: value, quoted, statements };
    }
    if (kind === "style") return { kind: "style", raw: value, parts: value.split("+") };
    return { kind: "literal", raw: value, value: quoted ? value : inferLiteral(value), quoted };
  }

  /** The text of a component whose children are code: kept as written, braces counted, indentation removed. */
  private parseRaw(open: number): Child[] {
    const start = this.sc.pos;
    let depth = 1;
    let i = start;
    let text = "";
    for (; i < this.src.length; i += 1) {
      const c = this.src[i];
      if (c === "\\" && (this.src[i + 1] === "{" || this.src[i + 1] === "}" || this.src[i + 1] === "\\")) {
        text += this.src[i + 1];
        i += 1;
        continue;
      }
      if (c === "{") depth += 1;
      else if (c === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
      text += c;
    }
    if (depth !== 0) {
      this.sc.pos = this.src.length;
      this.unclosed(open);
      return [];
    }
    this.sc.pos = i + 1;
    const lines = text.split(/\r?\n/);
    const first = lines.shift() ?? "";
    const indent = Math.min(...lines.filter((l) => l.trim() !== "").map((l) => /^[ \t]*/.exec(l)![0].length), Infinity);
    const rest = lines.map((l) => (indent === Infinity ? l.trim() : l.slice(Math.min(indent, /^[ \t]*/.exec(l)![0].length))));
    const all = [first.trimStart(), ...rest];
    while (all.length > 0 && all[0].trim() === "") all.shift();
    while (all.length > 0 && all[all.length - 1].trim() === "") all.pop();
    const value = all.join("\n").trimEnd();
    return value === "" ? [] : [{ kind: "Text", pos: this.sc.posOf(start), value }];
  }

  /**
   * Children up to the closing `}` (consumed), or up to the closer of an emphasis (`**`, `*`) when `term` says so;
   * null when that closer never came.
   */
  parseChildren(open: number, term: "}" | "**" | "*" = "}"): Child[] | null {
    this.enter(open);
    try {
      return this.children(open, term);
    } finally {
      this.leave();
    }
  }

  private children(open: number, term: "}" | "**" | "*"): Child[] | null {
    const out: Child[] = [];
    const src = this.src;
    let buf = "";
    let bufStart = 0;
    const flush = () => {
      if (buf !== "") out.push({ kind: "Text", pos: this.sc.posOf(bufStart), value: buf });
      buf = "";
    };
    const append = (s: string, at: number) => {
      if (buf === "") bufStart = at;
      buf += s;
    };
    const contentStart = this.sc.pos;
    for (;;) {
      const i = this.sc.pos;
      if (i >= src.length) {
        if (term !== "}") return null;
        this.unclosed(open);
        break;
      }
      const c = src[i];
      if (c === "}") {
        if (term !== "}") return null;
        this.sc.pos = i + 1;
        break;
      }
      if (term === "**" && c === "*" && src[i + 1] === "*" && !isSpace(src[i - 1])) {
        this.sc.pos = i + 2;
        break;
      }
      if (term === "*" && c === "*" && src[i + 1] !== "*" && !isSpace(src[i - 1])) {
        this.sc.pos = i + 1;
        break;
      }
      if (isSpace(c)) {
        let j = i;
        while (isSpace(src[j])) j += 1;
        append(" ", i);
        this.sc.pos = j;
        continue;
      }
      if (c === "\\") {
        const n = src[i + 1];
        if (n !== undefined && "[]{}\\*@`".includes(n)) {
          append(n, i);
          this.sc.pos = i + 2;
        } else {
          append("\\", i);
          this.sc.pos = i + 1;
        }
        continue;
      }
      if (c === "{") {
        this.report("A `{` in text opens nothing: write `\\{` for a literal brace.", i, "unescaped-brace");
        append("{", i);
        this.sc.pos = i + 1;
        continue;
      }
      if (c === "[") {
        flush();
        this.bracket(i, out);
        continue;
      }
      if (c === "@" && (i === contentStart || isSpace(src[i - 1]) || src[i - 1] === "{")) {
        const icon = this.icon(i);
        if (icon) {
          flush();
          out.push(icon.node);
          this.sc.pos = icon.end;
          continue;
        }
        append("@", i);
        this.sc.pos = i + 1;
        continue;
      }
      if (c === "`") {
        const close = src.indexOf("`", i + 1);
        const eol = src.indexOf("\n", i + 1);
        if (close > i + 1 && (eol === -1 || close < eol)) {
          flush();
          out.push({ kind: "InlineCode", pos: this.sc.posOf(i), value: src.slice(i + 1, close) });
          this.sc.pos = close + 1;
          continue;
        }
        append("`", i);
        this.sc.pos = i + 1;
        continue;
      }
      if (c === "*" && term !== "**" && term !== "*") {
        const strong = src[i + 1] === "*";
        const next = src[i + (strong ? 2 : 1)];
        const marker = strong ? "**" : "*";
        const eol = src.indexOf("\n", i);
        const closer = src.indexOf(marker, i + marker.length + 1);
        // The closer is on the same line, or the stars are text.
        if (next !== undefined && !isSpace(next) && next !== "*" && closer !== -1 && (eol === -1 || closer < eol)) {
          const mark = this.diags.length;
          const reported = this.eofReported;
          const saved = i;
          flush();
          this.sc.pos = i + marker.length;
          const inner = this.parseChildren(open, marker);
          if (inner !== null) {
            out.push({ kind: strong ? "Strong" : "Emph", pos: this.sc.posOf(saved), children: inner });
            continue;
          }
          // No closer: the stars are text.
          this.diags.length = mark;
          this.eofReported = reported;
          this.sc.pos = saved + marker.length;
          append(marker, saved);
          continue;
        }
        append(c, i);
        this.sc.pos = i + 1;
        continue;
      }
      if (isIdentStart(c)) {
        let j = i + 1;
        while (isIdentPart(src[j])) j += 1;
        const word = src.slice(i, j);
        const prev = src[i - 1];
        const boundary = prev === undefined || !/[A-Za-z0-9_.@\-\\]/.test(prev);
        if (boundary && this.isComponent(word)) {
          const tok: Tok = { type: "ident", value: word, start: i, end: j };
          if (this.startsElement(tok, "children")) {
            flush();
            this.sc.pos = i;
            try {
              out.push(this.parseElement("children"));
            } catch (error) {
              if (!(error instanceof ParseError)) throw error;
              this.report(error.message, error.offset, error.rule, error.suggestion);
              if (this.sc.pos <= i) this.sc.pos = j;
            }
            continue;
          }
        }
        if (boundary && this.startsUnknownElement({ type: "ident", value: word, start: i, end: j })) {
          flush();
          this.sc.pos = i;
          try {
            out.push(this.parseElement("children"));
          } catch (error) {
            if (!(error instanceof ParseError)) throw error;
            this.report(error.message, error.offset, error.rule, error.suggestion);
            if (this.sc.pos <= i) this.sc.pos = j;
          }
          continue;
        }
        append(word, i);
        this.sc.pos = j;
        continue;
      }
      append(c, i);
      this.sc.pos = i + 1;
    }
    flush();
    return finishChildren(out);
  }

  /** `[label](url)` or `[expression]`, with the `[` at `i`. */
  private bracket(i: number, out: Child[]): void {
    const src = this.src;
    const close = this.matchBracket(i, true);
    if (close > 0 && src[close + 1] === "(") {
      let end = close + 2;
      let depth = 1;
      while (end < src.length && src[end] !== "\n") {
        if (src[end] === "(") depth += 1;
        else if (src[end] === ")" && --depth === 0) break;
        end += 1;
      }
      if (src[end] === ")") {
        out.push({ kind: "Link", pos: this.sc.posOf(i), label: src.slice(i + 1, close), href: src.slice(close + 2, end).trim() });
        this.sc.pos = end + 1;
        return;
      }
    }
    this.sc.pos = i + 1;
    try {
      this.sc.skipTrivia();
      const pos = this.sc.posOf(i);
      if (this.sc.isIdent("for")) {
        const header = this.parseForHeader();
        this.sc.skipTrivia();
        const open = this.sc.pos;
        this.expect("{", "to open the loop body");
        const body = this.parseChildren(open) ?? [];
        this.expect("]", "after the loop");
        const node: For = { kind: "For", pos, ...header, body };
        out.push(node);
      } else {
        const expr = this.parseExpr();
        this.expect("]", "to close the expression (write \\[ for a literal bracket)");
        out.push({ kind: "Interp", pos, expr });
      }
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      this.report(error.message, error.offset, error.rule, error.suggestion);
      const end = this.matchBracket(i, false);
      this.sc.pos = end > i ? end + 1 : Math.max(this.sc.pos, i + 1);
    }
  }

  /** An icon at `i` (`@name` or `@name:weight`), when it is one. */
  private icon(i: number): { node: Icon; end: number } | undefined {
    const m = /^@([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?::([a-z]+))?/.exec(this.src.slice(i, i + 80));
    if (!m) return undefined;
    let end = i + m[0].length;
    let weight: string | undefined = m[2];
    let name = m[1];
    if (weight !== undefined && !(WEIGHTS as readonly string[]).includes(weight)) {
      weight = undefined;
      end = i + 1 + name.length;
    }
    // Followed by a letter or digit it is something else (`@name_x`, an address).
    const after = this.src[end];
    if (after !== undefined && /[A-Za-z0-9_@]/.test(after)) return undefined;
    const pos = this.sc.posOf(i);
    if (ICONS.has(name)) return { node: { kind: "Icon", pos, name, ...(weight === undefined ? {} : { weight }) }, end };
    const near = ICON_NAMES.some((n) => distance(name, n) <= 1 && !name.includes("-"));
    if (weight !== undefined || name.includes("-") || near) return { node: { kind: "Icon", pos, name, ...(weight === undefined ? {} : { weight }), unknown: true }, end };
    return undefined;
  }
}

/** Merges neighbouring text, collapses and trims whitespace the way HTML does, and drops the gaps between components. */
export function finishChildren(items: Child[]): Child[] {
  const merged: Child[] = [];
  for (const item of items) {
    const last = merged[merged.length - 1];
    if (item.kind === "Text" && last?.kind === "Text") merged[merged.length - 1] = { ...last, value: last.value + item.value };
    else merged.push(item);
  }
  const texts = merged.map((c) => (c.kind === "Text" ? { ...c, value: c.value.replace(/ {2,}/g, " ") } : c));
  if (texts[0]?.kind === "Text") texts[0] = { ...texts[0], value: texts[0].value.trimStart() };
  const last = texts.length - 1;
  if (last >= 0 && texts[last].kind === "Text") texts[last] = { ...(texts[last] as Child & { kind: "Text" }), value: (texts[last] as { value: string }).value.trimEnd() };
  const blocky = (c: Child | undefined) => c === undefined || c.kind === "Element" || c.kind === "For";
  return texts.filter((c, i) => !(c.kind === "Text" && c.value.trim() === "" && (blocky(texts[i - 1]) || blocky(texts[i + 1]))));
}

/** Parses Claritee source. Never throws: what could not be read is reported, and the rest is still parsed. */
export function parse(source: string): { ast: Program; errors: Diagnostic[] } {
  const parser = new Parser(source);
  let ast: Program;
  try {
    ast = parser.parseProgram();
  } catch (error) {
    if (!(error instanceof ParseAbort)) throw error;
    ast = { kind: "Program", pos: { line: 1, column: 1 }, body: [] };
  }
  return { ast, errors: parser.diags };
}
