import { describe, expect, it } from "vitest";
import { layoutStyle, stateStyle, styleOf, styleToCss } from "../components/claritee/attrs";
import { safeHref } from "../components/claritee/safe-href";

describe("style attributes", () => {
  it("maps spacing steps to the theme's spacing variable", () => {
    expect(styleOf("px", ["8"])).toEqual({ paddingInline: "calc(var(--spacing) * 8)" });
    expect(styleOf("mt", ["2"])).toEqual({ marginTop: "calc(var(--spacing) * 2)" });
    expect(styleOf("p", ["px"])).toEqual({ padding: "1px" });
  });

  it("maps the space between children (gap, sx, sy) and the stacking order (z)", () => {
    expect(styleOf("gap", ["3"])).toEqual({ gap: "calc(var(--spacing) * 3)" });
    expect(styleOf("sx", ["2"])).toEqual({ columnGap: "calc(var(--spacing) * 2)" });
    expect(styleOf("sy", ["2"])).toEqual({ rowGap: "calc(var(--spacing) * 2)" });
    expect(styleOf("z", ["2"])).toEqual({ zIndex: 2 });
    expect(styleOf("z", ["-10"])).toEqual({ zIndex: -10 });
    expect(styleOf("z", ["51"])).toEqual({});
    expect(styleOf("z", ["1.5"])).toEqual({});
    expect(styleOf("z", ["999999"])).toEqual({});
  });

  it("maps colours to theme tokens, Tailwind variables and opacity mixes", () => {
    expect(styleOf("bg", ["primary"])).toEqual({ backgroundColor: "var(--primary)" });
    expect(styleOf("fg", ["red-600"])).toEqual({ color: "var(--color-red-600)" });
    expect(styleOf("bg", ["blue-700/60"])).toEqual({ backgroundColor: "color-mix(in oklab, var(--color-blue-700) 60%, transparent)" });
  });

  it("maps borders: a width and a colour, either alone", () => {
    expect(styleOf("b", ["2", "red-700"])).toEqual({ borderStyle: "solid", borderWidth: "2px", borderColor: "var(--color-red-700)" });
    expect(styleOf("bt", ["primary"])).toEqual({ borderTopStyle: "solid", borderTopWidth: "1px", borderTopColor: "var(--primary)" });
  });

  it("maps sizes", () => {
    expect(styleOf("w", ["full"])).toEqual({ width: "100%" });
    expect(styleOf("w", ["1/2"])).toEqual({ width: "50%" });
    expect(styleOf("max-w", ["md"])).toEqual({ maxWidth: "var(--container-md)" });
    expect(styleOf("h", ["screen"])).toEqual({ height: "100vh" });
  });

  it("never lets a value that is not in the grammar reach a stylesheet", () => {
    expect(styleOf("bg", ["red; background:url(//evil)"])).toEqual({});
    expect(styleOf("bg", ["var(--x)"])).toEqual({});
    expect(styleOf("px", ["1px; x:y"])).toEqual({});
    expect(styleOf("w", ["calc(1px+2px)"])).toEqual({});
    expect(stateStyle("bg=primary;color=red;background=url(x);fg=}</style><script>")).toEqual({ backgroundColor: "var(--primary)" });
  });
});

describe("layout and states", () => {
  it("turns flags into flex and grid", () => {
    expect(layoutStyle(new Set(["row", "justify-between", "items-center", "wrap"]), {})).toMatchObject({ display: "flex", flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap" });
    expect(layoutStyle(new Set(), { "grid-cols": 3 })).toMatchObject({ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))" });
    expect(layoutStyle(new Set(), { "grid-cols": 9999 })).toEqual({});
  });

  it("writes hover rules with !important and no characters that could end the rule", () => {
    expect(styleToCss({ backgroundColor: "var(--primary)" })).toBe("background-color:var(--primary) !important");
    expect(styleToCss({ color: "red;}body{x:y" })).not.toMatch(/[{}]/);
  });
});

describe("links", () => {
  it("opens only https, http, mailto and Clapboard addresses", () => {
    expect(safeHref("https://example.com")).toBe("https://example.com");
    expect(safeHref("mailto:a@b.c")).toBe("mailto:a@b.c");
    expect(safeHref("/c/Truecast/tracker")).toBe("/c/Truecast/tracker");
    expect(safeHref("javascript:alert(1)")).toBeUndefined();
    expect(safeHref("data:text/html,x")).toBeUndefined();
    expect(safeHref("//evil.example")).toBeUndefined();
  });
});
