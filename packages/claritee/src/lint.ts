import type { Attr, Child, CompDecl, Diagnostic, Element, Expr, Pos, Program, Statement } from "./ast";
import { catalog, commonAttrs, RADIUS_ATTRS, variantGroupsOf } from "./catalog/index";
import { ICON_NAMES } from "./icon-names";
import { inferLiteral } from "./infer";
import { inputName, isInput, textOf } from "./inputs";
import { closest, parse } from "./parser";
import { ALLOWED_METHODS, FORBIDDEN_MEMBERS, FORBIDDEN_NAMES, GLOBAL_NAMES } from "./stdlib";
import { eachElement, isClapboardAsset, isContainerPath, namesContainerPath } from "./refs";
import { parseStyleString, parseStyleValue } from "./style-grammar";

export const MAX_INLINE_BYTES = 64 * 1024;
export const MAX_CLAPBOARD_BYTES = 256 * 1024;

const SLUG = /^[a-z0-9-]{1,48}$/;

type Scope = "inline" | "clapboard";

class Linter {
  readonly diags: Diagnostic[] = [];
  private declared = new Set<string>(GLOBAL_NAMES);
  private comps = new Map<string, CompDecl>();
  private titles = 0;
  private hasToast = false;
  private hasSubmit = false;
  private badges = 0;
  private lastHeading = 0;
  private inputNames = new Map<string, Pos>();
  private unnamedInputs: Pos[] = [];
  private suppressUndefined = false;

  constructor(private scope: Scope) {}

  private add(severity: "error" | "warning", rule: string, message: string, pos: Pos, suggestion?: string): void {
    this.diags.push({ severity, message, line: pos.line, column: pos.column, rule, ...(suggestion === undefined ? {} : { suggestion }) });
  }
  private error(rule: string, message: string, pos: Pos, suggestion?: string): void {
    this.add("error", rule, message, pos, suggestion);
  }
  private warn(rule: string, message: string, pos: Pos, suggestion?: string): void {
    this.add("warning", rule, message, pos, suggestion);
  }

  run(ast: Program, parseErrors: number): void {
    this.suppressUndefined = parseErrors > 0;
    this.collect(ast);
    const siblings = ast.body.filter((b): b is Element => b.kind === "Element");
    for (const item of ast.body) this.top(item, siblings);
    if (this.scope === "clapboard") {
      if (this.titles === 0) this.error("title-required", "A Clapboard needs a `Title { … }`: it names the page and its link.", { line: 1, column: 1 });
      this.titleRepeated(ast);
    }
    if (this.hasSubmit) for (const pos of this.unnamedInputs) this.error("input-name", "This input has no name, so the Clot cannot tell what it was. Give it `name=…` or put a `Label { … }` before it.", pos);
  }

  /** The page's header already shows the `Title`, so a first `H1` with the same words says it twice. */
  private titleRepeated(ast: Program): void {
    let title: Element | undefined;
    let h1: Element | undefined;
    eachElement(ast, (el) => {
      if (el.name === "Title") title ??= el;
      if (el.name === "H1") h1 ??= el;
    });
    if (!title || !h1) return;
    const same = (a: string, b: string): boolean => a.toLowerCase().replace(/\s+/g, " ") === b.toLowerCase().replace(/\s+/g, " ");
    const words = textOf(title.children);
    if (words !== "" && same(words, textOf(h1.children))) {
      this.warn("title-repeated", "The first `H1` repeats the `Title`, which the page header already shows. Leave the `H1` out, or give it other words.", h1.pos);
    }
  }

  // Declarations ----------------------------------------------------------------------------------

