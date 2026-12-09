import { describe, expect, it } from "vitest";
import { firstChange, lineDiff } from "@/lib/line-diff";

const text = (lines: ReturnType<typeof lineDiff>) => lines.map((l) => `${{ same: " ", removed: "-", added: "+" }[l.kind]}${l.text}`);

describe("lineDiff", () => {
  it("keeps every line when the texts match", () => {
    expect(text(lineDiff("a\nb", "a\nb"))).toEqual([" a", " b"]);
  });

  it("marks a changed line as removed, then added, between the lines around it", () => {
    expect(text(lineDiff('{\n  "on": false,\n  "n": 1\n}', '{\n  "on": true,\n  "n": 1\n}'))).toEqual([" {", '-  "on": false,', '+  "on": true,', '   "n": 1', " }"]);
  });

  it("marks lines only the new text has as added, and lines only the old text has as removed", () => {
    expect(text(lineDiff("a\nc", "a\nb\nc"))).toEqual([" a", "+b", " c"]);
    expect(text(lineDiff("a\nb\nc", "a\nc"))).toEqual([" a", "-b", " c"]);
  });

  it("finds the common lines between two changes", () => {
    expect(text(lineDiff("1\nkeep\n2", "x\nkeep\ny"))).toEqual(["-1", "+x", " keep", "-2", "+y"]);
  });

  it("shows a whole replacement as all removed, then all added", () => {
    expect(text(lineDiff("a\nb", "c\nd"))).toEqual(["-a", "-b", "+c", "+d"]);
  });

  it("takes an empty value as one empty line, and does not count line endings", () => {
    expect(text(lineDiff("", "a"))).toEqual(["-", "+a"]);
    expect(text(lineDiff("a\r\nb", "a\nb"))).toEqual([" a", " b"]);
  });

  it("does not build a table for very large texts, and still says what was removed and added", () => {
    const before = Array.from({ length: 2500 }, (_, i) => `old ${i}`).join("\n");
    const after = Array.from({ length: 2500 }, (_, i) => `new ${i}`).join("\n");
    const diff = lineDiff(before, after);
    expect(diff).toHaveLength(5000);
    expect(diff.slice(0, 2500).every((l) => l.kind === "removed")).toBe(true);
    expect(diff.slice(2500).every((l) => l.kind === "added")).toBe(true);
  });
});

describe("firstChange", () => {
  it("is the index of the first changed line, whether it was removed or added", () => {
    expect(firstChange(lineDiff("a\nb\nc\nd", "a\nb\nX\nd"))).toBe(2);
    expect(firstChange(lineDiff("a\nb", "a\nb\nc"))).toBe(2);
  });

  it("is the first of several runs, not a later one", () => {
    expect(firstChange(lineDiff("1\nx\n2\n3\n4\ny\n5", "1\nX\n2\n3\n4\nY\n5"))).toBe(1);
  });

  it("is 0 when the first line changed and -1 when nothing did", () => {
    expect(firstChange(lineDiff("a\nb", "z\nb"))).toBe(0);
    expect(firstChange(lineDiff("a\nb", "a\nb"))).toBe(-1);
  });
});
