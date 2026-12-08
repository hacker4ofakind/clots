import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { attrSpec, catalog, commonAttrs, lint, type AttrSpec } from "@clots/claritee";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ClariteeWidget } from "@/components/claritee/widget";
import { exampleOf } from "@clots/daemon/claritee/examples.js";

vi.mock("@/components/clots/use-clapboards", () => ({ useClapboards: () => [], knownTitle: () => undefined }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));

/**
 * The checker (`packages/claritee`) and the renderer (`apps/web/components/claritee`) read the same catalog, but nothing else tied
 * them together: `gap` passed the checker and crashed the renderer. This draws every component with every attribute it
 * allows, so a value the checker accepts and the renderer cannot draw fails here.
 */
function valueOf(name: string, spec: AttrSpec): string {
  switch (spec.kind) {
    case "flag":
      return "";
    case "event":
      return "=zz=1";
    case "style":
      return `=${({ spacing: "2", size: "full", color: "primary", border: "1+primary", z: "2" } as Record<string, string>)[spec.type ?? "spacing"] ?? "2"}`;
    case "value": {
      if (spec.values?.[0] !== undefined) return `=${spec.values[0]}`;
      if (name === "hoverStyle" || name === "activeStyle") return '="bg=primary/10;px=2;z=3;gap=2"';
      switch (spec.type) {
        case "number":
          return "=2";
        case "boolean":
          return "";
        case "color":
          return "=primary";
        default:
          return "=ok";
      }
    }
  }
}

/** The example with `attr` written onto the first use of the component. */
function variant(component: string, attr: string, spec: AttrSpec): string | undefined {
  const example = exampleOf(component);
  // A Clapboard needs a Title; the script variable is what an event attribute changes.
  const head = catalog[component]!.scope === "clapboard" && !example.includes("Title") ? "Title { Test }\n" : "";
  const base = `${head}zz = reactful(0);\n${example}`;
  const at = new RegExp(`\\b${component}\\b`).exec(base);
  if (!at) return undefined;
  const end = at.index + component.length;
  return `${base.slice(0, end)} ${attr}${valueOf(attr, spec)}${base.slice(end)}`;
}

function draw(source: string, scope: "inline" | "clapboard"): { errors: unknown[]; html: string } {
  const errors: unknown[] = [];
  const html = renderToStaticMarkup(
    <TooltipProvider>
      <ClariteeWidget source={source} scope={scope} onError={(e) => errors.push(e)} />
    </TooltipProvider>,
  );
  return { errors, html };
}

describe("Progress", () => {
  it("is a determinate bar that tells assistive technology its value", () => {
    const { html } = draw("Progress value=40", "inline");
    expect(html).toContain('aria-valuenow="40"');
    expect(html).toContain('data-state="loading"');
    expect(html).not.toContain("indeterminate");
  });
});

describe("the Title of a Clapboard", () => {
  it("is metadata: the page header shows it, so nothing of it is drawn in the body", () => {
    const { errors, html } = draw("Title { Open issues }" + String.fromCharCode(10) + "Text { Seven are open. }", "clapboard");
    expect(errors).toEqual([]);
    expect(html).toContain("Seven are open.");
    expect(html).not.toContain("Open issues");
    expect(html).not.toContain("<h1");
  });
});

describe("the renderer draws everything the checker accepts", () => {
  it("every component's own example", () => {
    for (const [name, spec] of Object.entries(catalog)) {
      const { errors, html } = draw(exampleOf(name), spec.scope === "base" ? "inline" : "clapboard");
      expect({ name, errors: errors.map(String) }).toEqual({ name, errors: [] });
      expect(html, name).not.toContain("data-claritee-error");
    }
  });

  it("every component with every attribute it takes", () => {
    let drawn = 0;
    const skipped: string[] = [];
    for (const [name, spec] of Object.entries(catalog)) {
      const scope = spec.scope === "base" ? "inline" : "clapboard";
      const attrs = new Set([...Object.keys(spec.attrs), ...Object.keys(commonAttrs)]);
      for (const attr of attrs) {
        const source = variant(name, attr, attrSpec(name, attr)!);
        if (source === undefined) continue;
        const found = lint(source, scope).filter((d) => d.severity === "error");
        if (found.length > 0) {
          // The example already has this attribute, or the value this test made up does not suit this component's own attribute.
          if (found[0]!.rule !== "duplicate-attribute") skipped.push(`${name} ${attr}: ${found[0]!.rule}`);
          continue;
        }
        const { errors, html } = draw(source, scope);
        expect({ source, errors: errors.map(String) }).toEqual({ source, errors: [] });
        expect(html, source).not.toContain("data-claritee-error");
        drawn += 1;
      }
    }
    expect(skipped.filter((s) => Object.keys(commonAttrs).includes(s.split(" ")[1]!.replace(":", "")))).toEqual([]);
    expect(drawn).toBeGreaterThan(500);
  });
});
