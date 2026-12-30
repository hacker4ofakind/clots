import { expect, test, type Locator, type Page } from "@playwright/test";
import { clearFailures, control, expectNoSeriousViolations, gotoLive, improve } from "./helpers";

// Project changes, against the fake daemon's real cards, queue and coordinator over a scripted GitHub (e2e/fake-project.mts).
// Each test's state is set up by one control, so that the same state can be held open for a person or another browser.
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

type Request = Parameters<typeof control>[0];
const card = (page: Page) => page.locator("[data-ask-id]").last();
const outcome = (page: Page, text: string | RegExp) => page.locator("[data-ask-outcome]").filter({ hasText: text });
const radio = (c: Locator, name: "Deny" | "Apply to this project" | "Cancel the change") => c.getByRole("radio", { name });
const confirm = (c: Locator) => c.getByRole("button", { name: "Confirm" });
const file = (c: Locator, path: string) => c.locator(`[data-project-file="${path}"]`);
const receipt = (page: Page) => page.locator("[data-publication]").first();
const recap = (page: Page) => page.getByRole("button", { name: "New session. Recap of the previous one" });
const heights = (c: Locator) => c.locator("[data-option]").evaluateAll((rows) => rows.map((row) => Math.round(row.getBoundingClientRect().height)));
const state = (request: Request) => control(request, "/project/state");
const reply = (page: Page, text: string | RegExp) => page.locator('[data-message-kind="clot"]').filter({ hasText: text });

async function say(page: Page, text: string): Promise<void> {
  const box = page.getByLabel("Message home");
  await box.fill(text);
  await box.press("Enter");
}

async function open(page: Page, request: Request, name: string): Promise<void> {
  expect(await control(request, "/project/scenario", { name })).toEqual({ ok: true });
  await gotoLive(page, "/c/home");
  await expect(card(page)).toBeVisible({ timeout: 30_000 });
}

async function approve(c: Locator, name: "Apply to this project" | "Cancel the change" = "Apply to this project"): Promise<void> {
  await radio(c, name).check({ force: true });
  await confirm(c).click();
}

