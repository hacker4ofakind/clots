import { expect, test } from "@playwright/test";
import { clearAsks, control, expectNoSeriousViolations, gotoLive, openAsk } from "./helpers";

test.beforeEach(async ({ page }) => {
  await clearAsks(page);
});

test("a setting change shows what it is now and what it becomes as one block of coloured diff lines", async ({ page, request }) => {
  await gotoLive(page, "/c/home");
  await openAsk(request, { kind: "config", clot: "home" });
  const card = page.getByRole("region", { name: "Allow Home to change a setting?" });
  await expect(card).toBeVisible();

  const block = card.locator("pre");
  await expect(block).toHaveCount(1);
  await expect(block).toHaveCSS("font-family", /Mono/);
  await expect(card.getByText("Now", { exact: true })).toHaveCount(0);
  await expect(block.locator("del")).toContainText('"on": false');
  await expect(block.locator("ins")).toContainText('"on": true');

  // Removed and added lines have grounds of their own, apart from the lines both share.
  const ground = (selector: string) => block.locator(selector).first().evaluate((el) => getComputedStyle(el).backgroundColor);
  const [removed, added, same] = await Promise.all([ground("del"), ground("ins"), ground('[data-diff-line="same"]')]);
  expect(new Set([removed, added, same]).size).toBe(3);
  expect(same).toBe("rgba(0, 0, 0, 0)");
  await expectNoSeriousViolations(page);

  // Saving still works from the same card.
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("[data-ask-outcome]").last()).toContainText("Saved sources.composio.");
  await control(request, "/timeout", { minutes: 10 });
});

test("a long diff opens scrolled to the first run of changed lines, with the line above it", async ({ page, request }) => {
  const items = (changed: number[]) => Array.from({ length: 80 }, (_, i) => (changed.includes(i) ? `item ${i} changed` : `item ${i}`));
  await gotoLive(page, "/c/home");
  await openAsk(request, { kind: "config", clot: "home", current: items([]), value: items([50, 51, 70]) } as never);
  const card = page.getByRole("region", { name: "Allow Home to change a setting?" });
  const block = card.locator("pre");
  await expect(block.locator("del")).toHaveCount(3);

  // The first run (items 50 and 51) is in view, with the line above it; the run further down is not.
  const view = async (selector: string) => block.evaluate((pre, s) => {
    const box = pre.getBoundingClientRect();
    return [...pre.querySelectorAll(s)].map((el) => { const r = el.getBoundingClientRect(); return r.top >= box.top - 1 && r.bottom <= box.bottom + 1; });
  }, selector);
  expect(await block.evaluate((pre) => pre.scrollTop)).toBeGreaterThan(0);
  const removed = await view("del");
  expect(removed).toEqual([true, true, false]);
  expect((await view('[data-diff-line="same"]')).filter(Boolean).length).toBeGreaterThan(0);
  // The line above the first changed line is the first one in view.
  const top = await block.evaluate((pre) => {
    const box = pre.getBoundingClientRect();
    return [...pre.children].find((el) => el.getBoundingClientRect().top >= box.top - 1)?.textContent;
  });
  expect(top).toContain("item 49");
});

test("a diff that changes at the top stays at the top", async ({ page, request }) => {
  const items = (changed: number[]) => Array.from({ length: 80 }, (_, i) => (changed.includes(i) ? `item ${i} changed` : `item ${i}`));
  await gotoLive(page, "/c/home");
  await openAsk(request, { kind: "config", clot: "home", current: items([]), value: items([0, 70]) } as never);
  const block = page.getByRole("region", { name: "Allow Home to change a setting?" }).locator("pre");
  await expect(block.locator("del")).toHaveCount(2);
  expect(await block.evaluate((pre) => pre.scrollTop)).toBe(0);
});
