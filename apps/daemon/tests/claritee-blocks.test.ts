import { describe, expect, it } from "vitest";
import { demoteFences, fenceText, findFences, replaceFence } from "@clots/claritee";
import { createChecker } from "../src/claritee/check.js";
import { inlineLint } from "../src/claritee/lint-pool.js";
import { postedRows, rewriteReason } from "../src/claritee/lint-turn.js";

describe("finding ```claritee fences", () => {
  it("finds a fence, its source, and the line it starts on", () => {
    const text = "Here:\n\n```claritee\nCard { Text { hi } }\n```\n\nDone.";
    const [f] = findFences(text);
    expect(f).toMatchObject({ index: 0, source: "Card { Text { hi } }", startLine: 4, closed: true });
    expect(fenceText(text, f)).toBe("```claritee\nCard { Text { hi } }\n```");
  });

  it("counts only claritee fences, in order, and skips claritee-source and other languages", () => {
    const text = ["```js\nconst a = '```claritee';\n```", "```claritee-source\nCard { }\n```", "```claritee\nA\n```", "text", "~~~claritee\nB\n~~~", "````claritee\nC\n```\nD\n````"].join("\n");
    expect(findFences(text).map((f) => [f.index, f.source])).toEqual([[0, "A"], [1, "B"], [2, "C\n```\nD"]]);
  });

  it("marks a fence that never closes", () => {
    const [f] = findFences("Intro\n```claritee\nCard {\n  Text { hi }");
    expect(f).toMatchObject({ closed: false, source: "Card {\n  Text { hi }" });
  });

  it("does not take an indented block, a fence in a longer line or an empty fence for a widget", () => {
    expect(findFences("    ```claritee\nA\n    ```")).toEqual([]);
    expect(findFences("see ```claritee\nA\n```")).toEqual([]);
    expect(findFences("```claritee\n```")[0]).toMatchObject({ source: "", closed: true });
  });

  it("puts a corrected fence where the old one was, and leaves the text around it", () => {
    const text = "Before.\n```claritee\nBroken {\n```\nAfter.";
    const [f] = findFences(text);
    expect(replaceFence(text, f, "```claritee\nText { fixed }\n```")).toBe("Before.\n```claritee\nText { fixed }\n```\nAfter.");
  });

  it("turns widgets into source for a worker's report", () => {
    expect(demoteFences("a\n```claritee\nText { x }\n```\nb\n```claritee\nText { y }\n```")).toBe("a\n```claritee-source\nText { x }\n```\nb\n```claritee-source\nText { y }\n```");
    expect(demoteFences("no widget\n```ts\nx\n```")).toBe("no widget\n```ts\nx\n```");
  });
});

describe("checking a text's widgets", () => {
  const check = createChecker(inlineLint);

  it("passes a good block, with its warnings apart from its errors", async () => {
    const [ok, warn, bad] = await check("```claritee\nText { hi }\n```\n```claritee\nCard flat=true { Text { x } }\n```\n```claritee\nButton primary ghost { Go }\n```");
    expect(ok).toMatchObject({ errors: [], warnings: [] });
    expect(warn.errors).toEqual([]);
    expect(warn.warnings.map((w) => w.rule)).toEqual(["explicit-boolean"]);
    expect(bad.errors.map((e) => e.rule)).toEqual(["variant-conflict"]);
  });

  it("makes a fence that never closes an error, and finds the files a widget names", async () => {
    const [open] = await check("```claritee\nText { hi }");
    expect(open.errors.map((e) => e.rule)).toEqual(["unclosed-fence"]);
    const [files] = await check("```claritee\nFile path=~/a.csv\nFile path=~/a.csv\nFile path=/tmp/b.pdf\n```");
    expect(files.filePaths).toEqual(["~/a.csv", "/tmp/b.pdf"]);
  });

  it("finds the container paths an Image names, leaving a Clapboard's own pictures and web addresses to their routes", async () => {
    const [b] = await check("```claritee\nImage src=~/checks/w1/01-home.png\nImage src=~/checks/w1/01-home.png\nImage src=/tmp/b.webp\nImage src=~/clapboards/assets/x.png\nImage src=https://example.com/a.png\nFile path=~/a.csv\n```");
    expect(b.errors).toEqual([]);
    expect(b.imagePaths).toEqual(["~/checks/w1/01-home.png", "/tmp/b.webp"]);
    expect(b.filePaths).toEqual(["~/a.csv"]);
    expect(postedRows([b])[0].status).toBe("retrying");
    const [web] = await check("```claritee\nImage src=https://example.com/a.png\n```");
    expect(postedRows([web])[0].status).toBe("ok");
  });

  it("shows a block as ok only when it has no errors and no file still to copy", async () => {
    const blocks = await check("```claritee\nText { hi }\n```\n```claritee\nFile path=~/a.csv\n```\n```claritee\nButton primary ghost { Go }\n```");
    expect(postedRows(blocks).map((r) => r.status)).toEqual(["ok", "retrying", "retrying"]);
  });

  it("asks for the corrected blocks with their errors and line numbers", () => {
    const reason = rewriteReason([{ number: 1, errors: [{ severity: "error", rule: "variant-conflict", line: 3, column: 5, message: "`Button primary ghost`: one of them." }] }]);
    expect(reason).toContain("Block 1:");
    expect(reason).toContain("line 3, column 5");
    expect(reason).toContain("variant-conflict");
    expect(reason).toMatch(/only the corrected/);
  });
});
