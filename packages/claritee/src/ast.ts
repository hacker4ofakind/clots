/** Where something is in the source, counted from 1. */
export interface Pos {
  line: number;
  column: number;
}

export interface Diagnostic {
  severity: "error" | "warning";
  message: string;
  line: number;
  column: number;
  /** The id of the rule that found it, such as `unknown-attribute`. */
  rule: string;
  suggestion?: string;
}

// Expressions ---------------------------------------------------------------------------------

export type Literal = { kind: "Literal"; pos: Pos; value: string | number | boolean | null };
export type Ident = { kind: "Ident"; pos: Pos; name: string };
export type Member = { kind: "Member"; pos: Pos; object: Expr; property: string };
export type Index = { kind: "Index"; pos: Pos; object: Expr; index: Expr };
export type Call = { kind: "Call"; pos: Pos; callee: Expr; args: Expr[] };
export type Unary = { kind: "Unary"; pos: Pos; op: "!" | "-" | "+"; arg: Expr };
export type Binary = { kind: "Binary"; pos: Pos; op: string; left: Expr; right: Expr };
export type Ternary = { kind: "Ternary"; pos: Pos; test: Expr; then: Expr; otherwise: Expr };
export type Update = { kind: "Update"; pos: Pos; op: "++" | "--"; prefix: boolean; target: Expr };
export type ArrayLit = { kind: "Array"; pos: Pos; items: Expr[] };
export type ObjectLit = { kind: "Object"; pos: Pos; props: { key: string; value: Expr }[] };
export type Lambda = { kind: "Lambda"; pos: Pos; params: string[]; body: Expr };

/** What can be evaluated. Markup is an expression too, so a ternary or `&&` may return it. */
export type Expr = Literal | Ident | Member | Index | Call | Unary | Binary | Ternary | Update | ArrayLit | ObjectLit | Lambda | Element;

// Statements ----------------------------------------------------------------------------------

export type ConstDecl = { kind: "ConstDecl"; pos: Pos; name: string; value: Expr };
export type Assign = { kind: "Assign"; pos: Pos; op: "=" | "+=" | "-=" | "*=" | "/="; target: Expr; value: Expr };
export type ExprStmt = { kind: "ExprStmt"; pos: Pos; expr: Expr; /** True for the last statement of a function body that has no `;`: its value is the function's. */ result?: boolean };
export type FnDecl = { kind: "FnDecl"; pos: Pos; name: string; params: string[]; /** Whether the source wrote `()` after the name. */ parens: boolean; body: Statement[] };
export type CompDecl = { kind: "CompDecl"; pos: Pos; name: string; params: { name: string; optional: boolean }[]; body: Child[] };
export type ForStmt = { kind: "ForStmt"; pos: Pos; item: string; index?: string; iterable: Expr; body: Statement[] };

export type Statement = ConstDecl | Assign | ExprStmt | FnDecl | CompDecl | ForStmt;

// Markup --------------------------------------------------------------------------------------

export type AttrValue =
  | { kind: "flag" }
  /** A plain value: the text as written, and what inference made of it. */
  | { kind: "literal"; raw: string; value: string | number | boolean | null; quoted: boolean }
  /** `name=[expr]`. */
  | { kind: "dynamic"; expr: Expr }
  /** A style attribute: the arguments joined with `+`, split. */
  | { kind: "style"; raw: string; parts: string[] }
  /** An event handler: statements. */
  | { kind: "event"; raw: string; quoted: boolean; statements: Statement[] };

export interface Attr {
  name: string;
  pos: Pos;
  value: AttrValue;
}

export type Element = { kind: "Element"; pos: Pos; name: string; attrs: Attr[]; children: Child[]; /** Whether the source wrote braces. */ braces: boolean };
export type Text = { kind: "Text"; pos: Pos; value: string };
export type Strong = { kind: "Strong"; pos: Pos; children: Child[] };
export type Emph = { kind: "Emph"; pos: Pos; children: Child[] };
export type InlineCode = { kind: "InlineCode"; pos: Pos; value: string };
export type Link = { kind: "Link"; pos: Pos; href: string; label: string };
/** `@name` (an icon); `weight` from `@name:bold`. A name that is no icon is kept with `unknown` set, for the linter. */
export type Icon = { kind: "Icon"; pos: Pos; name: string; weight?: string; unknown?: boolean };
export type Interp = { kind: "Interp"; pos: Pos; expr: Expr };
export type For = { kind: "For"; pos: Pos; item: string; index?: string; iterable: Expr; body: Child[] };

export type Child = Element | Text | Strong | Emph | InlineCode | Link | Icon | Interp | For;

export type Program = { kind: "Program"; pos: Pos; body: (Statement | Element)[] };

export type Node = Program | Statement | Expr | Child;

export const WEIGHTS = ["thin", "light", "regular", "bold", "fill", "duotone"] as const;
