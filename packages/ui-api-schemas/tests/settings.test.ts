import { describe, expect, it } from "vitest";
import { parseSettingValue, type Setting } from "../src/index.js";

const of = (type: Setting["type"], options?: string[]): Setting => ({ name: "x", label: "X", type, ...(options ? { options } : {}) });
const value = (setting: Setting, raw: unknown) => {
  const got = parseSettingValue(setting, raw);
  return got.ok ? got.value : "refused";
};

describe("parseSettingValue", () => {
  it("trims text and refuses a blank", () => {
    expect(value(of("text"), "  us ")).toBe("us");
    for (const raw of ["", "   ", undefined, 4]) expect(value(of("text"), raw)).toBe("refused");
  });

  it("takes a number from non-blank text that is finite, a whole one for an integer", () => {
    expect(value(of("integer"), " 12 ")).toBe(12);
    expect(value(of("integer"), 12)).toBe(12);
    expect(value(of("number"), "1.5")).toBe(1.5);
    for (const raw of ["", " ", "a", "1.5", "1e30", Number.NaN, true]) expect(value(of("integer"), raw), String(raw)).toBe("refused");
    expect(value(of("number"), "Infinity")).toBe("refused");
  });

  it("splits a list on commas, trimmed, without empty items, and refuses an empty one", () => {
    expect(value(of("text-list"), " signup, purchase ,, ")).toEqual(["signup", "purchase"]);
    expect(value(of("text-list"), ["a ", ""])).toEqual(["a"]);
    expect(value(of("integer-list"), "1, 2")).toEqual([1, 2]);
    expect(value(of("integer-list"), [3])).toEqual([3]);
    for (const raw of ["", " , ", [], undefined]) expect(value(of("text-list"), raw)).toBe("refused");
    expect(value(of("integer-list"), "1, two")).toBe("refused");
    expect(value(of("text-list"), [1])).toBe("refused");
  });

  it("takes one of the choices, and a switch as on or off", () => {
    expect(value(of("choice", ["a", "b"]), "b")).toBe("b");
    expect(value(of("choice", ["a"]), "c")).toBe("refused");
    expect(value(of("switch"), false)).toBe(false);
    expect(value(of("switch"), "true")).toBe("refused");
  });
});
