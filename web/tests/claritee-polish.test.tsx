import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ClariteeWidget } from "@/components/claritee/widget";
import { ClTable } from "@/components/claritee/catalog/table";

vi.mock("@/components/clots/use-clapboards", () => ({ useClapboards: () => [], knownTitle: () => undefined }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));

const draw = (source: string) =>
  renderToStaticMarkup(
    <TooltipProvider>
      <ClariteeWidget source={source} scope="inline" />
    </TooltipProvider>,
  );

describe("Table headings", () => {
  it("shows the column names as written and finds the fields whatever their case", () => {
    const html = renderToStaticMarkup(<ClTable data={[{ pr: 7, title: "Fix the thing", state: "merged" }]} columns={["PR", "Title", "State"]} radius="8px" />);
    expect(html).toContain(">PR<");
    expect(html).toContain(">Title<");
    expect(html).toContain(">State<");
    expect(html).toContain("Fix the thing");
    expect(html).toContain("merged");
  });

  it("shows the field names as they are when columns is left out", () => {
    const html = renderToStaticMarkup(<ClTable data={[{ name: "Pi", price: 80 }]} columns={undefined} radius="8px" />);
    expect(html).toContain(">name<");
    expect(html).toContain(">price<");
  });
});

describe("Tabs", () => {
  it("draws the first tab's content and every trigger", () => {
    const html = draw("Tabs { Item title=One { Text { first } } Item title=Two { Text { second } } }");
    expect(html).toContain('data-cl="Tabs"');
    expect(html).toContain(">One<");
    expect(html).toContain(">Two<");
    expect(html).toContain("first");
  });
});
