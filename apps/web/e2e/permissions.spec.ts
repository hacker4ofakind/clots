import { expect, test, type Page } from "@playwright/test";
import { clearAsks, control, expectNoSeriousViolations, gotoLive, openAsk } from "./helpers";

// Settings, Permissions against the fake daemon's own configuration file, and the two cards the rules raise.

const section = (page: Page, name: string) => page.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) });
const rule = (page: Page, text: string) => page.locator(`[data-rule="${text}"]`);

test.beforeEach(async ({ request }) => control(request, "/config-reset"));
test.afterAll(async ({ request }) => control(request, "/config-reset"));

test("shows the shared rules, then a table for each Clot, empty ones with their add row", async ({ page }) => {
  await page.goto("/settings/permissions");
  await expect(rule(page, "Bash(npm *publish*)")).toContainText("Publishing a package");
  await expect(section(page, "Truecast").getByText("No rules of its own.")).toBeVisible();
  await expect(section(page, "Truecast").getByRole("button", { name: "Add rule for Truecast" })).toBeDisabled();
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(["All Clots", "Home", "Truecast", "Encryptify"]);
  await expect(page.getByRole("link", { name: "Permissions" })).toHaveAttribute("aria-current", "page");
});

test("adds a rule, switches it, and removes it after a confirmation, saving each at once", async ({ page }) => {
  await gotoLive(page, "/settings/permissions");
  const clot = section(page, "Truecast");
  await clot.getByRole("textbox", { name: "New rule for Truecast", exact: true }).fill("Bash(npm publish:*)");
  await clot.getByRole("radiogroup", { name: "Action of the new rule for Truecast" }).getByRole("radio", { name: "Deny" }).click();
  await clot.getByRole("button", { name: "Add rule for Truecast" }).click();
  const added = clot.locator('[data-rule="Bash(npm publish:*)"]');
  await expect(added.getByRole("radio", { name: "Deny" })).toBeChecked();
  await expect(clot.getByRole("textbox", { name: "New rule for Truecast", exact: true })).toHaveValue("");

  await added.getByRole("radio", { name: "Ask" }).click();
  await expect(added.getByRole("radio", { name: "Ask" })).toBeChecked();
  await page.reload();
  await expect(added.getByRole("radio", { name: "Ask" })).toBeChecked();

  await added.getByRole("button", { name: "Remove Bash(npm publish:*)" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Remove this rule?" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(added).toBeVisible();
  await added.getByRole("button", { name: "Remove Bash(npm publish:*)" }).click();
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(added).toHaveCount(0);
});

test("at the narrowest width that shows Settings, rules and notes stay whole and the add boxes stay usable", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto("/settings/permissions");
  const row = rule(page, "Bash(npm *publish*)");
  const name = (await row.getByText("Bash(npm *publish*)").boundingBox())!;
  const note = (await row.getByText("Publishing a package").boundingBox())!;
  // One line each, the note under the rule.
  expect(name.height).toBeLessThan(30);
  expect(note.height).toBeLessThan(30);
  expect(note.y).toBeGreaterThanOrEqual(name.y + name.height);
  expect((await page.getByRole("textbox", { name: "New rule for All Clots", exact: true }).boundingBox())!.width).toBeGreaterThan(300);
  expect((await page.getByRole("textbox", { name: "Note of the new rule for All Clots", exact: true }).boundingBox())!.width).toBeGreaterThan(150);
});

test("says what is wrong with a rule as it is typed, and keeps Add disabled", async ({ page }) => {
  await page.goto("/settings/permissions");
  const shared = section(page, "All Clots");
  const input = shared.getByRole("textbox", { name: "New rule for All Clots", exact: true });
  const add = shared.getByRole("button", { name: "Add rule for All Clots" });
  await input.fill("Mcp(x)");
  await expect(shared.getByRole("alert")).toHaveText("Mcp takes a server and a tool, such as Mcp(elevenlabs:*).");
  await expect(add).toBeDisabled();
  await input.fill("Bash(npm *publish*)");
  await expect(shared.getByRole("alert")).toHaveText("That rule is already listed.");
  await input.fill("Mcp(x:y)");
  await expect(shared.getByRole("alert")).toHaveCount(0);
  await expect(add).toBeEnabled();
});

test("keeps a rule about a claude.ai connector, marked as no longer used, and takes no new one", async ({ page, request }) => {
  await gotoLive(page, "/settings/permissions");
  await control(request, "/config-write", { patch: { permissions: [{ rule: "mcp__claude_ai_Slack__*", action: "deny", note: "Not at work" }] } });
  await expect(rule(page, "mcp__claude_ai_Slack__*")).toContainText("No longer used · Not at work", { timeout: 15_000 });
  await rule(page, "mcp__claude_ai_Slack__*").getByRole("radio", { name: "Ask" }).click();
  await expect(rule(page, "mcp__claude_ai_Slack__*").getByRole("radio", { name: "Ask" })).toBeChecked();
  const shared = section(page, "All Clots");
  await shared.getByRole("textbox", { name: "New rule for All Clots", exact: true }).fill("mcp__claude_ai_Gmail__*");
  await expect(shared.getByRole("alert")).toHaveText("claude.ai connectors are no longer supported, so a rule about one would cover nothing.");
  await expect(shared.getByRole("button", { name: "Add rule for All Clots" })).toBeDisabled();
});

test("warns about a rule the file holds that is not applied, and keeps the others", async ({ page, request }) => {
  await gotoLive(page, "/settings/permissions");
  await control(request, "/config-write", { patch: { permissions: [{ rule: "Bash(", action: "deny" }, { rule: "WebSearch", action: "ask" }] } });
  const warning = page.getByRole("alert").filter({ hasText: "is not applied" });
  await expect(warning).toContainText("Bash(", { timeout: 15_000 });
  await expect(rule(page, "WebSearch")).toBeVisible();
  await expectNoSeriousViolations(page);
});

test("a change made elsewhere is not overwritten: the save is refused and the page shows the new rules", async ({ page, request }) => {
  await page.goto("/settings/permissions");
  await expect(rule(page, "Delete(**)")).toBeVisible();
  // Changed under the page before it hears of it: the stream is not waited for.
  await page.route("**/api/stream**", (route) => route.abort());
  await page.reload();
  await expect(rule(page, "Delete(**)")).toBeVisible();
  await control(request, "/config-write", { patch: { permissions: [{ rule: "WebSearch", action: "ask" }] } });
  await page.waitForTimeout(800);
  await rule(page, "Delete(**)").getByRole("radio", { name: "Deny" }).click();
  await expect(page.getByText("The rules changed meanwhile. Reload to see them.")).toBeVisible();
  await expect(rule(page, "WebSearch")).toBeVisible();
  await expect(rule(page, "Delete(**)")).toHaveCount(0);
});

for (const scheme of ["light", "dark"] as const) {
  test(`has no serious accessibility violations (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/settings/permissions");
    await expect(rule(page, "Delete(**)")).toBeVisible();
    await expectNoSeriousViolations(page);
  });
}

test("the card for a loosening shows the rule going and coming as one diff, and the card for a call shows it in full", async ({ page, request }) => {
  await clearAsks(page);
  await openAsk(request, { kind: "permission" });
  await openAsk(request, { kind: "tool" });
  await page.goto("/c/Truecast");
  const loosening = page.getByRole("region", { name: "Allow Truecast to change a permission rule?" });
  await expect(loosening.locator('[data-diff-line="removed"]')).toContainText("deny: Composio(LINEAR_DELETE_*)");
  await expect(loosening.locator('[data-diff-line="added"]')).toContainText("ask: Composio(LINEAR_DELETE_*)");
  const call = page.getByRole("region", { name: "Allow Truecast to run Bash?" });
  await expect(call).toContainText("Bash(npm *publish*)");
  await expect(call.locator("pre")).toHaveText("npm publish --tag next");
  await expect(call.getByRole("button", { name: "Run" })).toBeVisible();
  await expectNoSeriousViolations(page);
  await clearAsks(page);
});
