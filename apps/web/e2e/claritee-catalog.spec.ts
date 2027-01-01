import { expect, test, type Page } from "@playwright/test";
import { expectNoSeriousViolations } from "./helpers";

const SAMPLES = [
  "card", "headings", "counter", "buttons", "inputs", "form", "radii", "colours", "tabs", "display", "code", "table", "files", "single_file", "loops", "errors", "clapboard", "clapboard_parts",
];
// Charts animate in and the image loads from the network: they are checked for being there, not pixel by pixel.
const LIVE = ["charts", "image"];

const open = async (page: Page, query: string) => {
  await page.goto(`/e2e/claritee?${query}`);
  await page.waitForSelector("[data-sample]");
};
const custom = (source: string, scope = "inline") => `source=${encodeURIComponent(source)}&scope=${scope}`;

for (const theme of ["light", "dark"] as const) {
  for (const width of [390, 1280]) {
    test(`every component is drawn the same as the approved baseline, ${theme}, ${width}px`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.setViewportSize({ width, height: 900 });
      // The day the baselines were approved: the calendar shows today's month, and some months take a row more.
      await page.clock.setFixedTime(new Date(2026, 10, 29, 12));
      for (const id of SAMPLES) {
        await open(page, `sample=${id}`);
        const section = page.locator(`[data-sample="${id}"]`);
        await expect(section).toBeVisible();
        // The highlighter loads on its own; wait for it so the baseline is the highlighted block.
        if (id === "code") await expect(section.locator(".shiki").first()).toBeVisible();
        await expect(section).toHaveScreenshot(`${id}-${theme}-${width}.png`, { animations: "disabled", maxDiffPixelRatio: 0.02 });
      }
    });
  }
}

for (const id of LIVE) {
  test(`${id} is drawn, and fits a phone`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await open(page, `sample=${id}`);
    const section = page.locator(`[data-sample="${id}"]`);
    if (id === "charts") await expect(section.locator("canvas")).toHaveCount(5);
    else await expect(section.locator("[data-cl=Image]")).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
}

test("a click handler changes a reactful value and the widget follows", async ({ page }) => {
  await open(page, "sample=counter");
  const section = page.locator('[data-sample="counter"]');
  await expect(section).toContainText("Current count: 2");
  await section.getByRole("button", { name: "Click me" }).click();
  await expect(section).toContainText("Current count: 3");
});

test("a nested container surface takes its parent's radius minus its padding, a flat card passes it through, and controls keep a fixed radius", async ({ page }) => {
  const radius = (id: string) => page.locator(id).evaluate((el) => getComputedStyle(el).borderTopLeftRadius);
  const fixed = async (source: string) => {
    await open(page, custom(source));
    return [await radius('[data-cl="Button"]'), await radius('[data-cl="Input"]'), await radius('[data-cl="Badge"]')];
  };
  for (const [width, root] of [[390, 12], [1280, 16]] as const) {
    await page.setViewportSize({ width, height: 900 });
    // Padding 4 (16px) under a 12px or 16px root leaves nothing: the floor of 4px applies.
    await open(page, custom("Card px=4 { Card { Text { Inside } } }"));
    expect(await radius('[data-cl="Card"] [data-cl="Card"]')).toBe("4px");
    // Padding 1 (4px): the inner card takes the outer's radius less 4px; the flat card between changes nothing.
    await open(page, custom("Card px=1 { Card flat px=6 { Card { Text { Inside } } } }"));
    expect(await radius('[data-cl="Card"] [data-cl="Card"] [data-cl="Card"]')).toBe(`${root - 4}px`);
    // Controls do not follow the padding or the parent: the same radius bare, in a card and in a card with little padding.
    const bare = await fixed('Button { A }\nInput name=a\nBadge { B }');
    expect(await fixed('Card px=4 { Button { A }\nInput name=a\nBadge { B } }')).toEqual(bare);
    expect(await fixed('Card px=1 { Card flat px=6 { Button { A }\nInput name=a\nBadge { B } } }')).toEqual(bare);
    expect(bare).not.toContain("4px");
  }
});

test("a Select is as wide as its value needs, not the whole row", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, custom('Card { Select name=plan placeholder="Pick" { Item value=a { Free } Item value=b { Pro } } }'));
  const [select, card] = await Promise.all([page.locator('[data-cl="Select"]').boundingBox(), page.locator('[data-cl="Card"]').boundingBox()]);
  expect(select!.width).toBeLessThan(card!.width / 2);
  expect(select!.width).toBeGreaterThanOrEqual(112);
});