  /** Every name the block declares anywhere (assignment, const, fn, comp, parameters, loop variables), and its components. */
  private collect(ast: Program): void {
    const seen = new Set<string>();
    const stmt = (s: Statement): void => {
      switch (s.kind) {
        case "ConstDecl":
          this.declared.add(s.name);
          expr(s.value);
          break;
        case "Assign":
          if (s.target.kind === "Ident") this.declared.add(s.target.name);
          expr(s.target);
          expr(s.value);
          break;
        case "ExprStmt":
          expr(s.expr);
          break;
        case "FnDecl":
          this.declared.add(s.name);
          s.params.forEach((p) => this.declared.add(p));
          s.body.forEach(stmt);
          break;
        case "CompDecl":
          if (this.comps.has(s.name)) this.error("duplicate-comp", `\`${s.name}\` is defined twice.`, s.pos);
          if (s.name in catalog) this.error("comp-name", `\`${s.name}\` is the name of a component of the language; pick another.`, s.pos);
          this.comps.set(s.name, s);
          s.params.forEach((p) => this.declared.add(p.name));
          s.body.forEach(child);
          break;
        case "ForStmt":
          this.declared.add(s.item);
          if (s.index) this.declared.add(s.index);
          expr(s.iterable);
          s.body.forEach(stmt);
          break;
      }
    };
    const expr = (e: Expr): void => {
      switch (e.kind) {
        case "Lambda":
          e.params.forEach((p) => this.declared.add(p));
          expr(e.body);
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
        case "Element":
          element(e);
          break;
      }
    };
    const element = (el: Element): void => {
      for (const a of el.attrs) {
        if (a.value.kind === "dynamic") expr(a.value.expr);
        else if (a.value.kind === "event") a.value.statements.forEach(stmt);
      }
      el.children.forEach(child);
    };
    const child = (c: Child): void => {
      if (c.kind === "Element") element(c);
      else if (c.kind === "Interp") expr(c.expr);
      else if (c.kind === "For") {
        this.declared.add(c.item);
        if (c.index) this.declared.add(c.index);
        expr(c.iterable);
        c.body.forEach(child);
      } else if (c.kind === "Strong" || c.kind === "Emph") c.children.forEach(child);
    };
    for (const item of ast.body) {
      if (item.kind === "Element") element(item);
      else stmt(item);
    }
    void seen;
  }

  // Statements and expressions ---------------------------------------------------------------------

  private top(item: Program["body"][number], siblings: Child[]): void {
    if (item.kind === "Element") return this.element(item, undefined, siblings, siblings.indexOf(item));
    this.statement(item, true);
  }

  private statement(s: Statement, topLevel: boolean): void {
    switch (s.kind) {
      case "ConstDecl":
        this.expr(s.value, undefined, false);
        break;
      case "Assign": {
        const stateCall = topLevel && s.op === "=" && s.target.kind === "Ident" && s.value.kind === "Call" && s.value.callee.kind === "Ident" && (s.value.callee.name === "reactful" || s.value.callee.name === "stored");
        if (stateCall) {
          const call = s.value as Extract<Expr, { kind: "Call" }>;
          call.args.forEach((a) => this.expr(a, undefined, false));
        } else {
          this.expr(s.value, undefined, false);
        }
        this.expr(s.target, undefined, false);
        this.updateStyle(s);
        break;
      }
      case "ExprStmt":
        this.expr(s.expr, undefined, false);
        break;
      case "FnDecl":
        if (s.params.length === 0 && s.parens) this.warn("needless-parens", `\`fn ${s.name}()\`: a function with no arguments is written \`fn ${s.name} { … }\`.`, s.pos);
        s.body.forEach((b) => this.statement(b, false));
        break;
      case "CompDecl":
        this.insideComp = true;
        this.children(s.body, undefined);
        this.insideComp = false;
        break;
      case "ForStmt":
        this.expr(s.iterable, undefined, false);
        s.body.forEach((b) => this.statement(b, false));
        break;
    }
  }

  /** `x = x + 1` is `x++`, and `x = x + y` is `x += y`: fewer tokens. */
  private updateStyle(s: Extract<Statement, { kind: "Assign" }>): void {
    if (s.op !== "=" || s.target.kind !== "Ident" || s.value.kind !== "Binary") return;
    const { left, right, op } = s.value;
    if (left.kind !== "Ident" || left.name !== s.target.name || !["+", "-", "*", "/"].includes(op)) return;
    if ((op === "+" || op === "-") && right.kind === "Literal" && right.value === 1) this.warn("verbose-update", `Write \`${s.target.name}${op}${op}\` instead of \`${s.target.name} = ${s.target.name} ${op} 1\`.`, s.pos);
    else this.warn("verbose-update", `Write \`${s.target.name} ${op}= …\` instead of \`${s.target.name} = ${s.target.name} ${op} …\`.`, s.pos);
  }

