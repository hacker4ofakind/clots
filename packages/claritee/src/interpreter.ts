import type { CompDecl, Element, Expr, Pos, Program, Statement } from "./ast";
import { ALLOWED_METHODS, FORBIDDEN_MEMBERS, FORBIDDEN_NAMES, MATH_FUNCTIONS, MAX_ARRAY, MAX_CALL_DEPTH, MAX_STEPS, MAX_STRING_LENGTH } from "./stdlib";

/**
 * The script part, run by walking the tree. There is no `eval` and no `Function`: an expression can only do what
 * a node below does, to values this file created (numbers, strings, arrays, plain objects, dates, its own
 * closures), through the standard library of `stdlib.ts`.
 */

export class StepLimitError extends Error {
  constructor() {
    super(`This did more than ${MAX_STEPS} steps in one render.`);
  }
}

export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly pos?: Pos,
  ) {
    super(message);
  }
}

/** A variable. `reactful` and `stored` are what the UI follows; `stored` is also kept by the daemon. */
export interface Cell {
  name: string;
  kind: "reactful" | "stored" | "const" | "plain";
  value: unknown;
  /** The JSON last handed to `onStored`, to tell a change from a write of the same value. */
  saved?: string;
}

export class Scope {
  readonly vars = new Map<string, Cell>();
  constructor(readonly parent?: Scope) {}

  find(name: string): Cell | undefined {
    for (let s: Scope | undefined = this; s; s = s.parent) {
      const cell = s.vars.get(name);
      if (cell) return cell;
    }
    return undefined;
  }

  declare(name: string, value: unknown, kind: Cell["kind"] = "plain"): Cell {
    const cell: Cell = { name, kind, value };
    this.vars.set(name, cell);
    return cell;
  }
}

/** A function the script defined, with the scope it was defined in. */
export class Closure {
  constructor(
    readonly params: string[],
    readonly run: (args: unknown[]) => unknown,
  ) {}
}

/** Markup that an expression produced (`done ? Badge { Done } : …`): the renderer draws it in the scope it was written in. */
export class MarkupValue {
  constructor(
    readonly element: Element,
    readonly scope: Scope,
  ) {}
}

class MathLib {}
const MATH = new MathLib();

export interface RuntimeOptions {
  /** Values the daemon kept for `stored` variables, by name. They replace the initial value. */
  stored?: Record<string, unknown>;
  /** Values of `reactful` variables carried over from the version before, by name. */
  carry?: Record<string, unknown>;
  /** Called when a `stored` variable's value changed (after a handler ran). */
  onStored?: (name: string, value: unknown) => void;
  now?: () => Date;
  /** What `toast("…")` does. */
  toast?: (message: string) => void;
  /** Called for an error in the script part at the top level. */
  onError?: (error: RuntimeError) => void;
}

export interface Runtime {
  evaluate(expr: Expr, scope: Scope): unknown;
  run(statements: Statement[], scope: Scope): void;
  /** The top-level variables. */
  vars: Map<string, Cell>;
  globals: Scope;
  subscribe(fn: () => void): () => void;
  /** Goes up whenever a handler changed a `reactful` or `stored` variable: the snapshot of a store. */
  readonly version: number;
  components: Map<string, CompDecl>;
  /** The scope a component's markup is drawn in: its arguments, `null` for an optional one that is absent. */
  componentScope(decl: CompDecl, args: Record<string, unknown>): Scope;
  /** Starts a render's step count again. */
  resetSteps(): void;
  /** What the top-level script did wrong. */
  errors: RuntimeError[];
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const isCallable = (v: unknown): v is Closure => v instanceof Closure;
const has = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** `format(date, "D MMM")`: YYYY YY MMMM MMM MM M DD D dddd ddd HH H hh h mm ss A a, and `[text]` kept as written. */
export function formatDate(d: Date, pattern: string): string {
  return pattern.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|ss|A|a/g, (token, literal?: string) => {
    if (literal !== undefined) return literal;
    switch (token) {
      case "YYYY": return String(d.getFullYear());
      case "YY": return pad(d.getFullYear() % 100);
      case "MMMM": return MONTHS[d.getMonth()];
      case "MMM": return MONTHS[d.getMonth()].slice(0, 3);
      case "MM": return pad(d.getMonth() + 1);
      case "M": return String(d.getMonth() + 1);
      case "DD": return pad(d.getDate());
      case "D": return String(d.getDate());
      case "dddd": return DAYS[d.getDay()];
      case "ddd": return DAYS[d.getDay()].slice(0, 3);
      case "HH": return pad(d.getHours());
      case "H": return String(d.getHours());
      case "hh": return pad(d.getHours() % 12 || 12);
      case "h": return String(d.getHours() % 12 || 12);
      case "mm": return pad(d.getMinutes());
      case "ss": return pad(d.getSeconds());
      case "A": return d.getHours() < 12 ? "AM" : "PM";
      default: return d.getHours() < 12 ? "am" : "pm";
    }
  });
}

