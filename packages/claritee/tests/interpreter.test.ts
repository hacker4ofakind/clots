import { describe, expect, it, vi } from "vitest";
import { createRuntime, lint, parse, RuntimeError, StepLimitError } from "../src/index.js";
import type { Expr, Program, Statement } from "../src/index.js";

/** A runtime for the script of `source`, and a way to evaluate an expression or run handler statements in it. */
function setup(source: string, options: Parameters<typeof createRuntime>[1] = {}) {
  const { ast, errors } = parse(source);
  expect(errors).toEqual([]);
  const runtime = createRuntime(ast as Program, options);
  const statements = (code: string): Statement[] => {
    const r = parse(code);
    expect(r.errors).toEqual([]);
    return r.ast.body as Statement[];
  };
  const evaluate = (code: string): unknown => {
    const stmt = statements(`${code};`)[0] as { expr: Expr };
    return runtime.evaluate(stmt.expr, runtime.globals);
  };
  const run = (code: string) => runtime.run(statements(code), runtime.globals);
  return { runtime, evaluate, run };
}

describe("state", () => {
  it("counter++ in a click handler updates the cell and notifies subscribers once", () => {
    const { runtime, run } = setup("counter = reactful(2);");
    const seen = vi.fn();
    runtime.subscribe(seen);
    const before = runtime.version;
    run("counter++;");
    expect(runtime.vars.get("counter")?.value).toBe(3);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(runtime.version).toBe(before + 1);
    run("counter += 2; counter--;");
    expect(runtime.vars.get("counter")?.value).toBe(4);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("does not notify for a handler that changes nothing the UI follows", () => {
    const { runtime, run } = setup("n = 1;\ncounter = reactful(0);");
    const seen = vi.fn();
    runtime.subscribe(seen);
    run("n = 5;");
    expect(seen).not.toHaveBeenCalled();
  });

  it("replaces a stored initial value with the persisted one, and reports changes", () => {
    const onStored = vi.fn();
    const { runtime, run } = setup("done = stored(false);\nitems = stored([]);", { stored: { done: true }, onStored });
    expect(runtime.vars.get("done")?.value).toBe(true);
    expect(runtime.vars.get("items")?.value).toEqual([]);
    run("done = false;");
    expect(onStored).toHaveBeenCalledWith("done", false);
    run("items = [1, 2];");
    expect(onStored).toHaveBeenCalledWith("items", [1, 2]);
    onStored.mockClear();
    run("done = false;");
    expect(onStored).not.toHaveBeenCalled();
  });

  it("carries a reactful value over from the version before", () => {
    const { runtime } = setup("n = reactful(0);", { carry: { n: 7 } });
    expect(runtime.vars.get("n")?.value).toBe(7);
  });

  it("carries a stored value over from the version before, ahead of the one the daemon kept", () => {
    const { runtime } = setup("n = stored(0);\nm = stored(1);", { carry: { n: 9 }, stored: { n: 4, m: 2 } });
    expect(runtime.vars.get("n")?.value).toBe(9);
    expect(runtime.vars.get("m")?.value).toBe(2);
  });

  it("refuses to assign a constant", () => {
    const { run } = setup("const max = 3;");
    expect(() => run("max = 4;")).toThrow(RuntimeError);
  });
});

describe("functions and components", () => {
  it("returns the last expression, and undefined when it ends in a semicolon", () => {
    const { evaluate } = setup("fn total(a, b) { a + b }\nfn nothing { 1; }\nfn zero { 0 }");
    expect(evaluate("total(2, 3)")).toBe(5);
    expect(evaluate("nothing()")).toBeUndefined();
    expect(evaluate("zero()")).toBe(0);
  });

  it("has no return: it is a parse error", () => {
    expect(parse("fn f { return 1 }").errors[0].rule).toBe("no-return");
    expect(lint("fn f { return 1 }", "inline")[0].rule).toBe("no-return");
  });

  it("defaults an absent optional argument of a component to null", () => {
    const { runtime } = setup("comp Row(name, minutes?) { Text { [name] } }");
    const decl = runtime.components.get("Row")!;
    const scope = runtime.componentScope(decl, { name: "Xero" });
    expect(scope.find("name")?.value).toBe("Xero");
    expect(scope.find("minutes")?.value).toBeNull();
  });

  it("caps recursion", () => {
    const { evaluate } = setup("fn down(n) { down(n + 1) }");
    expect(() => evaluate("down(0)")).toThrow(/256|more than/);
  });
});

describe("operators and the standard library", () => {
  it("does arithmetic, comparison, ternaries and short-circuits", () => {
    const { evaluate } = setup("a = 4;");
    expect(evaluate("a * 2 + 1")).toBe(9);
    expect(evaluate("a > 3 ? 'big' : 'small'")).toBe("big");
    expect(evaluate("null ?? 5")).toBe(5);
    expect(evaluate("0 || 'x'")).toBe("x");
    expect(evaluate("a > 1 && a < 3")).toBe(false);
  });

  it("calls the allowed methods and Math", () => {
    const { evaluate } = setup("xs = [3, 1, 2];");
    expect(evaluate("xs.map(x => x * 2).join('-')")).toBe("6-2-4");
    expect(evaluate("xs.filter(x => x > 1).length")).toBe(2);
    expect(evaluate("xs.toSorted((a, b) => a - b)")).toEqual([1, 2, 3]);
    expect(evaluate("'abc'.toUpperCase()")).toBe("ABC");
    expect(evaluate("Math.max(1, 9, 4)")).toBe(9);
    expect(evaluate("len(xs)")).toBe(3);
    expect(evaluate("(3.14159).toFixed(2)")).toBe("3.14");
  });

  it("formats dates as local calendar dates", () => {
    const { evaluate } = setup("d = date('2026-12-01');", { now: () => new Date(2026, 0, 5, 14, 30) });
    expect(evaluate("format(d, 'D MMM YYYY')")).toBe("1 Dec 2026");
    expect(evaluate("format(d, 'YYYY-MM-DD')")).toBe("2026-12-01");
    expect(evaluate("format(now(), 'dddd, H:mm')")).toBe("Monday, 14:30");
  });

  it("does not mutate what it is given", () => {
    const { evaluate } = setup("xs = [1];");
    expect(() => evaluate("xs.push(2)")).toThrow(RuntimeError);
    expect(() => evaluate("xs.sort()")).toThrow(RuntimeError);
  });

  it("limits string and list growth", () => {
    const { evaluate } = setup("s = 'abcdefghij';");
    expect(() => evaluate("s.repeat(100000)")).toThrow(RuntimeError);
  });
});

describe("no access outside its library", () => {
  it("refuses constructor, this, window, fetch and eval with a runtime error", () => {
    const { evaluate } = setup("x = [1];\no = { a: 1 };");
    for (const code of ["x.constructor", "o.constructor", "o['__proto__']", "this", "window", "fetch('http://x')", "eval('1')", "o.constructor.constructor", "globalThis"]) {
      expect(() => evaluate(code), code).toThrow(RuntimeError);
    }
  });

  it("refuses writes to prototypes", () => {
    const { run } = setup("o = { a: 1 };");
    expect(() => run("o.constructor = 1;")).toThrow(RuntimeError);
    expect(() => run("o['__proto__'] = 1;")).toThrow(RuntimeError);
  });

  it("reads only the fields an object has", () => {
    const { evaluate } = setup("o = { a: 1 };");
    expect(evaluate("o.a")).toBe(1);
    expect(evaluate("o.toString")).toBeUndefined();
    expect(() => evaluate("o.a.b.c")).toThrow(RuntimeError);
  });

  it("reaches no function except the ones the script defined and the library", () => {
    const { evaluate } = setup("o = { a: 1 };");
    expect(() => evaluate("o.hasOwnProperty('a')")).toThrow(RuntimeError);
    expect(() => evaluate("[].map.call(1)")).toThrow(RuntimeError);
  });

  it("toast only where a toast function was given", () => {
    const toast = vi.fn();
    const withToast = setup("", { toast });
    withToast.run('toast("Saved");');
    expect(toast).toHaveBeenCalledWith("Saved");
    expect(() => setup("").run('toast("x");')).toThrow(RuntimeError);
  });

  it("keeps a script error at the top level from stopping the rest", () => {
    const { runtime } = setup("a = nope + 1;\nb = 2;");
    expect(runtime.errors).toHaveLength(1);
    expect(runtime.vars.get("b")?.value).toBe(2);
  });
});

describe("the step cap", () => {
  it("throws StepLimitError for an endless loop over a huge list", () => {
    const { run } = setup("n = reactful(0);");
    expect(() => run('for x in "a".repeat(5000).split("") { n += 1 }')).toThrow(StepLimitError);
  });

  it("gives a render a fresh count when asked", () => {
    const { runtime, evaluate } = setup("xs = [1, 2, 3];");
    for (let i = 0; i < 100; i += 1) {
      runtime.resetSteps();
      evaluate("xs.map(x => x + 1).length");
    }
  });
});
