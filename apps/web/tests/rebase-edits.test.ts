import { describe, expect, it } from "vitest";
import { rebaseEdits } from "@/lib/rebase-edits";

describe("rebaseEdits", () => {
  it("takes the newer copy when nothing was edited", () => {
    expect(rebaseEdits({ a: 1, b: 2 }, { a: 1, b: 2 }, { a: 1, b: 3 })).toEqual({ a: 1, b: 3 });
  });
  it("keeps an edited field and takes the others from the newer copy", () => {
    expect(rebaseEdits({ workers: 4, quiet: 5 }, { workers: 2, quiet: 5 }, { workers: 2, quiet: 9 })).toEqual({ workers: 4, quiet: 9 });
  });
  it("keeps only the edited field inside a nested object", () => {
    const rebased = rebaseEdits({ spend: { weekly: 10, daily: 1 } }, { spend: { weekly: 5, daily: 1 } }, { spend: { weekly: 5, daily: 2 } });
    expect(rebased).toEqual({ spend: { weekly: 10, daily: 2 } });
  });
  it("merges arrays of the same length item by item", () => {
    const rows = (a: number, b: number) => [{ day: "mon", from: a }, { day: "tue", from: b }];
    expect(rebaseEdits(rows(9, 1), rows(8, 1), rows(8, 2))).toEqual(rows(9, 2));
  });
  it("keeps the edited array whole when the lengths differ", () => {
    expect(rebaseEdits({ l: [1, 2, 3] }, { l: [1, 2] }, { l: [1] })).toEqual({ l: [1, 2, 3] });
  });
});
