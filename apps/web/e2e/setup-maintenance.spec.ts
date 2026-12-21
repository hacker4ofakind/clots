import { expect, test, type Locator, type Page } from "@playwright/test";
import { clearFailures, control, expectNoSeriousViolations, gotoLive, improve } from "./helpers";

// Setup maintenance cards, against the fake daemon's real destinations and journal (e2e/fake-setup.mts). Each test's state is
// set up by one control, so that the same state can be held open for a person or another browser.
test.beforeEach(async ({ request }) => {
  await clearFailures(request);
  await improve(request, "reset");
});

test.afterAll(async ({ request }) => {
  await improve(request, "reset");
});

const WIDTHS = [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 800 },
];

test.describe.configure({ timeout: 120_000 });

const card = (page: Page) => page.locator("[data-ask-id]").last();
const outcome = (page: Page, text: string | RegExp) => page.locator("[data-ask-outcome]").filter({ hasText: text });
const radio = (c: Locator, name: "Deny" | "Only this Clot" | "All Clots") => c.getByRole("radio", { name });
const confirm = (c: Locator) => c.getByRole("button", { name: "Confirm" });
const heights = (c: Locator) => c.locator("[data-option]").evaluateAll((rows) => rows.map((row) => Math.round(row.closest("label")?.getBoundingClientRect().height ?? row.getBoundingClientRect().height)));
const state = (request: Parameters<typeof control>[0]) => control(request, "/setup/state");

async function open(page: Page, request: Parameters<typeof control>[0], name: string): Promise<void> {
  await control(request, "/setup/scenario", { name });
  await gotoLive(page, "/c/home");
  await expect(card(page)).toBeVisible({ timeout: 30_000 });
}

