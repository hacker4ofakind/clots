import type { Pos } from "./ast";
import { inferLiteral } from "./infer";

/** A token of the script part. Markup is read character by character by the parser, which tells the two apart. */
export type Tok =
  | { type: "num"; value: string | number | boolean | null; start: number; end: number }
  | { type: "str"; value: string; start: number; end: number; error?: string }
  | { type: "ident"; value: string; start: number; end: number }
  | { type: "punct"; value: string; start: number; end: number }
  | { type: "eof"; value: ""; start: number; end: number };

/** The longest first, so `===` is not read as `==` and `=`. */
const PUNCT = ["===", "!==", "==", "!=", "<=", ">=", "&&", "||", "??", "++", "--", "+=", "-=", "*=", "/=", "=>", "+", "-", "*", "/", "%", "<", ">", "!", "=", "?", ":", ".", ",", ";", "(", ")", "[", "]", "{", "}"];

export const MAX_STRING = 64 * 1024;

export const isIdentStart = (c: string | undefined): boolean => c !== undefined && /[A-Za-z_]/.test(c);
export const isIdentPart = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_]/.test(c);

/** Walks the source, one position. Knows lines, whitespace and script tokens. */
export class Scanner {
  pos = 0;
  private lineStarts: number[] = [0];
  private cache: { from: number; tok: Tok } | undefined;

  constructor(
    readonly src: string,
    /** Where offset 0 of this source is in the file it came from (an event handler is a piece of one). */
    private base: Pos = { line: 1, column: 1 },
  ) {
    for (let i = 0; i < src.length; i += 1) if (src[i] === "\n") this.lineStarts.push(i + 1);
  }

  get eof(): boolean {
    return this.pos >= this.src.length;
  }

  /** The line and column of an offset, counted from the base. */
  posOf(offset: number): Pos {
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    const column = offset - this.lineStarts[lo] + 1;
    return lo === 0 ? { line: this.base.line, column: this.base.column + column - 1 } : { line: this.base.line + lo, column };
  }

  char(offset = this.pos): string | undefined {
    return this.src[offset];
  }

  /** Spaces and tabs only: the whitespace that does not end a line. */
  skipInline(): void {
    while (this.pos < this.src.length && (this.src[this.pos] === " " || this.src[this.pos] === "\t")) this.pos += 1;
    this.cache = undefined;
  }

  /** Whitespace and `//` comments, newlines included. */
  skipTrivia(): void {
    for (;;) {
      const c = this.src[this.pos];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.pos += 1;
      else if (c === "/" && this.src[this.pos + 1] === "/") while (this.pos < this.src.length && this.src[this.pos] !== "\n") this.pos += 1;
      else break;
    }
    this.cache = undefined;
  }

  peek(): Tok {
    this.skipTrivia();
    if (this.cache && this.cache.from === this.pos) return this.cache.tok;
    const tok = this.read(this.pos);
    this.cache = { from: this.pos, tok };
    return tok;
  }

  next(): Tok {
    const tok = this.peek();
    this.pos = tok.end;
    this.cache = undefined;
    return tok;
  }

  /** Whether the next token is this punctuation (without consuming it). */
  isPunct(value: string): boolean {
    const t = this.peek();
    return t.type === "punct" && t.value === value;
  }

  isIdent(value?: string): boolean {
    const t = this.peek();
    return t.type === "ident" && (value === undefined || t.value === value);
  }

  /** Consumes the punctuation when it is next. */
  eat(value: string): boolean {
    if (!this.isPunct(value)) return false;
    this.next();
    return true;
  }

  private read(at: number): Tok {
    const s = this.src;
    if (at >= s.length) return { type: "eof", value: "", start: at, end: at };
    const c = s[at];
    if (isIdentStart(c)) {
      let end = at + 1;
      while (isIdentPart(s[end])) end += 1;
      return { type: "ident", value: s.slice(at, end), start: at, end };
    }
    if (c >= "0" && c <= "9") {
      let end = at + 1;
      // A run of letters, digits, `_` and dots is one value: `4.5` is a float, `1.2.3`, `0123` and `2m` are strings.
      while (end < s.length && /[A-Za-z0-9_.]/.test(s[end])) end += 1;
      // A trailing dot belongs to what follows (`a[0].name` never gets here, but `3.` + method would).
      while (s[end - 1] === ".") end -= 1;
      return { type: "num", value: inferLiteral(s.slice(at, end)), start: at, end };
    }
    if (c === '"' || c === "'") return this.readString(at, c);
    for (const p of PUNCT) if (s.startsWith(p, at)) return { type: "punct", value: p, start: at, end: at + p.length };
    // A character the language has no use for: handed to the parser as punctuation, which refuses it.
    return { type: "punct", value: c, start: at, end: at + 1 };
  }

  private readString(at: number, quote: string): Tok {
    const s = this.src;
    let end = at + 1;
    let value = "";
    for (; end < s.length; end += 1) {
      const c = s[end];
      if (c === quote) return value.length > MAX_STRING ? { type: "str", value: "", start: at, end: end + 1, error: "a string is longer than 64 KB" } : { type: "str", value, start: at, end: end + 1 };
      if (c === "\\" && end + 1 < s.length) {
        end += 1;
        const e = s[end];
        value += e === "n" ? "\n" : e === "t" ? "\t" : e;
      } else {
        value += c;
      }
      if (value.length > MAX_STRING) return { type: "str", value: "", start: at, end: s.length, error: "a string is longer than 64 KB" };
    }
    return { type: "str", value, start: at, end: s.length, error: `a string starting here has no closing ${quote}` };
  }
}