for (const size of WIDTHS) {
  test(`MV-01 one decision (${size.name}): one labelled diff, its route, nothing picked, one queued receipt`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-01");
    const c = card(page);
    await expect(c.getByRole("radio")).toHaveCount(2);
    for (const name of ["Deny", "Apply to this project"] as const) await expect(radio(c, name)).not.toBeChecked();
    await expect(confirm(c)).toBeDisabled();
    await expect(c.locator('[data-option="project"]')).toHaveClass(/bg-primary-soft/);
    await expect(c.locator("[data-project-file]")).toHaveCount(1);
    await expect(file(c, "CLAUDE.md").locator('[data-diff-line="added"]').filter({ hasText: "For Clots:" })).toHaveCount(1);
    await expect(c.locator("[data-project-audience]")).toContainText("What is meant for Clots is labelled");
    await expect(c.locator("[data-project-route]")).toContainText("octo/widgets");
    await expect(c.locator("[data-project-conditions]")).toContainText("A separate pull request into main");
    await expect(c.locator("[data-project-timing]")).toContainText("Waits for pull request #1, 12 hours at most.");
    // The reasons are apart from what is published.
    await expect(c.locator("[data-project-files]")).not.toContainText("You corrected this twice.");
    const before = await heights(c);
    await radio(c, "Deny").focus();
    await page.keyboard.press("Space");
    await expect(radio(c, "Deny")).toBeChecked();
    await page.keyboard.press("ArrowDown");
    await expect(radio(c, "Apply to this project")).toBeChecked();
    expect(await heights(c)).toEqual(before);
    expect(await c.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await expectNoSeriousViolations(page);
    await confirm(c).focus();
    await page.keyboard.press("Enter");
    await expect(receipt(page)).toHaveAttribute("data-publication", "deferred", { timeout: 20_000 });
    await expect(receipt(page)).toContainText("“Say how tests and Clots work here” ·");
    expect((await control(request, "/project/replay")).status).toBe("gone");
    const after = await state(request);
    expect(after.queue).toHaveLength(1);
    expect(after.writes).toEqual([]);
    await expect(page.locator("[data-publication]")).toHaveCount(1);
  });

  test(`MV-02 a long move (${size.name}): discussed and revised, the old answer fails, both paths go together`, async ({ browser, request }) => {
    const context = await browser.newContext({ viewport: size, hasTouch: true, baseURL: "http://localhost:3100", extraHTTPHeaders: { "tailscale-user-login": "owner@example.com" } });
    const page = await context.newPage();
    await open(page, request, "MV-02");
    const c = card(page);
    await radio(c, "Apply to this project").check({ force: true });
    const discuss = c.getByRole("button", { name: /^Discuss/ });
    await discuss.click();
    await page.keyboard.press("Escape");
    await expect(discuss).toBeFocused();
    await discuss.click();
    // On a touch screen Enter starts a new line, so the message is sent with its button.
    await page.getByLabel("Message home").fill("Add a warning before the steps");
    await page.getByRole("button", { name: "Send" }).tap();
    const next = card(page);
    await expect(next.locator("[data-project-files]")).toContainText("Stop when a migration fails.", { timeout: 20_000 });
    await expect(radio(next, "Apply to this project")).not.toBeChecked();
    await expect(confirm(next)).toBeDisabled();
    expect((await control(request, "/project/replay")).status).toBe("gone");
    expect((await state(request)).writes).toEqual([]);
    const moved = "docs/how-releases-are-prepared/checklist-for-a-release-with-a-database-migration-and-two-regions.md";
    await expect(file(next, moved)).toContainText(`Moved: docs/release.md to ${moved}`);
    await expect(file(next, "docs/release.md")).toHaveCount(0);
    await expect(file(next, "CLAUDE.md").locator('[data-diff-line="added"]')).toContainText(moved);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await next.locator('[data-option="project"]').tap();
    await confirm(next).tap();
    await expect(receipt(page)).toHaveAttribute("data-publication", "pr_open", { timeout: 20_000 });
    const commits = (await state(request)).writes.filter((w: string) => w.startsWith("commitOn"));
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatch(/\+CLAUDE\.md \+docs\/how-releases\S+ -docs\/release\.md$/);
    await context.close();
  });

  test(`MV-03 a repository skill (${size.name}): denied, stopped, and back only once resumed with something new`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-03");
    const c = card(page);
    await expect(c.locator("[data-project-file]")).toHaveCount(2);
    await expect(file(c, ".claude/skills/triage/references/labels.md")).toContainText("New file");
    await radio(c, "Deny").check({ force: true });
    await confirm(c).click();
    await expect(outcome(page, "Declined “How issues are triaged”. Nothing changed.")).toBeVisible();
    expect((await control(request, "/project/repeat")).refused).toContain("turned this down for the project");
    await say(page, "Stop suggesting that");
    await expect(reply(page, "no more suggestions about that part of the project")).toBeVisible({ timeout: 20_000 });
    expect((await control(request, "/project/fresh", { text: "Issues are still not labelled." })).refused).toContain("no more suggestions");
    await say(page, "You may suggest that again");
    await expect(reply(page, "I may suggest changes there again")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("[data-proposal-choice]")).toHaveCount(0);
    expect((await control(request, "/project/fresh", { text: "Yesterday three issues had no label at all." })).ref).toBeDefined();
    await expect(radio(card(page), "Apply to this project")).not.toBeChecked();
    expect((await state(request)).writes).toEqual([]);
  });

  test(`MV-04 a related pull request (${size.name}): its own commit there, failed checks, then merged and seen on the branch`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-04");
    const c = card(page);
    await expect(c.locator("[data-project-route]").getByRole("link", { name: "#1 Add the install flag" })).toHaveAttribute("href", "https://github.com/octo/widgets/pull/1");
    await expect(c.locator("[data-project-route]")).toContainText("It documents the flag this pull request adds.");
    await approve(c);
    await expect(receipt(page)).toHaveAttribute("data-publication", "pr_open", { timeout: 20_000 });
    expect((await state(request)).writes).toEqual(["commitOn clot/install-flag: +docs/setup.md"]);
    await control(request, "/kill");
    await control(request, "/project/checks", { state: "failed" });
    await control(request, "/start");
    await expect(receipt(page)).toHaveAttribute("data-publication", "blocked", { timeout: 40_000 });
    await expect(receipt(page)).toContainText("Blocked in pull request #1");
    await control(request, "/project/checks", { state: "passed" });
    await control(request, "/project/merge");
    await expect(receipt(page)).toContainText("In main", { timeout: 40_000 });
    // One change, one line with one link: the chat does not say it again underneath.
    await expect(page.locator("[data-publication]")).toHaveCount(1);
    await expect(page.locator(`[data-pull="1"]:not([data-project-route] a)`)).toHaveCount(1);
    await expect(page.getByText("A checkout that is already open")).toHaveCount(0);
    expect((await state(request)).main["docs/setup.md"]).toContain("--flag");
  });

  test(`MV-05 closing meanwhile (${size.name}): the session closes on time, the card is answered later, history tells the truth`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-05");
    await control(request, "/project/advance", { ms: 301_000 });
    await expect(recap(page)).toHaveCount(1, { timeout: 20_000 });
    await approve(card(page));
    await expect(receipt(page)).toHaveAttribute("data-publication", "deferred", { timeout: 20_000 });
    await expect(receipt(page)).toContainText(/until \d{4}-\d\d-\d\d \d\d:\d\d UTC at most/);
    await say(page, "What did you improve recently?");
    await expect(reply(page, "waiting for other work into")).toBeVisible({ timeout: 20_000 });
    await control(request, "/project/clear");
    await control(request, "/project/merge");
    await expect(receipt(page)).toContainText("In main", { timeout: 20_000 });
    await say(page, "What did you improve recently?");
    await expect(reply(page, "holds it now")).toBeVisible({ timeout: 20_000 });
  });

  test(`MV-14 a protected branch (${size.name}): no permission and no merge are told apart, and nothing takes another way`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-14");
    await expect(card(page).locator("[data-project-conditions]")).not.toContainText("directly");
    await expect(card(page).locator('[data-proposal-consequence="project"]')).toContainText("once you allow it again as your rule Clots(project_publish_*) asks.");
    await approve(card(page));
    const ask = page.getByRole("region", { name: "Publish “Say that setup runs twice”?" });
    await expect(ask).toBeVisible({ timeout: 20_000 });
    await ask.getByRole("button", { name: "Decline" }).click();
    await expect(receipt(page)).toHaveAttribute("data-publication", "declined", { timeout: 20_000 });
    expect((await state(request)).writes).toEqual([]);
    await say(page, "What did you improve recently?");
    await expect(reply(page, "You declined the permission to publish it")).toBeVisible({ timeout: 20_000 });

    await open(page, request, "MV-14-closed");
    await approve(card(page));
    await expect(receipt(page)).toHaveAttribute("data-publication", "pr_open", { timeout: 20_000 });
    await control(request, "/project/close");
    await expect(receipt(page)).toContainText("Closed without merging", { timeout: 20_000 });
    await say(page, "What did you improve recently?");
    await expect(reply(page, "was closed without being merged")).toBeVisible({ timeout: 20_000 });
    await control(request, "/project/advance", { ms: 13 * 3_600_000 });
    expect((await state(request)).writes.filter((w: string) => w.startsWith("commitOn"))).toHaveLength(1);
  });

  test(`MV-16 what no line shows (${size.name}): emptiness, endings, spaces and moves are said in words`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-16");
    const c = card(page);
    await expect(file(c, "docs/empty.md")).toContainText("Removed: docs/empty.md");
    await expect(file(c, "docs/empty.md")).toContainText("The file is empty, and it goes.");
    await expect(file(c, "docs/placeholder.md")).toContainText("There is no such file now. The new one is empty.");
    await expect(file(c, "docs/newline.md")).toContainText("The newline at the end of the file goes.");
    await expect(file(c, "docs/spaces.md")).toContainText("Only the spaces at the end change on line 2.");
    await expect(file(c, "docs/spaces.md").locator('[data-diff-line="removed"]')).toContainText("spaces.··");
    await expect(file(c, "docs/endings.md")).toContainText("from mixed to Unix (LF)");
    await expect(file(c, "docs/new-name.md")).toContainText("Moved: docs/old-name.md to docs/new-name.md");
    await expect(c.getByRole("group", { name: "Changed docs/spaces.md" })).toBeVisible();
    // A diff can be reached and scrolled with the keyboard.
    await c.getByRole("group", { name: "Changed docs/spaces.md" }).focus();
    await expect(c.getByRole("group", { name: "Changed docs/spaces.md" })).toBeFocused();
    await expectNoSeriousViolations(page);
  });

  test(`MV-17 a permission (${size.name}): one yes resumes it once with no turn, and none at all leaves it unpublished`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-17");
    await approve(card(page));
    const ask = page.getByRole("region", { name: "Publish “Say that setup runs twice”?" });
    await expect(ask).toBeVisible({ timeout: 20_000 });
    await expect(receipt(page)).toContainText("Waiting for your permission");
    await say(page, "/close");
    await expect(recap(page)).toHaveCount(1, { timeout: 30_000 });
    // Opened again and live: a click before the page is ready would go nowhere.
    await gotoLive(page, "/c/home");
    await expect(ask).toBeVisible();
    await expect(ask).toContainText("octo/widgets");
    await ask.getByRole("button", { name: "Publish" }).click();
    await expect(ask).toHaveCount(0);
    const box = page.getByLabel("Message home");
    await box.focus();
    await expect(receipt(page)).toHaveAttribute("data-publication", "pr_open", { timeout: 20_000 });
    // The line changed by itself, and the focus stayed where the user had put it.
    await expect(box).toBeFocused();
    const link = receipt(page).getByRole("link", { name: "Pull request #1" });
    await expect(link).toHaveAttribute("href", "https://github.com/octo/widgets/pull/1");
    await link.focus();
    await expect(link).toBeFocused();
    const after = await state(request);
    expect(after.turns).toBe(0);
    expect(after.writes.filter((w: string) => w.startsWith("commitOn"))).toHaveLength(1);

    await open(page, request, "MV-17");
    await approve(card(page));
    await expect(ask).toBeVisible({ timeout: 20_000 });
    await control(request, "/project/expire");
    await expect(receipt(page)).toHaveAttribute("data-publication", "expired", { timeout: 20_000 });
    await control(request, "/project/restart");
    await expect(ask).toHaveCount(0);
    expect((await state(request)).writes).toEqual([]);
    await say(page, "Try publishing it again");
    await expect(ask).toBeVisible({ timeout: 20_000 });
  });

  test(`how it is published (${size.name}): spelled out the first time, then behind a button for touch and keys`, async ({ browser, request }) => {
    const context = await browser.newContext({ viewport: size, hasTouch: true, baseURL: "http://localhost:3100", extraHTTPHeaders: { "tailscale-user-login": "owner@example.com" } });
    const page = await context.newPage();
    await open(page, request, "MV-18");
    // MV-18 has a change approved already, so the next card keeps it short.
    await control(request, "/project/clear");
    await expect(receipt(page)).toHaveAttribute("data-publication", "pr_open", { timeout: 20_000 });
    await confirm(card(page)).waitFor();
    await radio(card(page), "Cancel the change").check({ force: true });
    await confirm(card(page)).click();
    const next = card(page);
    await expect(next.getByRole("heading", { name: /^Add a commit that undoes/ })).toBeVisible({ timeout: 20_000 });
    await expect(next.locator("[data-project-conditions]")).toHaveCount(0);
    const how = next.getByRole("button", { name: "How it is published" });
    await how.tap();
    await expect(page.locator("[data-project-conditions]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(how).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-project-conditions]")).toBeVisible();
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test(`an undo (${size.name}): its lines and messages say that the change is taken back`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-01");
    await approve(card(page));
    await expect(receipt(page)).toHaveAttribute("data-publication", "deferred", { timeout: 20_000 });
    await control(request, "/project/clear");
    await expect(receipt(page)).toHaveAttribute("data-publication", "pr_open", { timeout: 20_000 });
    await control(request, "/project/merge");
    await expect(receipt(page)).toHaveAttribute("data-publication", "available", { timeout: 20_000 });
    await say(page, "undo that");
    await expect(card(page).getByRole("heading", { name: "Undo “Say how tests and Clots work here”?" })).toBeVisible({ timeout: 20_000 });
    await approve(card(page));
    const lines = page.locator("[data-publication]");
    await expect(lines.filter({ hasText: /Undo: in pull request #\d+/ })).toHaveCount(1, { timeout: 20_000 });
    await control(request, "/project/merge");
    await expect(lines.filter({ hasText: "Undone in main" })).toHaveCount(1, { timeout: 20_000 });
    // The first change's own line follows too.
    await expect(receipt(page)).toHaveText(/· Undone \(#\d+\)$/);
  });

  test(`MV-18 a late cancellation (${size.name}): the claim wins, and undoing it is another card with nothing picked`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await open(page, request, "MV-18");
    const c = card(page);
    await expect(c.getByRole("heading", { name: "Cancel “Say that setup runs twice”?" })).toBeVisible();
    await expect(c.locator('[data-proposal-consequence="project"]')).toContainText("Nothing of it was published");
    await radio(c, "Cancel the change").check({ force: true });
    await control(request, "/project/clear");
    await expect(receipt(page)).toHaveAttribute("data-publication", "pr_open", { timeout: 20_000 });
    await confirm(c).click();
    await expect(outcome(page, "Not cancelled: Clots had already started publishing")).toBeVisible({ timeout: 20_000 });
    const next = card(page);
    await expect(next.getByRole("heading", { name: "Add a commit that undoes “Say that setup runs twice”?" })).toBeVisible({ timeout: 20_000 });
    await expect(radio(next, "Apply to this project")).not.toBeChecked();
    await expect(next.locator('[data-proposal-consequence="project"]')).toContainText("Adds a commit to pull request #2");
    await radio(next, "Deny").check({ force: true });
    await confirm(next).click();
    await expect(outcome(page, "The change stays as it was.")).toBeVisible();
    const after = await state(request);
    expect(after.writes.filter((w: string) => w.startsWith("commitOn"))).toHaveLength(1);
    expect(after.queue.some((q: { phase: string }) => q.phase === "pr_open")).toBe(true);
  });
}