for (const size of WIDTHS) {
  test(`MV-01 scope (${size.name}): nothing picked, one recommended row, readable prose, one local save`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-01");
    const c = card(page);
    await expect(confirm(c)).toBeDisabled();
    for (const name of ["Deny", "Only this Clot", "All Clots"] as const) await expect(radio(c, name)).not.toBeChecked();
    await expect(c.locator('[data-option="clot"]')).toHaveClass(/bg-primary-soft/);
    await expect(c.locator("[data-proposal-choice]")).toContainText("(Recommended)");
    await expect(c.locator("[data-proposal-change]")).toHaveCount(1);
    await expect(c.locator("[data-proposal-change] strong")).toHaveText("metric");
    await expect(c.locator("[data-proposal-change] [data-diff-block]")).toHaveClass(/font-sans/);
    // A code span in an added line takes the line's green, not the plain code ground.
    await expect(c.locator('[data-diff-line="added"] code').first()).toHaveClass(/bg-icon-green\/30/);
    const before = await heights(c);
    await radio(c, "All Clots").check({ force: true });
    await radio(c, "Only this Clot").check({ force: true });
    expect(await heights(c)).toEqual(before);
    await expectNoSeriousViolations(page);
    // The whole decision can be made with the keyboard.
    await radio(c, "Only this Clot").focus();
    await page.keyboard.press("Space");
    await confirm(c).focus();
    await page.keyboard.press("Enter");
    await expect(outcome(page, "Changed “Use metric units” for home only.")).toBeVisible();
    const after = await state(request);
    expect(after.guidance).toEqual([expect.objectContaining({ layer: "home", title: "Units" })]);
  });

  test(`MV-02 discussion (${size.name}): focus returns, the revision keeps the exception and the old click cannot apply`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-02");
    const c = card(page);
    await radio(c, "All Clots").check({ force: true });
    const discuss = c.getByRole("button", { name: /^Discuss/ });
    await discuss.click();
    await page.keyboard.press("Escape");
    await expect(discuss).toBeFocused();
    await discuss.click();
    const box = page.getByLabel("Message home");
    await box.fill("Keep the client exception");
    await box.press("Enter");
    const next = card(page);
    await expect(next.locator("[data-proposal-changes]")).toContainText("Keep the client exception.", { timeout: 20_000 });
    for (const name of ["Deny", "Only this Clot", "All Clots"] as const) await expect(radio(next, name)).not.toBeChecked();
    expect((await control(request, "/setup/replay")).status).toBe("gone");
    expect((await state(request)).skills).toEqual([]);
    // Once the window is over there is nothing to discuss, and the card stays to be answered.
    await control(request, "/audit/advance", { ms: 301_000 });
    await expect(discuss).toHaveCount(0, { timeout: 20_000 });
    await expect(radio(card(page), "Only this Clot")).toBeEnabled();
  });

  test(`MV-03 coupled move (${size.name}): both sides together, long paths wrap, scripts stay words`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-03");
    // Read again after the page reconnects: nothing was picked for the user.
    await page.reload();
    const c = card(page);
    await expect(confirm(c)).toBeDisabled();
    const changes = c.locator("[data-proposal-changes]");
    await expect(changes).toContainText("references/example.md");
    // What each choice calls its files is said once, in its row, and not again under every file.
    await expect(c.locator('[data-proposal-title="clot"]')).toHaveCount(1);
    await expect(c.locator('[data-proposal-title="all"]')).toHaveCount(1);
    await expect(changes).not.toContainText("Skill for every Clot");
    await expect(changes).not.toContainText("own skill");
    await expect(changes).toContainText("stops reading it");
    await expect(changes).toContainText("<img src=x onerror=alert(1)> stays words.");
    // The body font's ligatures would draw "(1)" as a circled digit, so what is approved would not look as written.
    await expect(changes.getByText("stays words.")).toHaveCSS("font-variant-ligatures", "no-common-ligatures");
    await expect(c.locator("img[src=x]")).toHaveCount(0);
    expect(await c.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await expectNoSeriousViolations(page);
    await radio(c, "Only this Clot").check({ force: true });
    await confirm(c).click();
    await expect(outcome(page, "Changed “Prepare the quote” for home only.")).toBeVisible();
    const after = await state(request);
    expect(after.skills).toEqual(["home/quotes"]);
    expect(after.guidance).toEqual([expect.objectContaining({ layer: "*" })]);
    expect(after.overlays).toEqual([expect.objectContaining({ layer: "home" })]);
  });

  test(`MV-04 limited capability (${size.name}): one true choice, waiting then failed, and no card for what is not offered`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-04");
    const c = card(page);
    await expect(c.getByRole("radio")).toHaveCount(2);
    await expect(radio(c, "All Clots")).toHaveCount(0);
    await expect(c).toContainText("Starts once the service has taken it.");
    await radio(c, "Only this Clot").check({ force: true });
    await confirm(c).click();
    await expect(outcome(page, "Approved “Hear of quote requests”.")).toBeVisible();
    await control(request, "/setup/fail-activation");
    await expect(card(page).getByRole("alert")).toContainText("The last try failed: the account was connected anew meanwhile", { timeout: 20_000 });
    expect((await control(request, "/setup/disconnected")).cardsAdded).toBe(0);
    await expect(page.locator('[data-message-kind="clot"]').filter({ hasText: "is not signed in; connect it in Settings, Integrations" })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('[data-message-kind="clot"]').filter({ hasText: "set up by the daemon itself" })).toBeVisible();
    await expect(page.locator("main input[type=password]")).toHaveCount(0);
  });

  test(`MV-05 denial (${size.name}): the folded line names it, nothing is written and nothing comes back`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-05");
    const c = card(page);
    await radio(c, "Deny").check({ force: true });
    await confirm(c).click();
    await expect(outcome(page, "Declined “Check freight while browsing suppliers”. Nothing changed.")).toBeVisible();
    await page.reload();
    await expect(outcome(page, "Declined “Check freight while browsing suppliers”.")).toBeVisible();
    await control(request, "/audit/advance", { ms: 301_000 });
    const box = page.getByLabel("Message home");
    await box.fill("Stop suggesting this");
    await box.press("Enter");
    await expect.poll(async () => (await control(request, "/improve/state")).suppressions.home).toEqual(["browser-freight"]);
    expect((await control(request, "/setup/replay-evidence")).refused).toContain("stop suggesting");
    const after = await state(request);
    expect(after.extensions).toEqual([]);
    expect(after.cards).toBe(0);
    await expect(page.locator("[data-proposal-choice]")).toHaveCount(0);
  });
}

test("Settings says which Clots were left out of a rule every Clot has", async ({ page, request }) => {
  await control(request, "/setup/exclude", { name: "Bash(npm *publish*)" });
  await gotoLive(page, "/settings/permissions");
  await expect(page.getByText("Not for home")).toBeVisible();
  await control(request, "/setup/reset");
});
