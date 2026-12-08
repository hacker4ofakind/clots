import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NamedIcon } from "@/components/clots/clot-icon";

describe("NamedIcon", () => {
  it("draws the Clapboard icon of the design system for the name Clapboard, which the trace uses for the Clapboard tools", () => {
    const html = renderToStaticMarkup(<NamedIcon name="Clapboard" size={16} className="shrink-0" />);
    expect(html).toContain('viewBox="0 0 256 256"');
    expect(html).toContain('width="16"');
    expect(html).toContain("rotate(-8 128 128)");
  });
});
