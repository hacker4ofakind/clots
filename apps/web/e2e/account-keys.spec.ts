import { expect, test } from "@playwright/test";
import { control, expectNoSeriousViolations } from "./helpers";

// Settings, Integrations, Keys: the two account keys, against the fake daemon's GitHub and Composio (a token starting `ghp_good` and
// a Composio key starting `ak_` are taken). Every test starts and leaves the daemon with setup done and its `.env` as it began.

test.beforeEach(async ({ request }) => {
  await control(request, "/onboarding/end");
});
test.afterAll(async ({ request }) => {
  await control(request, "/onboarding/end");
});

test("both account keys are listed, set or not, and can be added or replaced but not removed", async ({ page }) => {
  await page.goto("/settings/integrations");
  const github = page.locator("[data-key=CLOT_GITHUB_TOKEN]");
  const composio = page.locator("[data-key=COMPOSIO_API_KEY]");
  await expect(github).not.toContainText("The Clots' GitHub account");
  await expect(github.getByRole("button", { name: "Replace CLOT_GITHUB_TOKEN" })).toBeEnabled();
  await expect(github.getByRole("button", { name: "Remove CLOT_GITHUB_TOKEN" })).toBeDisabled();
  await expect(composio).toContainText("Not set");
  await expect(composio.getByRole("button", { name: "Add COMPOSIO_API_KEY" })).toBeEnabled();
  await expect(composio.getByRole("button", { name: "Remove COMPOSIO_API_KEY" })).toBeDisabled();
  await expectNoSeriousViolations(page);
});

test("at a narrow width the account keys' names are still read in full", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 800 });
  await page.goto("/settings/integrations");
  for (const name of ["CLOT_GITHUB_TOKEN", "COMPOSIO_API_KEY"]) {
    const label = page.locator(`[data-key=${name}]`).getByTitle(name, { exact: true });
    await expect(label).toBeVisible();
    expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
});

test("a refused GitHub token says why and writes nothing; a good one is saved", async ({ page }) => {
  await page.goto("/settings/integrations");
  const github = page.locator("[data-key=CLOT_GITHUB_TOKEN]");
  await github.getByRole("button", { name: "Replace CLOT_GITHUB_TOKEN" }).click();
  const dialog = page.getByRole("dialog", { name: "Replace CLOT_GITHUB_TOKEN" });
  await expect(dialog.getByRole("link", { name: "classic token" })).toHaveAttribute("href", /github\.com\/settings\/tokens\/new/);
  await expect(dialog.getByLabel("Name")).toHaveCount(0);
  await dialog.getByRole("textbox", { name: "Value" }).fill("ghp_bad");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("GitHub didn't accept this token.");
  await dialog.getByRole("textbox", { name: "Value" }).fill("ghp_good_9876");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(github).toContainText("•••• 9876");
});

test("a Composio key is checked, saved, and says to restart by hand", async ({ page }) => {
  await page.goto("/settings/integrations");
  const composio = page.locator("[data-key=COMPOSIO_API_KEY]");
  await composio.getByRole("button", { name: "Add COMPOSIO_API_KEY" }).click();
  const dialog = page.getByRole("dialog", { name: "Add COMPOSIO_API_KEY" });
  await dialog.getByRole("textbox", { name: "Value" }).fill("not-a-key");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Composio didn't accept this key.");
  await dialog.getByRole("textbox", { name: "Value" }).fill("ak_good_4321");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(composio).toContainText("•••• 4321");
  await expect(page.getByRole("status").filter({ hasText: "Restart Clots to use Composio" })).toBeVisible();
  // The line is still there after a reload: it is the daemon that knows the key is not in force.
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: "Restart Clots to use Composio" })).toBeVisible();
  await expect(composio.getByRole("button", { name: "Replace COMPOSIO_API_KEY" })).toBeEnabled();
});
