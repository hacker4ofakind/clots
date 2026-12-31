import { expect, it } from "vitest";
import { usageText } from "@/lib/plan-usage";

it("names each window by its length", () => {
  expect(usageText([])).toBe("");
  expect(usageText([{ minutes: 300, percent: 23.4, resetsAt: 1 }, { minutes: 10_080, percent: 41, resetsAt: 1 }])).toBe("5-hour usage 23%, weekly 41%");
  expect(usageText([{ minutes: 10_080, percent: 12, resetsAt: 1 }])).toBe("weekly usage 12%");
  expect(usageText([{ percent: 12, resetsAt: 1 }])).toBe("Usage 12%");
  expect(usageText([{ minutes: 4320, percent: 5, resetsAt: 1 }])).toBe("3-day usage 5%");
});
