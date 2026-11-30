import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AskImage } from "@/components/clots/ask-card";

describe("the picture on an ask card", () => {
  const html = renderToStaticMarkup(<AskImage image={{ file: "abc-123", alt: 'The page at shop.example with the button "Send" outlined' }} />);

  it("loads the stored file through the files route, with the words for it", () => {
    expect(html).toContain("/api/d/files/abc-123");
    expect(html).toContain("alt=\"The page at shop.example with the button &quot;Send&quot; outlined\"");
    expect(html).toContain("data-ask-image");
  });

  it("keeps a fixed 3 to 2 box so the card does not jump when it loads", () => {
    expect(html).toContain("aspect-3/2");
  });
});
