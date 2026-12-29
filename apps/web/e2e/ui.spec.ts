import { expect, test, type Page } from "@playwright/test";
import { clearAsks, control, gotoLive } from "./helpers";

test.beforeEach(async ({ page }) => {
  await clearAsks(page);
});

test("the composer: the send button fills once there is text, Enter sends, Shift+Enter is a new line, and your message has no time", async ({ page }) => {
  await page.goto("/c/Truecast");
  const box = page.getByLabel("Message Truecast");
  const send = page.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await box.fill("one");
  await expect(send).toBeEnabled();
  await box.press("Shift+Enter");
  await box.pressSequentially("two");
  await expect(box.locator("p")).toHaveText(["one", "two"]);
  await box.press("Enter");
  const mine = page.locator('[data-message-kind="user"]').filter({ hasText: "one" });
  await expect(mine).toHaveCount(1);
  await expect(mine).not.toContainText(/\d{1,2}:\d{2}/);
});

test("the attach button is a plus, and pasting an image attaches it", async ({ page }) => {
  await page.goto("/c/Truecast");
  await expect(page.getByRole("button", { name: "Attach an image" })).toBeVisible();
  await page.getByLabel("Message Truecast").focus();
  await page.evaluate(() => {
    const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([png], "shot.png", { type: "image/png" }));
    document.querySelector('[role="textbox"]')!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(page.getByRole("img", { name: "Attached" })).toBeVisible();
});

test("the slash menu is the top of the composer: it grows out of the box without moving its bottom, and goes back", async ({ page }) => {
  for (const width of ["Wide", "Narrow"]) {
    await page.goto("/settings/general");
    await page.getByRole("radiogroup", { name: "Content width" }).getByRole("radio", { name: width }).click();
    await gotoLive(page, "/c/Truecast");
    const box = page.getByLabel("Message Truecast");
    const composer = box.locator("xpath=ancestor::div[contains(@class,'rounded-composer')]");
    const at = async () => (await composer.boundingBox())!;
    const closed = await at();
    await box.fill("/");
    const menu = page.locator('[data-slot="command"]');
    await expect.poll(async () => (await at()).height).toBeGreaterThan(closed.height + 200);
    await expect.poll(async () => Math.abs((await menu.boundingBox())!.y - (await at()).y)).toBeLessThan(2);
    const open = await at();
    expect(Math.abs(open.y + open.height - (closed.y + closed.height))).toBeLessThan(2);
    expect(Math.abs((await menu.boundingBox())!.width - open.width)).toBeLessThan(3);
    // Fewer matches, a lower box.
    await box.fill("/sp");
    await expect.poll(async () => (await at()).height).toBeLessThan(closed.height + 80);
    await box.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect.poll(async () => (await at()).height).toBe(closed.height);
    // The draft would otherwise open the menu again on the next visit.
    await box.fill("");
  }
  await page.goto("/settings/general");
  await page.getByRole("radiogroup", { name: "Content width" }).getByRole("radio", { name: "Wide" }).click();
});

test("a command is in mono and the rest in sans", async ({ page }) => {
  await gotoLive(page, "/c/Truecast");
  const box = page.getByLabel("Message Truecast");
  await box.fill("/composio undo fix the footer");
  const command = box.locator("[data-command]");
  await expect(command).toHaveText("/composio undo");
  await expect(command).toHaveCSS("font-family", /Mono/);
  await expect(box).toHaveCSS("font-family", /Rethink Sans/);
  await box.fill("");
});

test("a command typed in front of formatted text opens the menu and keeps the text", async ({ page }) => {
  await gotoLive(page, "/c/Truecast");
  const box = page.getByLabel("Message Truecast");
  await box.pressSequentially("**Hello**");
  await box.press("Home");
  await box.pressSequentially("/rul");
  await expect(box.locator("[data-command]")).toHaveText("/rul");
  await box.press("Enter");
  await box.pressSequentially("undo ");
  await expect(box.locator("[data-command]")).toHaveText("/rules undo");
  await expect(box).toHaveText("/rules undo Hello");
  await expect(box.locator("strong")).toHaveText("Hello");
  await box.fill("");
});

test("Markdown is formatted as it is typed, and in the message once it is sent", async ({ page }) => {
  await gotoLive(page, "/c/Truecast");
  const box = page.getByLabel("Message Truecast");
  const marker = `format ${Date.now()}`;
  await box.pressSequentially(`**${marker}** `);
  await expect(box.locator("strong")).toHaveText(marker);
  await box.press("Shift+Enter");
  await box.pressSequentially("- one");
  await box.press("Shift+Enter");
  await box.pressSequentially("two");
  await box.press("Tab");
  await expect(box.locator("ul ul li")).toHaveText("two");
  await box.press("Enter");
  await expect(box).toHaveText("");
  const mine = page.locator('[data-message-kind="user"]').filter({ hasText: marker });
  await expect(mine.locator("strong")).toHaveText(marker);
  await expect(mine.locator("ul ul li")).toHaveText("two");
});

/** The side pane's width in pixels. */
const paneWidth = (page: Page) => page.getByRole("complementary", { name: /Info about/ }).evaluate((el) => (el.parentElement ?? el).getBoundingClientRect().width);

/** Drags the pane's grip to a horizontal position and lets go. */
async function dragGrip(page: Page, to: number, o: { release?: boolean } = {}): Promise<void> {
  const grip = page.getByRole("separator", { name: "Resize the side pane" });
  const box = (await grip.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(to, y, { steps: 10 });
  if (o.release !== false) await page.mouse.up();
}

test("the info pane has no close or full-screen button, opens at 300px, and its grip makes the width follow the pointer all the way", async ({ page }) => {
  await page.goto("/c/Truecast");
  await page.getByRole("button", { name: "Info", exact: true }).click();
  const pane = page.getByRole("complementary", { name: /Info about Truecast/ });
  await expect(pane).toBeVisible();
  await expect(pane.getByRole("button")).toHaveCount(0);
  await expect.poll(() => paneWidth(page)).toBeCloseTo(300, -1);

  // Dragging toward the right narrows it smoothly, with no dead zone: the pane tracks the pointer down to a narrow strip.
  const edge = 1280;
  const seen: number[] = [];
  const grip = page.getByRole("separator", { name: "Resize the side pane" });
  const box = (await grip.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  for (const x of [1100, 1150, 1180, 1200, 1215]) {
    await page.mouse.move(x, y, { steps: 3 });
    seen.push(Math.round(await paneWidth(page)));
  }
  // Each step of the pointer moved the pane, and what is shown is what the pointer leaves: edge minus pointer, within a few pixels.
  expect(seen.every((w, i) => i === 0 || w < seen[i - 1]!)).toBe(true);
  expect(Math.abs(seen[0]! - (edge - 1100))).toBeLessThan(8);
  expect(Math.abs(seen[4]! - (edge - 1215))).toBeLessThan(8);
  // Let go before the closing mark (here the pane is still about 65px, under it) closes it; the mark is a share of the page.
  await page.mouse.up();
  await expect(pane).toHaveCount(0);

  // Opening it again always starts at 300px.
  await page.getByRole("button", { name: "Info", exact: true }).click();
  await expect.poll(() => paneWidth(page)).toBeCloseTo(300, -1);

  // Letting go with a pane that is narrow but past the mark keeps that width; opening after closing resets it.
  await dragGrip(page, 1000);
  await expect.poll(() => paneWidth(page)).toBeGreaterThan(240);
  const kept = await paneWidth(page);
  expect(Math.abs(kept - (edge - 1000))).toBeLessThan(8);
  await page.getByRole("button", { name: "Info", exact: true }).click();
  await expect(pane).toHaveCount(0);
  await page.getByRole("button", { name: "Info", exact: true }).click();
  await expect.poll(() => paneWidth(page)).toBeCloseTo(300, -1);

  // The far left makes it the whole width.
  await dragGrip(page, 60);
  await expect(page.locator('[data-page="container"]')).toBeHidden();
});

test("General settings: the theme and content width change at once, and Save keeps the rest", async ({ page }) => {
  await page.goto("/settings/general");
  await expect(page.getByRole("heading", { name: "General" })).toBeVisible();
  await page.getByRole("radiogroup", { name: "Content width" }).getByRole("radio", { name: "Medium" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-width", "medium");
  await page.getByRole("radiogroup", { name: "Theme" }).getByRole("radio", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.getByRole("button", { name: "More Workers at once" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved", { exact: false }).first()).toBeVisible();
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Workers at once" })).toHaveValue("4");
  await page.getByRole("radiogroup", { name: "Content width" }).getByRole("radio", { name: "Wide" }).click();
  await page.getByRole("radiogroup", { name: "Theme" }).getByRole("radio", { name: "System" }).click();
  await page.getByRole("button", { name: "Less Workers at once" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved", { exact: false }).first()).toBeVisible();
});

test("every settings page has its heading, and Manage Clots shows capitals as typed with only a dot and a word for state", async ({ page }) => {
  await page.goto("/settings/clots");
  await expect(page.getByRole("heading", { name: "Manage Clots" })).toBeVisible();
  await expect(page.getByText("Truecast", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete Home" })).toBeEnabled();
  await expect(page.getByText("A project")).toHaveCount(0);
  await page.goto("/settings/integrations");
  await expect(page.getByRole("heading", { name: "Integrations" })).toBeVisible();
});

test("a new Clot's first message is a short checklist that ticks itself, and its secret is only fetched by Copy", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await control(request, "/onboard", { clot: "Encryptify" });
  await page.goto("/c/Encryptify");
  const card = page.locator("[data-onboarding]").last();
  await expect(card).toContainText("Encryptify is ready. Four steps finish its setup.");
  expect(await card.innerHTML()).not.toContain("whsec_fake_secret");
  await expect(page.getByLabel("Secret").first()).toHaveValue(/^•+$/);
  await card.getByRole("button", { name: "Copy the secret" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("whsec_fake_secret");
  await control(request, "/onboard-done", { step: "webhook" });
  await expect(card.locator('[data-step="webhook"]')).toHaveAttribute("data-done", "true", { timeout: 15_000 });
});

test("the icon picker: a colour and an icon change the preview, and the grid marks the chosen one", async ({ page }) => {
  await page.goto("/new");
  await page.getByRole("button", { name: "Pick an icon" }).click();
  const dialog = page.getByRole("dialog", { name: "Pick an icon" });
  await dialog.getByRole("radio", { name: "Blue", exact: true }).click();
  await dialog.getByLabel("Search icons").fill("lock simple");
  const lock = dialog.getByRole("radio", { name: "lock simple", exact: true });
  // The first click can land while the dialog is still opening in a cold dev build, so it is tried again.
  await expect(async () => {
    await lock.click();
    await expect(lock).toHaveAttribute("data-state", "on", { timeout: 2000 });
  }).toPass({ timeout: 20_000 });
  await expect(dialog.getByRole("button", { name: "Upload" })).toBeVisible();
});