/** `date(x)`: a date from a date, a timestamp, or text. `YYYY-MM-DD` is a local calendar date, never UTC. */
function toDate(v: unknown): Date {
  if (v instanceof Date) return new Date(v.getTime());
  if (typeof v === "number") return new Date(v);
  if (typeof v === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(v);
    if (!Number.isNaN(d.getTime())) return d;
  }
  throw new RuntimeError(`date() cannot read ${typeof v === "string" ? `"${v.slice(0, 30)}"` : String(v)} as a date.`);
}

export function createRuntime(program: Program, o: RuntimeOptions = {}): Runtime {
  const globals = new Scope();
  const components = new Map<string, CompDecl>();
  const errors: RuntimeError[] = [];
  const subscribers = new Set<() => void>();
  const now = o.now ?? (() => new Date());
  let steps = 0;
  let depth = 0;
  let version = 0;
  let runDepth = 0;
  let dirty = false;

  const tick = () => {
    steps += 1;
    if (steps > MAX_STEPS) throw new StepLimitError();
  };
  const fail = (message: string, pos?: Pos): never => {
    throw new RuntimeError(message, pos);
  };

  const limitValue = <T>(v: T, pos?: Pos): T => {
    if (typeof v === "string" && v.length > MAX_STRING_LENGTH) fail("A string grew past 64 KB.", pos);
    if (Array.isArray(v) && v.length > MAX_ARRAY) fail(`A list grew past ${MAX_ARRAY} items.`, pos);
    return v;
  };

  const callFunction = (f: unknown, args: unknown[], pos?: Pos): unknown => {
    if (!isCallable(f)) return fail("That is not a function.", pos);
    depth += 1;
    try {
      if (depth > MAX_CALL_DEPTH) fail("Functions called each other more than 256 levels deep.", pos);
      return f.run(args);
    } finally {
      depth -= 1;
    }
  };

  /** A function the script defined, as one JavaScript can call (for `map` and the like). */
  const native = (f: unknown, pos?: Pos) => {
    if (!isCallable(f)) fail("Expected a function.", pos);
    return (...args: unknown[]) => callFunction(f, args, pos);
  };

  const readMember = (obj: unknown, key: string | number, pos?: Pos): unknown => {
    tick();
    if (typeof key === "string" && FORBIDDEN_MEMBERS.has(key)) fail(`\`${key}\` is not available.`, pos);
    if (obj === null || obj === undefined) return fail(`Cannot read \`${String(key)}\` of ${String(obj)}.`, pos);
    if (typeof obj === "string") {
      if (key === "length") return obj.length;
      if (typeof key === "number") return obj[key];
      return fail(`A string has no \`${key}\`.`, pos);
    }
    if (Array.isArray(obj)) {
      if (key === "length") return obj.length;
      if (typeof key === "number") return obj[key];
      return fail(`A list has no \`${key}\`.`, pos);
    }
    if (isPlain(obj)) return has(obj, String(key)) ? obj[String(key)] : undefined;
    return fail(`Cannot read \`${String(key)}\` of that.`, pos);
  };

  const writeMember = (obj: unknown, key: string | number, value: unknown, pos?: Pos): void => {
    if (typeof key === "string" && FORBIDDEN_MEMBERS.has(key)) fail(`\`${key}\` is not available.`, pos);
    if (Array.isArray(obj)) {
      if (typeof key !== "number" || !Number.isInteger(key) || key < 0 || key >= MAX_ARRAY) fail("A list takes a whole number index.", pos);
      obj[key as number] = value;
    } else if (isPlain(obj)) {
      obj[String(key)] = value;
    } else {
      fail("Only a list or an object can be changed this way.", pos);
    }
    dirty = true;
  };

  const callMethod = (obj: unknown, name: string, args: unknown[], pos?: Pos): unknown => {
    tick();
    if (obj !== MATH && !ALLOWED_METHODS.has(name)) fail(`\`.${name}()\` is not available.`, pos);
    if (obj === MATH) {
      if (!(MATH_FUNCTIONS as readonly string[]).includes(name)) fail(`\`Math.${name}\` is not available.`, pos);
      const nums = args.map((a) => (typeof a === "number" ? a : fail("Math takes numbers.", pos)));
      return (Math as unknown as Record<string, (...a: number[]) => number>)[name](...nums);
    }
    let target: unknown;
    if (typeof obj === "string") target = String.prototype;
    else if (Array.isArray(obj)) target = Array.prototype;
    else if (typeof obj === "number") target = Number.prototype;
    else if (obj instanceof Date) target = Date.prototype;
    else return fail(`\`.${name}()\` does not work on that.`, pos);
    const fn = (target as Record<string, unknown>)[name];
    if (typeof fn !== "function") return fail(`\`.${name}()\` does not work on that.`, pos);
    if (name === "repeat") {
      const n = args[0];
      if (typeof obj !== "string" || typeof n !== "number" || n < 0 || obj.length * n > MAX_STRING_LENGTH) fail("repeat would make a string longer than 64 KB.", pos);
    }
    if ((name === "padStart" || name === "padEnd") && (typeof args[0] !== "number" || args[0] > MAX_STRING_LENGTH)) fail("The padding is too long.", pos);
    const passed = args.map((a) => {
      if (isCallable(a)) return native(a, pos);
      if (a !== null && typeof a === "object" && !Array.isArray(a) && !isPlain(a)) return fail("That cannot be passed on.", pos);
      return a;
    });
    let result: unknown;
    try {
      result = Reflect.apply(fn, obj, passed);
    } catch (error) {
      if (error instanceof RuntimeError || error instanceof StepLimitError) throw error;
      return fail(error instanceof Error ? error.message : "That did not work.", pos);
    }
    return limitValue(result, pos);
  };

  const truthy = (v: unknown): boolean => !!v;

  const binary = (op: string, a: unknown, b: unknown, pos?: Pos): unknown => {
    switch (op) {
      case "+": {
        const r = (a as never) + (b as never);
        return limitValue(r, pos);
      }
      case "-": return (a as number) - (b as number);
      case "*": return (a as number) * (b as number);
      case "/": return (a as number) / (b as number);
      case "%": return (a as number) % (b as number);
      case "==": return a == b; // eslint-disable-line eqeqeq
      case "!=": return a != b; // eslint-disable-line eqeqeq
      case "===": return a === b;
      case "!==": return a !== b;
      case "<": return (a as number) < (b as number);
      case ">": return (a as number) > (b as number);
      case "<=": return (a as number) <= (b as number);
      case ">=": return (a as number) >= (b as number);
      default: return fail(`The operator \`${op}\` is not available.`, pos);
    }
  };

  function evaluate(e: Expr, scope: Scope): unknown {
    tick();
    switch (e.kind) {
      case "Literal":
        return e.value;
      case "Ident": {
        const cell = scope.find(e.name);
        if (cell) return cell.value;
        if (e.name === "Math") return MATH;
        if (FORBIDDEN_NAMES.has(e.name)) return fail(`\`${e.name}\` does not exist in Claritee.`, e.pos);
        return fail(`\`${e.name}\` is not defined.`, e.pos);
      }
      case "Member":
        return readMember(evaluate(e.object, scope), e.property, e.pos);
      case "Index": {
        const obj = evaluate(e.object, scope);
        const idx = evaluate(e.index, scope);
        if (typeof idx !== "number" && typeof idx !== "string") fail("An index is a number or text.", e.pos);
        return readMember(obj, idx as string | number, e.pos);
      }
      case "Call":
        return call(e, scope);
      case "Unary": {
        const v = evaluate(e.arg, scope);
        return e.op === "!" ? !truthy(v) : e.op === "-" ? -(v as number) : +(v as number);
      }
      case "Binary": {
        if (e.op === "&&") {
          const l = evaluate(e.left, scope);
          return truthy(l) ? evaluate(e.right, scope) : l;
        }
        if (e.op === "||") {
          const l = evaluate(e.left, scope);
          return truthy(l) ? l : evaluate(e.right, scope);
        }
        if (e.op === "??") {
          const l = evaluate(e.left, scope);
          return l === null || l === undefined ? evaluate(e.right, scope) : l;
        }
        return binary(e.op, evaluate(e.left, scope), evaluate(e.right, scope), e.pos);
      }
      case "Ternary":
        return truthy(evaluate(e.test, scope)) ? evaluate(e.then, scope) : evaluate(e.otherwise, scope);
      case "Update": {
        const before = evaluate(e.target, scope) as number;
        const after = e.op === "++" ? before + 1 : before - 1;
        assign(e.target, after, scope);
        return e.prefix ? after : before;
      }
      case "Array": {
        const out: unknown[] = [];
        for (const item of e.items) out.push(evaluate(item, scope));
        return limitValue(out, e.pos);
      }
      case "Object": {
        const out: Record<string, unknown> = {};
        for (const p of e.props) {
          if (FORBIDDEN_MEMBERS.has(p.key)) fail(`\`${p.key}\` is not available.`, e.pos);
          out[p.key] = evaluate(p.value, scope);
        }
        return out;
      }
      case "Lambda":
        return new Closure(e.params, (args) => {
          const inner = new Scope(scope);
          e.params.forEach((p, i) => inner.declare(p, args[i]));
          return evaluate(e.body, inner);
        });
      case "Element":
        return new MarkupValue(e, scope);
    }
  }

  function call(e: Extract<Expr, { kind: "Call" }>, scope: Scope): unknown {
    const callee = e.callee;
    if (callee.kind === "Member") {
      const obj = evaluate(callee.object, scope);
      const args = e.args.map((a) => evaluate(a, scope));
      if (FORBIDDEN_MEMBERS.has(callee.property)) return fail(`\`${callee.property}\` is not available.`, callee.pos);
      // A function stored in an object field is called as a function.
      if (isPlain(obj) && has(obj, callee.property) && isCallable(obj[callee.property])) return callFunction(obj[callee.property], args, e.pos);
      return callMethod(obj, callee.property, args, callee.pos);
    }
    if (callee.kind === "Ident" && !scope.find(callee.name)) {
      const args = e.args.map((a) => evaluate(a, scope));
      switch (callee.name) {
        case "len": {
          const v = args[0];
          if (typeof v === "string" || Array.isArray(v)) return v.length;
          if (isPlain(v)) return Object.keys(v).length;
          return fail("len() takes text, a list or an object.", e.pos);
        }
        case "now":
          return now();
        case "date":
          return toDate(args[0]);
        case "format": {
          const d = toDate(args[0]);
          if (typeof args[1] !== "string") fail('format() takes a date and a pattern such as "D MMM".', e.pos);
          return formatDate(d, args[1] as string);
        }
        case "toast":
          if (!o.toast) return fail("toast() works only in a Clapboard.", e.pos);
          o.toast(String(args[0] ?? ""));
          return undefined;
        case "reactful":
        case "stored":
          return fail(`\`${callee.name}(…)\` only works as \`name = ${callee.name}(initial);\` at the top of the block.`, e.pos);
        default:
          if (FORBIDDEN_NAMES.has(callee.name)) return fail(`\`${callee.name}\` does not exist in Claritee.`, e.pos);
          return fail(`\`${callee.name}\` is not defined.`, e.pos);
      }
    }
    const f = evaluate(callee, scope);
    return callFunction(f, e.args.map((a) => evaluate(a, scope)), e.pos);
  }

  function assign(target: Expr, value: unknown, scope: Scope): void {
    if (target.kind === "Ident") {
      const cell = scope.find(target.name);
      if (!cell) {
        if (FORBIDDEN_NAMES.has(target.name)) fail(`\`${target.name}\` does not exist in Claritee.`, target.pos);
        scope.declare(target.name, value);
        return;
      }
      if (cell.kind === "const") fail(`\`${target.name}\` is a constant.`, target.pos);
      cell.value = limitValue(value, target.pos);
      if (cell.kind === "reactful" || cell.kind === "stored") dirty = true;
    } else if (target.kind === "Member") {
      writeMember(evaluate(target.object, scope), target.property, value, target.pos);
    } else if (target.kind === "Index") {
      const key = evaluate(target.index, scope);
      if (typeof key !== "number" && typeof key !== "string") fail("An index is a number or text.", target.pos);
      writeMember(evaluate(target.object, scope), key as string | number, value, target.pos);
    }
  }

  function exec(s: Statement, scope: Scope): unknown {
    tick();
    switch (s.kind) {
      case "ConstDecl":
        scope.declare(s.name, evaluate(s.value, scope), "const");
        return undefined;
      case "Assign": {
        const v = s.value;
        // `name = reactful(initial);` and `stored(initial)`, at the top of the block.
        if (scope === globals && s.op === "=" && s.target.kind === "Ident" && v.kind === "Call" && v.callee.kind === "Ident" && (v.callee.name === "reactful" || v.callee.name === "stored")) {
          const kind = v.callee.name;
          const name = s.target.name;
          let value = v.args.length > 0 ? evaluate(v.args[0], scope) : null;
          if (kind === "stored" && o.stored && has(o.stored, name)) value = o.stored[name];
          // What the runtime before held is newer than what the daemon kept (a save can lag a moment), so it wins; the daemon's value stays the "saved" one.
          const saved = JSON.stringify(value) ?? "null";
          if (o.carry && has(o.carry, name)) value = o.carry[name];
          const cell = scope.declare(name, value, kind);
          if (kind === "stored") cell.saved = saved;
          return undefined;
        }
        if (s.op === "=") {
          assign(s.target, evaluate(s.value, scope), scope);
        } else {
          const op = s.op.slice(0, -1);
          assign(s.target, binary(op, evaluate(s.target, scope), evaluate(s.value, scope), s.pos), scope);
        }
        return undefined;
      }
      case "ExprStmt":
        return evaluate(s.expr, scope);
      case "FnDecl": {
        const closure = new Closure(s.params, (args) => {
          const inner = new Scope(scope);
          s.params.forEach((p, i) => inner.declare(p, args[i]));
          let result: unknown;
          for (const stmt of s.body) {
            const r = exec(stmt, inner);
            if (stmt.kind === "ExprStmt" && stmt.result) result = r;
          }
          return result;
        });
        scope.declare(s.name, closure, "const");
        return undefined;
      }
      case "CompDecl":
        components.set(s.name, s);
        return undefined;
      case "ForStmt": {
        const list = evaluate(s.iterable, scope);
        if (!Array.isArray(list)) return fail("`for` goes over a list.", s.pos);
        for (let i = 0; i < list.length; i += 1) {
          tick();
          const inner = new Scope(scope);
          inner.declare(s.item, list[i]);
          if (s.index) inner.declare(s.index, i);
          for (const stmt of s.body) exec(stmt, inner);
        }
        return undefined;
      }
    }
  }

  const flushStored = () => {
    for (const cell of globals.vars.values()) {
      if (cell.kind !== "stored") continue;
      const json = JSON.stringify(cell.value) ?? "null";
      if (json !== cell.saved) {
        cell.saved = json;
        o.onStored?.(cell.name, cell.value);
      }
    }
  };

  const notify = () => {
    version += 1;
    for (const fn of [...subscribers]) fn();
  };

  const runtime: Runtime = {
    evaluate,
    run(statements, scope) {
      if (runDepth === 0) {
        steps = 0;
        dirty = false;
      }
      runDepth += 1;
      try {
        for (const s of statements) exec(s, scope);
      } finally {
        runDepth -= 1;
        if (runDepth === 0 && dirty) {
          dirty = false;
          flushStored();
          notify();
        }
      }
    },
    vars: globals.vars,
    globals,
    subscribe(fn) {
      subscribers.add(fn);
      return () => void subscribers.delete(fn);
    },
    get version() {
      return version;
    },
    components,
    componentScope(decl, args) {
      const scope = new Scope(globals);
      for (const p of decl.params) scope.declare(p.name, has(args, p.name) ? args[p.name] : null);
      return scope;
    },
    resetSteps() {
      steps = 0;
    },
    errors,
  };

  // Components are known before the script that runs first uses them.
  for (const item of program.body) if (item.kind === "CompDecl") components.set(item.name, item);
  for (const item of program.body) {
    if (item.kind === "Element") continue;
    try {
      exec(item, globals);
    } catch (error) {
      if (error instanceof StepLimitError) throw error;
      if (!(error instanceof RuntimeError)) throw error;
      errors.push(error);
      o.onError?.(error);
    }
  }
  steps = 0;
  return runtime;
}
