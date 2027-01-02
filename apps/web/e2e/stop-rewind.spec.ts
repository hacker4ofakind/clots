import { expect, test, type Page } from "@playwright/test";
import { clearAsks, control, gotoLive } from "./helpers";

test.beforeEach(async ({ page }) => {
  await clearAsks(page);
});

// A "slowly" turn runs until it is stopped: one that a failed test left behind would fail every test after it.
test.afterEach(async ({ request }) => {
  await control(request, "/quiet", { clot: "home" });
});

const box = (page: Page) => page.getByLabel("Message home");
const bubble = (page: Page, text: string) => page.locator('[data-message-kind="user"]').filter({ hasText: text });
const reply = (page: Page, text: string) => page.locator('[data-message-kind="clot"]').filter({ hasText: `You said: ${text}` });

async function say(page: Page, text: string): Promise<void> {
  await box(page).fill(text);
  await box(page).press("Enter");
  await expect(bubble(page, text)).toHaveCount(1);
}

test("Stop ends a running turn: the note appears, the arrow comes back, and nothing failed", async ({ page }) => {
  await gotoLive(page, "/c/home");
  const text = `write slowly ${Date.now()}`;
  await say(page, text);
  // While the Clot works and the box is empty the arrow is a Stop button.
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await expect(stop).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0);
  await stop.click();
  await expect(page.getByText("Stopped.").last()).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(page.getByText("Something went wrong")).toHaveCount(0);
});

test("typing brings the arrow back beside Stop while the Clot works", async ({ page }) => {
  await gotoLive(page, "/c/home");
  await say(page, `go on slowly ${Date.now()}`);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await box(page).fill("x");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  // Earlier tests leave their own "Stopped." notes in this chat: this stop adds one more.
  const notes = await page.getByText("Stopped.").count();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByText("Stopped.")).toHaveCount(notes + 1);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(box(page)).toHaveText("x");
  await box(page).fill("");
});

test("rewinding an earlier message removes it and what followed, and puts it back in the box", async ({ page }) => {
  await gotoLive(page, "/c/home");
  const stamp = Date.now();
  const first = `Whats the capitl ${stamp}`;
  const second = `and the second ${stamp}`;
  await say(page, first);
  await expect(reply(page, first)).toHaveCount(1, { timeout: 10_000 });
  await say(page, second);
  await expect(reply(page, second)).toHaveCount(1, { timeout: 10_000 });

  await bubble(page, first).hover();
  await bubble(page, first).getByRole("button", { name: "Rewind to here" }).click();

  // Nothing happened outside the Clot, so there is no dialog.
  await expect(bubble(page, first)).toHaveCount(0);
  await expect(bubble(page, second)).toHaveCount(0);
  await expect(reply(page, first)).toHaveCount(0);
  await expect(reply(page, second)).toHaveCount(0);
  await expect(box(page)).toHaveText(first);

  // A fixed version gets an ordinary answer.
  const fixed = `What is the capital ${stamp}`;
  await say(page, fixed);
  await expect(reply(page, fixed)).toHaveCount(1, { timeout: 10_000 });
});

test("rewinding past what a worker did asks first and lists it; cancel keeps everything, rewind removes it", async ({ page, request }) => {
  await gotoLive(page, "/c/home");
  const text = `open a pull request ${Date.now()}`;
  await say(page, text);
  await expect(reply(page, text)).toHaveCount(1, { timeout: 10_000 });
  const id = `w${Date.now()}`;
  await control(request, "/worker", { clot: "home", id, title: "Fix the footer", status: "closed", pr: "https://github.com/octo/widgets/pull/7" });
  await expect(page.getByRole("region", { name: "Workers" }).filter({ hasText: "Fix the footer" })).toBeVisible();

  await bubble(page, text).hover();
  await bubble(page, text).getByRole("button", { name: "Rewind to here" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByText("Rewind to here?")).toBeVisible();
  await expect(dialog).toContainText("This removes everything after this message. It does not undo:");
  await expect(dialog).toContainText("https://github.com/octo/widgets/pull/7");

  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(bubble(page, text)).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Workers" }).filter({ hasText: "Fix the footer" })).toBeVisible();

  await bubble(page, text).hover();
  await bubble(page, text).getByRole("button", { name: "Rewind to here" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Rewind" }).click();
  await expect(bubble(page, text)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Workers" }).filter({ hasText: "Fix the footer" })).toHaveCount(0);
  await expect(box(page)).toHaveText(text);
});

test("a running worker is stopped from its row, after a confirm", async ({ page, request }) => {
  await gotoLive(page, "/c/home");
  const title = `Add a comment ${Date.now()}`;
  await control(request, "/worker", { clot: "home", id: `w${Date.now()}`, title, status: "running" });
  const card = page.getByRole("region", { name: "Workers" }).filter({ hasText: title });
  await expect(card).toBeVisible();
  await expect(card).toContainText("1 worker running");

  await card.getByRole("button", { name: "Stop worker" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByText("Stop this worker?")).toBeVisible();
  await dialog.getByRole("button", { name: "Stop worker" }).click();

  await expect(card).toContainText("1 worker stopped");
  await expect(card.getByRole("button", { name: "Stop worker" })).toHaveCount(0);
  await expect(card.locator('[data-worker-status="stopped"]')).toContainText("stopped");
});