test("a colour with an opacity is drawn at that opacity, and a theme token follows the theme", async ({ page }) => {
  const source = "Text bg=blue-700/60 fg=white px=3 { Sixty }\nText bg=primary px=3 { Themed }";
  const colours = async () =>
    page.evaluate(() => {
      const bg = (t: string) => getComputedStyle([...document.querySelectorAll("[data-cl=Text]")].find((e) => e.textContent === t)!).backgroundColor;
      const probe = document.createElement("span");
      probe.style.backgroundColor = "var(--primary)";
      document.body.append(probe);
      const primary = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return { sixty: bg("Sixty"), themed: bg("Themed"), primary };
    });
  await page.emulateMedia({ colorScheme: "light" });
  await open(page, custom(source));
  const light = await colours();
  expect(light.sixty).toMatch(/\/ 0\.6\)|, 0\.6\)/);
  expect(light.themed).toBe(light.primary);
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page, custom(source));
  const dark = await colours();
  expect(dark.themed).toBe(dark.primary);
});

test("a submit sends the named inputs, once, and the widget then shows what was sent", async ({ page }) => {
  await open(page, custom(`Card {
  Label { Budget }
  Input type=number name=Budget
  Label { Ship by }
  Calendar name="Ship by" value=2026-12-01
  Button submit { Send }
}`));
  const section = page.locator('[data-sample="custom"]');
  await section.getByLabel("Budget").fill("500");
  await section.getByRole("button", { name: /December 1st, 2026/ }).click();
  await section.getByRole("button", { name: "Send" }).click();
  await expect(section.getByTestId("sent")).toHaveText("Budget: 500\nShip by: 2026-12-01");
  // Frozen: the inputs are locked and the button cannot send again.
  await expect(section.getByLabel("Budget")).toBeDisabled();
  await expect(section.getByRole("button", { name: "Send" })).toBeDisabled();
});

test("an error in one part leaves the rest of the widget standing", async ({ page }) => {
  await open(page, "sample=errors");
  const section = page.locator('[data-sample="errors"]');
  await expect(section).toContainText("Before");
  await expect(section).toContainText("After");
  await expect(section.locator("[data-claritee-error]")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __errors?: string[] }).__errors?.length ?? 0)).toBeGreaterThan(0);
});

test("a File that was not stored shows the not-attached row, and files next to each other share one card", async ({ page }) => {
  await open(page, "sample=files");
  const section = page.locator('[data-sample="files"]');
  await expect(section.locator("[data-cl=File]")).toHaveCount(1);
  await expect(section.getByRole("link", { name: "Download Q3 report" })).toBeVisible();
  await expect(section.getByText("This file couldn't be attached")).toBeVisible();
});

test("the gallery has no serious accessibility problems, in either theme", async ({ page }) => {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto("/e2e/claritee");
    await page.waitForSelector("[data-sample]");
    await expect(page.locator("[data-sample=charts] canvas")).toHaveCount(5);
    await expectNoSeriousViolations(page);
  }
});

test("the Clapboard-only parts work: a drawer and a dialog open and close, and the menu lists its entries", async ({ page }) => {
  await open(page, "sample=clapboard_parts");
  const section = page.locator('[data-sample="clapboard_parts"]');
  const drawer = page.getByRole("dialog", { name: "Menu" });
  // The first click of a cold dev page can land before the page has hydrated: click again until it takes.
  await expect(async () => {
    await section.getByRole("button", { name: "Open the drawer" }).click();
    await expect(drawer.getByText("Hi.")).toBeVisible({ timeout: 1500 });
  }).toPass();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await section.getByRole("button", { name: "Delete" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(dialog).toHaveCount(0);
  await section.getByRole("menuitem", { name: "File" }).click();
  await expect(page.getByRole("menuitem", { name: "Reload" })).toBeVisible();
  await page.keyboard.press("Escape");
});