  private expr(e: Expr, parent: string | undefined, allowState: boolean): void {
    switch (e.kind) {
      case "Literal":
        break;
      case "Ident":
        if (FORBIDDEN_NAMES.has(e.name)) this.error("forbidden-name", `\`${e.name}\` does not exist in Claritee: there is no browser, network, timer or import to reach.`, e.pos);
        else if (!this.declared.has(e.name) && !this.comps.has(e.name) && !this.suppressUndefined) {
          const near = closest(e.name, this.declared);
          this.error("undefined-variable", `\`${e.name}\` is not defined.${near === undefined ? "" : ` Did you mean \`${near}\`?`}`, e.pos, near);
        }
        break;
      case "Member":
        if (FORBIDDEN_MEMBERS.has(e.property)) this.error("forbidden-member", `\`${e.property}\` is not available.`, e.pos);
        this.expr(e.object, parent, false);
        break;
      case "Index":
        this.expr(e.object, parent, false);
        this.expr(e.index, parent, false);
        if (e.index.kind === "Literal" && typeof e.index.value === "string" && FORBIDDEN_MEMBERS.has(e.index.value)) this.error("forbidden-member", `\`${e.index.value}\` is not available.`, e.pos);
        break;
      case "Call": {
        const callee = e.callee;
        if (callee.kind === "Ident" && (callee.name === "reactful" || callee.name === "stored") && !allowState) {
          this.error("state-placement", `\`${callee.name}(…)\` only works as \`name = ${callee.name}(initial);\` at the top of the block.`, e.pos);
        }
        if (callee.kind === "Ident" && callee.name === "toast") {
          if (this.scope === "inline") this.error("toast-scope", "`toast()` only works in a Clapboard.", e.pos);
          else if (!this.hasToast) this.error("toast-needs-component", "`toast()` needs a `Toast` somewhere in the Clapboard to show it.", e.pos);
        }
        if (callee.kind === "Member") {
          if (!ALLOWED_METHODS.has(callee.property) && !FORBIDDEN_MEMBERS.has(callee.property) && !(callee.object.kind === "Ident" && callee.object.name === "Math")) {
            this.error("unknown-method", `\`.${callee.property}()\` is not available. Methods that change what they are called on are left out.`, callee.pos, closest(callee.property, ALLOWED_METHODS));
          }
          if (callee.object.kind === "Ident" && callee.object.name === "Math" && !["abs", "min", "max", "round", "floor", "ceil"].includes(callee.property)) {
            this.error("unknown-method", `\`Math.${callee.property}\` is not available: Math has abs, min, max, round, floor and ceil.`, callee.pos);
          }
        }
        this.expr(callee, parent, false);
        e.args.forEach((a) => this.expr(a, parent, false));
        break;
      }
      case "Unary":
        this.expr(e.arg, parent, false);
        break;
      case "Binary":
        this.expr(e.left, parent, false);
        this.expr(e.right, parent, false);
        break;
      case "Ternary":
        this.expr(e.test, parent, false);
        this.expr(e.then, parent, false);
        this.expr(e.otherwise, parent, false);
        break;
      case "Update":
        this.expr(e.target, parent, false);
        break;
      case "Array":
        e.items.forEach((i) => this.expr(i, parent, false));
        break;
      case "Object":
        e.props.forEach((p) => this.expr(p.value, parent, false));
        break;
      case "Lambda":
        this.expr(e.body, parent, false);
        break;
      case "Element":
        this.element(e, parent, [], 0);
        break;
    }
  }

  // Markup ----------------------------------------------------------------------------------------

  private children(children: Child[], parent: string | undefined): void {
    children.forEach((c, i) => this.child(c, parent, children, i));
  }

