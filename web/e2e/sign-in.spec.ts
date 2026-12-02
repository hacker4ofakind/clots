import { expect, test, type Page } from "@playwright/test";
import { control } from "./helpers";

// Signing a Clot in to Claude from Settings, General and from a Clot's setup checklist, against the fake daemon: the real login and routes
// over a fake CLI. A code that starts with "good" signs in as owner@example.com; any other is rejected as the CLI rejects it.

const NOT_SIGNED_IN = "Not signed in (uses the server's token)";
const SIGNED_IN = "Signed in as owner@example.com";

test.beforeEach(async ({ request }) => {
  await control(request, "/claude-login/reset");
});

const row = (page: Page, name: string) => page.locator(`[data-claude-row="${name}"]`);
const dialog = (page: Page) => page.getByRole("dialog", { name: /Sign in .* to Claude/ });
const field = (page: Page) => page.getByLabel("Paste the code");
const finish = (page: Page) => page.getByRole("button", { name: "Finish", exact: true });

/** Opens a Clot's sign-in from General and presses "Sign in with Claude", until the code field is there. */
async function startSignIn(page: Page, name: string) {
  await row(page, name).getByRole("button", { name: /^Sign in/ }).click();
  await dialog(page).getByRole("button", { name: "Sign in with Claude" }).click();
  await expect(field(page)).toBeVisible();
}

/** Collects every heading the dialog shows from now on, the ones that last only as long as it fades out included. */
async function recordTitles(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const seen = new Set<string>();
    const note = () => document.querySelectorAll('[role="dialog"] h2').forEach((h) => seen.add(h.textContent ?? ""));
    new MutationObserver(note).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    note();
    (window as unknown as { dialogTitles: Set<string> }).dialogTitles = seen;
  });
  return () => page.evaluate(() => [...(window as unknown as { dialogTitles: Set<string> }).dialogTitles]);
}

test("General has a Claude row per Clot, each signed out, and a full sign-in changes only that Clot's row", async ({ page }) => {
  await page.goto("/settings/general");
  await expect(page.getByRole("heading", { name: "Claude" })).toBeVisible();
  for (const name of ["home", "Truecast", "Encryptify"]) {
    await expect(row(page, name)).toContainText(NOT_SIGNED_IN);
    await expect(row(page, name).getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  }
  await row(page, "Truecast").getByRole("button", { name: "Sign in" }).click();
  await expect(dialog(page).getByRole("heading", { name: "Sign in Truecast to Claude" })).toBeVisible();
  await dialog(page).getByRole("button", { name: "Sign in with Claude" }).click();
  const open = dialog(page).getByRole("link", { name: "Open Claude" });
  await expect(open).toHaveAttribute("href", /^https:\/\/claude\.ai\/oauth\/authorize\?/);
  await expect(open).toHaveAttribute("target", "_blank");
  await expect(open).toHaveAttribute("rel", /noopener/);
  await field(page).fill("good-code#state");
  const titles = await recordTitles(page);
  await finish(page).click();
  await expect(dialog(page).getByText("Checking the code…")).toBeVisible();
  await expect(dialog(page).getByText(SIGNED_IN)).toBeVisible();
  // The dialog closes by itself a moment after, still named for its Clot while it fades out.
  await expect(dialog(page)).toHaveCount(0, { timeout: 5000 });
  expect(await titles()).toEqual(["Sign in Truecast to Claude"]);
  await expect(row(page, "Truecast")).toContainText(SIGNED_IN);
  await expect(row(page, "Truecast").getByRole("button", { name: "Sign in again" })).toBeVisible();
  await expect(row(page, "home")).toContainText(NOT_SIGNED_IN);
  await expect(row(page, "Encryptify")).toContainText(NOT_SIGNED_IN);
});

test("Sign in again opens at the button with who is signed in above it, and a wrong code keeps the working login", async ({ page, request }) => {
  await control(request, "/claude-login/signed-in", { clot: "Truecast" });
  await page.goto("/settings/general");
  await expect(row(page, "Truecast")).toContainText(SIGNED_IN);
  await row(page, "Truecast").getByRole("button", { name: "Sign in again" }).click();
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
  await expect(row(page, "Truecast")).toContainText(SIGNED_IN);
});

test("Start over gives a new URL, and closing during a sign-in asks Stop signing in?", async ({ page }) => {
  await page.goto("/settings/general");
  await startSignIn(page, "home");
  const first = await dialog(page).getByRole("link", { name: "Open Claude" }).getAttribute("href");
  await dialog(page).getByRole("button", { name: "Start over" }).click();
  await expect(dialog(page).getByRole("link", { name: "Open Claude" })).toBeVisible();
  const second = await dialog(page).getByRole("link", { name: "Open Claude" }).getAttribute("href");
  expect(second).not.toBe(first);
  await expect(field(page)).toHaveValue("");

  // Closing while the attempt waits asks first; keeping going leaves it where it was.
  await page.keyboard.press("Escape");
  const ask = page.getByRole("alertdialog", { name: "Stop signing in?" });
  await expect(ask).toBeVisible();
  await ask.getByRole("button", { name: "Keep going" }).click();
  await expect(dialog(page).getByRole("link", { name: "Open Claude" })).toHaveAttribute("href", second!);
  // Confirming cancels the attempt: opening it again starts from the button.
  await page.keyboard.press("Escape");
  await page.getByRole("alertdialog", { name: "Stop signing in?" }).getByRole("button", { name: "Stop signing in" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await row(page, "home").getByRole("button", { name: "Sign in" }).click();
  await expect(dialog(page).getByRole("button", { name: "Sign in with Claude" })).toBeVisible();
});

test("a Start over whose cancel never reaches Clots keeps following the attempt", async ({ page }) => {
  await page.goto("/settings/general");
  await startSignIn(page, "home");
  const first = await dialog(page).getByRole("link", { name: "Open Claude" }).getAttribute("href");
  await page.route("**/claude-login/home/cancel", (route) => route.abort());
  await dialog(page).getByRole("button", { name: "Start over" }).click();
  await expect(dialog(page).getByRole("link", { name: "Open Claude" })).toHaveAttribute("href", first!);
  await field(page).fill("good-code#state");
  await finish(page).click();
  await expect(dialog(page).getByText(SIGNED_IN)).toBeVisible();
});

test("stopping too late, as the login is moved into place, still updates the row once it is done", async ({ page }) => {
  await page.goto("/settings/general");
  await startSignIn(page, "home");
  await field(page).fill("good-slow#state");
  await finish(page).click();
  // Past the fake CLI's check, inside the slow move.
  await page.waitForTimeout(2000);
  await page.keyboard.press("Escape");
  await page.getByRole("alertdialog", { name: "Stop signing in?" }).getByRole("button", { name: "Stop signing in" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(row(page, "home")).toContainText(SIGNED_IN, { timeout: 10_000 });
});

test("Finish is disabled when the field is empty and while the code is checked", async ({ page }) => {
  await page.goto("/settings/general");
  await startSignIn(page, "Encryptify");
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

test("Enter in the code field finishes the sign-in and does not save General", async ({ page }) => {
  const puts: string[] = [];
  page.on("request", (r) => r.method() === "PUT" && r.url().includes("/settings/general") && puts.push(r.url()));
  await page.goto("/settings/general");
  await startSignIn(page, "home");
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
