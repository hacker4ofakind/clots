import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SidePaneProvider } from "@/components/clots/side-pane";
import { Markdown, type Widgets } from "@/components/clots/markdown";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));

const fence = (source: string) => `Before.\n\n\`\`\`claritee\n${source}\n\`\`\`\n\nAfter.`;
const widgets = (over: Partial<Widgets> = {}): Widgets => ({ clot: "Truecast", messageId: "m1", blocks: [{ index: 0, status: "ok" }], streaming: false, ...over });
const html = (text: string, w?: Widgets) => renderToStaticMarkup(<SidePaneProvider><Markdown text={text} widgets={w} /></SidePaneProvider>);

describe("a reply's ```claritee fences", () => {
  it("are drawn as widgets only when the daemon passed them", () => {
    const out = html(fence("Text { Hello widget }"), widgets());
    expect(out).toContain("data-claritee");
    expect(out).toContain("Hello widget");
    expect(out).not.toContain("language-claritee");
    expect(out).toContain("Before.");
    expect(out).toContain("After.");
  });

  it("are a skeleton while the reply is streaming, and while the Clot is asked to write them again, never the source", () => {
    for (const w of [widgets({ streaming: true, blocks: undefined }), widgets({ blocks: [{ index: 0, status: "retrying" }] })]) {
      const out = html(fence("Text { secret source }"), w);
      expect(out).toContain("data-widget-skeleton");
      expect(out).not.toContain("secret source");
      expect(out).not.toContain("<pre");
    }
  });

  it("show the placeholder with the source folded when they failed", () => {
    const out = html(fence("Text { broken source }"), widgets({ blocks: [{ index: 0, status: "failed" }] }));
    expect(out).toContain("This widget couldn&#x27;t be shown.");
    expect(out).toContain("<details");
    expect(out).toContain("broken source");
  });

  it("stay code in anything that does not turn widgets on, and when the daemon has no entry for them", () => {
    expect(html(fence("Text { x }"))).toContain("language-claritee");
    expect(html(fence("Text { x }"))).not.toContain("data-claritee");
    expect(html(fence("Text { x }"), widgets({ blocks: undefined }))).toContain("language-claritee");
  });

  it("are told apart by their order, so the second fence takes the second block", () => {
    const text = "```claritee\nText { first }\n```\n\n```ts\nconst a = 1;\n```\n\n```claritee\nText { second }\n```";
    const out = html(text, widgets({ blocks: [{ index: 0, status: "retrying" }, { index: 1, status: "ok" }] }));
    expect(out).toContain("data-widget-skeleton");
    expect(out).toContain("second");
    expect(out).not.toContain(">first<");
    expect(out).toContain("const a = 1;");
  });

  it("never draw claritee-source", () => {
    const out = html("```claritee-source\nText { shown as code }\n```", widgets());
    expect(out).not.toContain("data-claritee");
    expect(out).toContain("Text { shown as code }");
  });
});