  private child(c: Child, parent: string | undefined, siblings: Child[], index: number): void {
    switch (c.kind) {
      case "Element":
        this.element(c, parent, siblings, index);
        break;
      case "Interp":
        this.expr(c.expr, parent, false);
        break;
      case "For":
        this.expr(c.iterable, parent, false);
        this.children(c.body, parent);
        break;
      case "Strong":
      case "Emph":
        this.children(c.children, parent);
        break;
      case "Icon":
        if (c.unknown) {
          const near = closest(c.name, ICON_NAMES);
          this.error("unknown-icon", `\`@${c.name}\` is not an icon.${near === undefined ? "" : ` Did you mean \`@${near}\`?`}`, c.pos, near);
        }
        break;
      case "Link":
        if (!/^(https?:\/\/|mailto:|\/c\/)/i.test(c.href)) this.error("unsafe-link", `This link goes to \`${c.href}\`: only https://, http://, mailto: and Clapboard addresses are allowed.`, c.pos);
        break;
      default:
        break;
    }
  }

  private knownAttrs(name: string): Set<string> {
    const spec = catalog[name];
    return new Set([...Object.keys(spec?.attrs ?? {}), ...Object.keys(commonAttrs), ...variantGroupsOf(name).flat()]);
  }

  private element(el: Element, parent: string | undefined, siblings: Child[], index: number): void {
    const spec = catalog[el.name];
    const comp = this.comps.get(el.name);
    if (spec) {
      if (spec.scope === "clapboard" && this.scope === "inline") {
        this.error("scope", `\`${el.name}\` only works in a Clapboard. Offer the user a Clapboard (publish one with clapboard_publish) or leave it out of a reply.`, el.pos);
      }
      this.attrs(el, spec.attrs);
      this.variants(el);
      this.required(el);
      this.childrenRule(el);
      this.special(el, parent, siblings, index);
    } else if (comp) {
      this.compUsage(el, comp);
    }
    for (const a of el.attrs) {
      if (a.value.kind === "dynamic") this.expr(a.value.expr, el.name, false);
      else if (a.value.kind === "event") a.value.statements.forEach((s) => this.statement(s, false));
    }
    // A menu's `Item title=…` holds its entries, which are `Item`s too: they are told apart from a stray `Item` by this parent.
    this.children(el.children, el.name === "Item" && parent === "Menu" ? MENU_ENTRY : el.name);
  }

  private special(el: Element, parent: string | undefined, siblings: Child[], index: number): void {
    const name = el.name;
    if (name === "Title") {
      this.titles += 1;
      if (this.titles === 2) this.error("title-duplicate", "A Clapboard has one `Title`.", el.pos);
    }
    if (name === "Toast") this.hasToast = true;
    if (name === "Button" && el.attrs.some((a) => a.name === "submit")) this.hasSubmit = true;
    if (name === "Button" && el.attrs.some((a) => a.name === "icon") && !el.attrs.some((a) => a.name === "label")) {
      this.warn("icon-button-label", "An icon-only button needs a name for screen readers: `Button icon label=Add { @plus }`.", el.pos);
    }
    if (name === "Badge") {
      this.badges += 1;
      if (this.badges === 3) this.warn("badge-overuse", "`Badge` is for a status, and rarely: more than two in one block is too many.", el.pos);
    }
    const level = /^H([123])$/.exec(name);
    if (level) {
      const n = Number(level[1]);
      if (this.lastHeading !== 0 && n > this.lastHeading + 1) this.warn("heading-skip", `\`H${n}\` follows \`H${this.lastHeading}\`: never skip a heading level.`, el.pos);
      this.lastHeading = n;
    }
    if (name === "Item") {
      const parents = catalog.Item.parents ?? [];
      if (parent === undefined && !this.insideComp) {
        this.error("item-parent", `\`Item\` only goes inside ${parents.join(", ")}.`, el.pos);
      } else if (parent !== undefined && parent !== MENU_ENTRY && !parents.includes(parent) && !this.comps.has(parent)) {
        this.error("item-parent", `\`Item\` only goes inside ${parents.join(", ")}, not \`${parent}\`.`, el.pos);
      }
      if ((parent === "Tabs" || parent === "Accordion" || parent === "Menu") && !el.attrs.some((a) => a.name === "title")) {
        this.error("missing-attribute", `An \`Item\` of \`${parent}\` needs \`title=…\`.`, el.pos);
      }
    }
    if (isInput(el)) {
      const inputPos = el.pos;
      const resolved = inputName(el, siblings, index);
      if (resolved === undefined) {
        const named = el.attrs.some((a) => a.name === "name");
        if (!named) this.unnamedInputs.push(inputPos);
      } else if (this.inputNames.has(resolved)) {
        this.error("input-name", `Two inputs are named "${resolved}"; a submit sends them by name. Give one \`name=…\`.`, el.pos);
      } else {
        this.inputNames.set(resolved, el.pos);
      }
    }
    if (name === "Image" || name === "File" || name === "ClapboardLink") this.mediaValues(el);
  }

