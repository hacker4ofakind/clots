import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ClariteeWidget } from "@/components/claritee/widget";
import { imageUrl } from "@/components/claritee/catalog/data";

vi.mock("@/components/clots/use-clapboards", () => ({ useClapboards: () => [], knownTitle: () => undefined }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));

const files = { "~/checks/w1/01-home.png": { id: "f1", name: "01-home.png", size: 1234 } };

function draw(source: string, withFiles: Record<string, { id: string; name: string; size: number }> = files): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <ClariteeWidget source={source} scope="inline" clot="Truecast" files={withFiles} />
    </TooltipProvider>,
  );
}

describe("Image", () => {
  it("picks where to load from: the proxy, a Clapboard's assets, or the copy made of a container path, shown inline", () => {
    expect(imageUrl("https://example.com/a.png", "Truecast", files)).toBe("/api/d/img?url=https%3A%2F%2Fexample.com%2Fa.png");
    expect(imageUrl("~/clapboards/assets/x.png", "Truecast", files)).toBe("/api/d/clapboards/Truecast/assets/x.png");
    expect(imageUrl("~/checks/w1/01-home.png", "Truecast", files)).toBe("/api/d/files/f1?inline=1");
    // A path with no copy, a path of another kind and a relative one load nothing.
    expect(imageUrl("~/checks/w1/other.png", "Truecast", files)).toBeUndefined();
    expect(imageUrl("checks/w1/01-home.png", "Truecast", files)).toBeUndefined();
  });

  it("renders a container path whose copy is made as an inline picture, and one without a copy as the fallback", () => {
    const html = draw("Image src=~/checks/w1/01-home.png { The home page }");
    expect(html).toContain("/api/d/files/f1?inline=1");
    expect(html).toContain('alt="The home page"');
    const missing = draw("Image src=~/checks/w1/01-home.png { The home page }", {});
    expect(missing).not.toContain("<img");
    expect(missing).toContain("The home page");
  });
});
