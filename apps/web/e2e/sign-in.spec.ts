import { expect, test, type Page } from "@playwright/test";
import { control } from "./helpers";

// Signing in to Claude from Settings, Models and from a Clot's setup checklist, against the fake daemon: the real login and routes over
// a fake CLI. A code that starts with "good" signs in as owner@example.com; any other is rejected as the CLI rejects it.

const NOT_SIGNED_IN = "Not signed in";
const SIGNED_IN = "Signed in as owner@example.com";

test.beforeEach(async ({ request }) => {
  await control(request, "/claude-login/reset");
});

const row = (page: Page) => page.locator("[data-claude-account]");
const dialog = (page: Page) => page.getByRole("dialog", { name: "Sign in to Claude" });
const field = (page: Page) => page.getByLabel("Paste the code");
const finish = (page: Page) => page.getByRole("button", { name: "Finish", exact: true });

/** Opens the sign-in from Models and presses "Sign in with Claude", until the code field is there. */
async function startSignIn(page: Page) {
  await row(page).getByRole("button", { name: /^Sign in/ }).click();
  await dialog(page).getByRole("button", { name: "Sign in with Claude" }).click();
  await expect(field(page)).toBeVisible();
}

test("Models has one Claude row for all Clots, and a full sign-in changes it", async ({ page }) => {
  await page.goto("/settings/models");
  await expect(page.getByRole("heading", { name: "Claude", exact: true })).toBeVisible();
  await expect(row(page)).toHaveCount(1);
  await expect(row(page)).toContainText(NOT_SIGNED_IN);
  await expect(row(page)).toContainText("Your Clots use the server's token");
  await row(page).getByRole("button", { name: "Sign in", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Sign in with Claude" }).click();
  const open = dialog(page).getByRole("link", { name: "Open Claude" });
  await expect(open).toHaveAttribute("href", /^https:\/\/claude\.ai\/oauth\/authorize\?/);
  await expect(open).toHaveAttribute("target", "_blank");
  await expect(open).toHaveAttribute("rel", /noopener/);
  await field(page).fill("good-code#state");
  await finish(page).click();
  await expect(dialog(page).getByText("Checking the code…")).toBeVisible();
  await expect(dialog(page).getByText(SIGNED_IN)).toBeVisible();
  // The dialog closes by itself a moment after.
  await expect(dialog(page)).toHaveCount(0, { timeout: 5000 });
  await expect(row(page)).toContainText(SIGNED_IN);
  await expect(row(page).getByRole("button", { name: "Sign in again" })).toBeVisible();
});

test("Sign in again opens at the button with who is signed in above it, and a wrong code keeps the working login", async ({ page, request }) => {
  await control(request, "/claude-login/signed-in");
  await page.goto("/settings/models");
  await expect(row(page)).toContainText(SIGNED_IN);
  await row(page).getByRole("button", { name: "Sign in again" }).click();
  await expect(dialog(page).getByText(SIGNED_IN)).toBeVisible();
  await expect(dialog(page).getByRole("button", { name: "Sign in with Claude" })).toBeVisible();
  await expect(field(page)).toHaveCount(0);
  await dialog(page).getByRole("button", { name: "Sign in with Claude" }).click();
  await field(page).fill("not-a-code#x");
  await finish(page).click();
  await expect(dialog(page).getByText("That code didn't work. Start over and try again.")).toBeVisible();
  await expect(dialog(page).getByRole("button", { name: "Sign in with Claude" })).toBeVisible();
  await expect(dialog(page).getByText(SIGNED_IN)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await expect(row(page)).toContainText(SIGNED_IN);
});

test("signing out asks first, and the Clots go on with the server's token", async ({ page, request }) => {
  await control(request, "/claude-login/signed-in");
  await page.goto("/settings/models");
  await expect(row(page)).toContainText("5-hour usage 23%, weekly 41%");
  await row(page).getByRole("button", { name: "Sign out" }).click();
  const ask = page.getByRole("alertdialog", { name: "Sign out of Claude?" });
  await expect(ask).toContainText("Your Clots go on with the server's token");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(row(page)).toContainText(SIGNED_IN);
  await row(page).getByRole("button", { name: "Sign out" }).click();
  await ask.getByRole("button", { name: "Sign out" }).click();
  await expect(row(page)).toContainText(NOT_SIGNED_IN);
  await expect(row(page).getByRole("button", { name: "Sign out" })).toHaveCount(0);
});

test("closing during a sign-in asks Stop signing in?", async ({ page }) => {
  await page.goto("/settings/models");
  await startSignIn(page);
  const first = await dialog(page).getByRole("link", { name: "Open Claude" }).getAttribute("href");

  // Closing while the attempt waits asks first; keeping going leaves it where it was.
  await page.keyboard.press("Escape");
  const ask = page.getByRole("alertdialog", { name: "Stop signing in?" });
  await expect(ask).toBeVisible();
  await ask.getByRole("button", { name: "Keep going" }).click();
  await expect(dialog(page).getByRole("link", { name: "Open Claude" })).toHaveAttribute("href", first!);
  // Confirming cancels the attempt: opening it again starts from the button, and the next one has a new URL.
  await page.keyboard.press("Escape");
  await page.getByRole("alertdialog", { name: "Stop signing in?" }).getByRole("button", { name: "Stop signing in" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await startSignIn(page);
  await expect(dialog(page).getByRole("link", { name: "Open Claude" })).not.toHaveAttribute("href", first!);
});

test("the dialog stays until the stop is answered, so the next one starts afresh", async ({ page }) => {
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/claude-login/cancel", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/settings/models");
  await startSignIn(page);
  const first = await dialog(page).getByRole("link", { name: "Open Claude" }).getAttribute("href");
  await page.keyboard.press("Escape");
  const cancel = page.waitForRequest("**/claude-login/cancel");
  await page.getByRole("alertdialog", { name: "Stop signing in?" }).getByRole("button", { name: "Stop signing in" }).click();
  await cancel;
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(dialog(page)).toBeVisible();
  answer();
  await expect(dialog(page)).toHaveCount(0);
  await startSignIn(page);
  await expect(dialog(page).getByRole("link", { name: "Open Claude" })).not.toHaveAttribute("href", first!);
});

test("stopping too late, as the login is moved into place, still updates the row once it is done", async ({ page }) => {
  await page.goto("/settings/models");
  await startSignIn(page);
  await field(page).fill("good-slow#state");
  await finish(page).click();
  // Past the fake CLI's check, inside the slow move.
  await page.waitForTimeout(2000);
  await page.keyboard.press("Escape");
  await page.getByRole("alertdialog", { name: "Stop signing in?" }).getByRole("button", { name: "Stop signing in" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(row(page)).toContainText(SIGNED_IN, { timeout: 10_000 });
});

test("Finish is disabled when the field is empty and while the code is checked", async ({ page }) => {
  await page.goto("/settings/models");
  await startSignIn(page);
  await expect(finish(page)).toBeDisabled();
  await field(page).fill("good-code#state");
  await expect(finish(page)).toBeEnabled();
  await finish(page).click();
  await expect(dialog(page).getByText("Checking the code…")).toBeVisible();
  await expect(finish(page)).toBeDisabled();
  // The code was cleared as soon as it was sent.
  await expect(field(page)).toHaveValue("");
  await expect(dialog(page).getByText(SIGNED_IN)).toBeVisible();
});

test("Enter in the code field finishes the sign-in and does not save the page", async ({ page }) => {
  const puts: string[] = [];
  page.on("request", (r) => r.method() === "PUT" && r.url().includes("/settings/models") && puts.push(r.url()));
  await page.goto("/settings/models");
  await startSignIn(page);
  await field(page).fill("wrong#code");
  await field(page).press("Enter");
  await expect(dialog(page).getByText("That code didn't work. Start over and try again.")).toBeVisible();
  await expect(page.getByText("Saved", { exact: true })).toHaveCount(0);
  expect(puts).toEqual([]);
});

test("a Clot's setup checklist starts with Sign in to Claude, shows the card, and ticks after signing in", async ({ page, request }) => {
  await control(request, "/onboard", { clot: "Encryptify" });
  await page.goto("/c/Encryptify");
  const card = page.locator("[data-onboarding]").last();
  const step = card.locator('[data-step="claude"]');
  await expect(card.locator("[data-step]").first()).toHaveAttribute("data-step", "claude");
  await expect(step).toHaveAttribute("data-done", "false");
  await expect(step).toContainText("Sign in to Claude");
  await step.getByRole("button", { name: "Sign in with Claude" }).click();
  await step.getByLabel("Paste the code").fill("good-code#state");
  await step.getByRole("button", { name: "Finish", exact: true }).click();
  await expect(step).toHaveAttribute("data-done", "true", { timeout: 15_000 });
  await expect(step).toContainText("Signed in as owner@example.com.");
  // The card is gone from a step that is done.
  await expect(step.getByRole("button", { name: "Sign in with Claude" })).toHaveCount(0);
});