  private insideComp = false;

  /** The values of Image, File and ClapboardLink that are written out. */
  private mediaValues(el: Element): void {
    const literal = (n: string): string | undefined => {
      const a = el.attrs.find((x) => x.name === n);
      return a?.value.kind === "literal" ? String(a.value.raw) : undefined;
    };
    if (el.name === "Image") {
      const src = literal("src");
      const computed = el.attrs.find((x) => x.name === "src" && x.value.kind === "dynamic");
      if (computed?.value.kind === "dynamic" && namesContainerPath(computed.value.expr)) {
        this.error("bad-value", "`Image src` naming a file in your container must be written out (`src=~/checks/w1/01-home.png`), not computed: the file is copied when your turn ends.", el.pos);
      }
      // A container path is copied when the turn ends, in a widget; a Clapboard's own pictures are the only ones a Clapboard may name.
      const container = src !== undefined && isContainerPath(src) && (this.scope === "inline" || isClapboardAsset(src));
      if (src !== undefined && !/^https:\/\//i.test(src) && !container && !(this.scope === "clapboard" && isClapboardAsset(src))) {
        this.error("bad-value", /^http:\/\//i.test(src) ? "`Image` loads https addresses only." : `\`src=${src}\` is not an https address${this.scope === "clapboard" ? " or a file in assets/" : " or a path in your container (`~/…` or absolute)"}.`, el.pos);
      }
    } else if (el.name === "File") {
      const path = literal("path");
      if (el.attrs.some((x) => x.name === "path" && x.value.kind !== "literal")) this.error("bad-value", "`File path` must be written out (`path=~/out.csv`), not computed: the file is copied when your turn ends.", el.pos);
      if (path !== undefined && !/^(~\/|\/)/.test(path)) this.error("bad-value", `\`path=${path}\` must start with \`~/\` or \`/\`: it is a file in your container.`, el.pos);
    } else {
      const to = literal("to");
      if (to !== undefined && !SLUG.test(to)) this.error("bad-value", `\`to=${to}\` is not a Clapboard name (lowercase letters, digits and hyphens).`, el.pos);
    }
  }

  private compUsage(el: Element, comp: CompDecl): void {
    const params = new Map(comp.params.map((p) => [p.name, p]));
    for (const a of el.attrs) {
      if (!params.has(a.name)) {
        const near = closest(a.name, params.keys());
        this.error("unknown-attribute", `\`${el.name}\` has no argument \`${a.name}\`.${near === undefined ? ` It takes: ${[...params.keys()].join(", ") || "nothing"}.` : ` Did you mean \`${near}\`?`}`, a.pos, near);
      }
    }
    for (const p of comp.params) {
      if (!p.optional && !el.attrs.some((a) => a.name === p.name)) this.error("missing-argument", `\`${el.name}\` needs \`${p.name}=…\`.`, el.pos);
    }
  }

  private attrs(el: Element, own: Record<string, import("./catalog/index.js").AttrSpec>): void {
    const known = this.knownAttrs(el.name);
    const seen = new Set<string>();
    for (const a of el.attrs) {
      if (seen.has(a.name)) this.error("duplicate-attribute", `\`${a.name}\` is given twice.`, a.pos);
      seen.add(a.name);
      if (!known.has(a.name)) {
        if (RADIUS_ATTRS.includes(a.name) || a.name.startsWith("rounded")) {
          this.warn("radius-attribute", "There is no radius attribute: corner radii are automatic. Leave it out.", a.pos);
        } else {
          const near = closest(a.name, known);
          this.error("unknown-attribute", `\`${el.name}\` has no attribute \`${a.name}\`.${near === undefined ? "" : ` Did you mean \`${near}\`?`}`, a.pos, near);
        }
        continue;
      }
      const spec = own[a.name] ?? commonAttrs[a.name];
      this.attrValue(el, a, spec);
    }
  }

  private attrValue(el: Element, a: Attr, spec: import("./catalog/index.js").AttrSpec | undefined): void {
    const v = a.value;
    if (spec === undefined) {
      // A variant flag.
      if (v.kind !== "flag") this.error("bad-value", `\`${a.name}\` is a flag: write it with no value.`, a.pos);
      return;
    }
    if (v.kind === "literal" && !v.quoted && (v.value === true || v.value === false) && (spec.kind === "flag" || spec.type === "boolean")) {
      this.warn("explicit-boolean", v.value ? `Write \`${a.name}\` instead of \`${a.name}=true\`.` : `Leave out \`${a.name}=false\`: it is the default.`, a.pos);
      return;
    }
    if (v.kind === "literal" && v.quoted && !/\s/.test(v.raw) && typeof inferLiteral(v.raw) === "string" && v.raw !== "" && a.name !== "hoverStyle" && a.name !== "activeStyle") {
      this.warn("needless-quotes", `The quotes around \`${v.raw}\` are only needed when it holds a space.`, a.pos);
    }
    if (v.kind === "event" && v.quoted && !/\s/.test(v.raw)) this.warn("needless-quotes", `The quotes around \`${v.raw}\` are only needed when it holds a space.`, a.pos);
    switch (spec.kind) {
      case "flag":
        if (v.kind !== "flag") this.error("bad-value", `\`${a.name}\` is a flag: write it with no value.`, a.pos);
        return;
      case "event":
        if (v.kind !== "event") this.error("bad-value", `\`${a.name}\` takes statements: \`${a.name}=count++\`.`, a.pos);
        return;
      case "style": {
        if (v.kind === "dynamic") return;
        if (v.kind !== "style") return this.error("bad-value", `\`${a.name}\` needs a value.`, a.pos);
        const r = parseStyleValue(spec.type, v.parts);
        if (!r.ok) this.error("bad-style", `\`${a.name}=${v.raw}\`: ${r.error}.`, a.pos);
        return;
      }
      case "value":
        break;
    }
    if (a.name === "hoverStyle" || a.name === "activeStyle") {
      if (v.kind !== "literal") return this.error("bad-value", `\`${a.name}\` is a string such as \`${a.name}="bg=primary/10;fg=foreground"\`.`, a.pos);
      const { entries, errors } = parseStyleString(v.raw);
      for (const e of errors) this.error("bad-style", `\`${a.name}\`: ${e}.`, a.pos);
      for (const entry of entries) {
        const s = commonAttrs[entry.name];
        if (s?.kind !== "style") {
          this.error("bad-style", `\`${a.name}\`: \`${entry.name}\` is not a style attribute (use bg, fg, b, p, m, w, h…).`, a.pos);
          continue;
        }
        const r = parseStyleValue(s.type, entry.parts);
        if (!r.ok) this.error("bad-style", `\`${a.name}\`: \`${entry.name}=${entry.parts.join("+")}\`: ${r.error}.`, a.pos);
      }
      return;
    }
    if (v.kind === "flag") {
      if (spec.type !== "boolean") this.error("bad-value", `\`${a.name}\` needs a value: \`${a.name}=…\`.`, a.pos);
      return;
    }
    if (v.kind === "dynamic") return;
    if (v.kind !== "literal") return;
    if (spec.type === "number" && typeof v.value !== "number") this.error("bad-value", `\`${a.name}\` takes a number, not \`${v.raw}\`.`, a.pos);
    else if (spec.type === "boolean" && typeof v.value !== "boolean") this.error("bad-value", `\`${a.name}\` is true or false, not \`${v.raw}\`.`, a.pos);
    else if (spec.type === "data") this.error("bad-value", `\`${a.name}\` takes a list: \`${a.name}=[rows]\`, where rows is defined in the script.`, a.pos);
    else if (spec.values && !spec.values.includes(String(v.raw))) this.error("bad-value", `\`${a.name}=${v.raw}\` is not one of: ${spec.values.join(", ")}.`, a.pos);
    else if (el.name === "Calendar" && (a.name === "value" || a.name === "min" || a.name === "max") && !/^\d{4}-\d{2}-\d{2}$/.test(v.raw)) this.error("bad-value", `\`${a.name}\` is a date as YYYY-MM-DD.`, a.pos);
  }

  private variants(el: Element): void {
    const flags = new Set(el.attrs.filter((a) => a.value.kind === "flag" || (a.value.kind === "literal" && a.value.value === true)).map((a) => a.name));
    for (const group of variantGroupsOf(el.name)) {
      const given = group.filter((g) => flags.has(g));
      if (given.length > 1) this.error("variant-conflict", `\`${el.name} ${given.join(" ")}\`: ${given.join(" and ")} are variants of one thing. Use one of: ${group.join(", ")}.`, el.pos);
    }
  }

  private required(el: Element): void {
    for (const [name, spec] of Object.entries(catalog[el.name]?.attrs ?? {})) {
      if (spec.required && !el.attrs.some((a) => a.name === name)) this.error("missing-attribute", `\`${el.name}\` needs \`${name}=…\`.`, el.pos);
    }
  }

  private childrenRule(el: Element): void {
    const rule = catalog[el.name]?.children;
    if (rule === "none" && el.children.length > 0) {
      this.error("no-children", `\`${el.name}\` takes no children; its attributes say everything.`, el.pos);
    } else if (rule === "items") {
      const bad = (c: Child): Pos | undefined => {
        if (c.kind === "Text") return c.value.trim() === "" ? undefined : c.pos;
        if (c.kind === "Element") return c.name === "Item" || this.comps.has(c.name) ? undefined : c.pos;
        if (c.kind === "For") return c.body.map(bad).find((p) => p !== undefined);
        if (c.kind === "Interp") return undefined;
        return c.pos;
      };
      for (const c of el.children) {
        const at = bad(c);
        if (at) {
          this.error("children-rule", `\`${el.name}\` holds \`Item { … }\`s only.`, at);
          break;
        }
      }
    }
  }
}

/**
 * Checks Claritee source: its syntax first, then every rule of the language. `inline` is a widget in a reply
 * (the base catalog); `clapboard` is a whole page. Errors stop the source being shown; warnings never do.
 */
/** The parent the entries of a menu's `Item` are linted under. */
const MENU_ENTRY = "Menu entry";

export function lint(source: string, scope: Scope): Diagnostic[] {
  const limit = scope === "inline" ? MAX_INLINE_BYTES : MAX_CLAPBOARD_BYTES;
  const bytes = new TextEncoder().encode(source).length;
  if (bytes > limit) {
    return [{ severity: "error", rule: "size-limit", line: 1, column: 1, message: `This is ${Math.ceil(bytes / 1024)} KB; ${scope === "inline" ? "a widget in a reply" : "a Clapboard"} may be at most ${limit / 1024} KB.${scope === "inline" ? " Make it a Clapboard, or shorten it." : ""}` }];
  }
  const { ast, errors } = parse(source);
  const linter = new Linter(scope);
  linter.run(ast, errors.length);
  const all = [...errors, ...linter.diags];
  const order = (d: Diagnostic) => d.line * 100000 + d.column;
  return all.sort((a, b) => order(a) - order(b));
}

export type { Scope };
