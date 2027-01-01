import { expect, test, type Page } from "@playwright/test";
import { control, expectNoSeriousViolations, gotoLive } from "./helpers";

// Settings, Models: what each kind of work runs on, and signing in to ChatGPT with a code.

test.beforeEach(async ({ request }) => {
  await control(request, "/config-reset");
  await control(request, "/chatgpt/set", { state: "unused" });
});
test.afterEach(async ({ request }) => {
  await control(request, "/chatgpt/set", { state: "unused" });
  await control(request, "/config-reset");
});

const chatgpt = (page: Page) => page.locator("section").filter({ has: page.getByRole("heading", { name: "ChatGPT", exact: true }) });
const claude = (page: Page) => page.locator("section").filter({ has: page.getByRole("heading", { name: "Claude", exact: true }) });
const row = (page: Page) => page.locator("[data-chatgpt-account]");
const dialog = (page: Page) => page.getByRole("dialog", { name: "Sign in to ChatGPT" });
const pick = async (page: Page, plan: Page | ReturnType<typeof claude>, field: string, option: string) => {
  await plan.getByRole("combobox", { name: field }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
};

test("a model and an effort are chosen, saved and still there after a reload", async ({ page }) => {
  await page.goto("/settings/models");
  await expect(claude(page).getByRole("combobox", { name: "Main chat, model" })).toHaveText("Opus 5.6");
  await pick(page, claude(page), "Main chat, model", "Sonnet 5.6");
  await pick(page, claude(page), "Hard worker, effort", "Extra high");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.reload();
  await expect(claude(page).getByRole("combobox", { name: "Main chat, model" })).toHaveText("Sonnet 5.6");
  await expect(claude(page).getByRole("combobox", { name: "Hard worker, effort" })).toHaveText("Extra high");
  await expect(claude(page).getByRole("combobox", { name: "Everyday worker, effort" })).toHaveText("Medium");
});

test("a choice made while a save is on its way stays, and is not saved yet", async ({ page }) => {
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/d/settings/models", async (route) => {
    if (route.request().method() === "PUT") await held;
    await route.continue();
  });
  await page.goto("/settings/models");
  await pick(page, claude(page), "Light worker, model", "Haiku 5.5");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await pick(page, claude(page), "Hard worker, effort", "High");
  answer();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(claude(page).getByRole("combobox", { name: "Hard worker, effort" })).toHaveText("High");
  await page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Schedule" }).click();
  await expect(page.getByRole("alertdialog", { name: "Leave without saving?" })).toBeVisible();
});

test("a choice taken back while its save is on its way stays taken back, even when the page reloads its data first", async ({ page }) => {
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  let saved = () => {};
  const applied = new Promise<void>((resolve) => (saved = resolve));
  await page.route("**/api/d/settings/models", async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    // The daemon has it, and the page hears of that before it hears the answer.
    const response = await route.fetch();
    saved();
    await held;
    await route.fulfill({ response });
  });
  await gotoLive(page, "/settings/models");
  await pick(page, claude(page), "Light worker, model", "Haiku 5.5");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await pick(page, claude(page), "Light worker, model", "Sonnet 5.6");
  await applied;
  const reloaded = page.waitForResponse((r) => r.url().endsWith("/settings/models") && r.request().method() === "GET");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await reloaded;
  answer();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(claude(page).getByRole("combobox", { name: "Light worker, model" })).toHaveText("Sonnet 5.6");
});

test("the answer to a save from before a sign-out does not sign the row in again", async ({ page, request }) => {
  await control(request, "/chatgpt/set", { state: "signed-in" });
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/d/settings/models", async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.goto("/settings/models");
  await pick(page, claude(page), "Light worker, model", "Haiku 5.5");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await row(page).getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("alertdialog", { name: "Sign out of ChatGPT?" }).getByRole("button", { name: "Sign out" }).click();
  await expect(row(page)).toContainText("Not signed in");
  answer();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(row(page)).toContainText("Not signed in");
});

test("a reading of the plan's use shows on the open page, beside an edit that is not saved", async ({ page, request }) => {
  await control(request, "/chatgpt/set", { state: "signed-in" });
  await gotoLive(page, "/settings/models");
  await pick(page, claude(page), "Light worker, model", "Haiku 5.5");
  await expect(row(page)).toContainText("5-hour usage 8%");
  await control(request, "/chatgpt/usage", { percent: 31 });
  await expect(row(page)).toContainText("5-hour usage 31%");
  await expect(claude(page).getByRole("combobox", { name: "Light worker, model" })).toHaveText("Haiku 5.5");
});

test("a page load asked for before a sign-out does not sign the row in again", async ({ page, request }) => {
  await control(request, "/chatgpt/set", { state: "signed-in" });
  await gotoLive(page, "/settings/models");
  await expect(row(page)).toContainText("Signed in as");
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  let first = true;
  let caught = () => {};
  const old = new Promise<void>((resolve) => (caught = resolve));
  await page.route("**/api/d/settings/models", async (route) => {
    const response = await route.fetch();
    if (!first) return route.fulfill({ status: 500, body: "{}" });
    first = false;
    caught();
    await held;
    await route.fulfill({ response });
  });
  await control(request, "/chatgpt/usage", { percent: 9 });
  await old;
  await row(page).getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("alertdialog", { name: "Sign out of ChatGPT?" }).getByRole("button", { name: "Sign out" }).click();
  await expect(row(page)).toContainText("Not signed in");
  const answered = page.waitForResponse((r) => r.url().endsWith("/settings/models") && r.status() === 200);
  answer();
  await answered;
  await page.waitForTimeout(300);
  await expect(row(page)).toContainText("Not signed in");
});

test("a hand edit made while a save's answer is on its way is not lost", async ({ page, request }) => {
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  let saved = () => {};
  const applied = new Promise<void>((resolve) => (saved = resolve));
  await page.route("**/api/d/settings/models", async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    const response = await route.fetch();
    saved();
    await held;
    await route.fulfill({ response });
  });
  await gotoLive(page, "/settings/models");
  await pick(page, claude(page), "Light worker, model", "Haiku 5.5");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await applied;
  const reloaded = page.waitForResponse((r) => r.url().endsWith("/settings/models") && r.request().method() === "GET");
  await control(request, "/config-write", { patch: { models: { claude: { light: { model: "haiku", effort: "low" }, hard: { model: "opus", effort: "xhigh" } } } } });
  await reloaded;
  answer();
  await expect(claude(page).getByRole("combobox", { name: "Hard worker, effort" })).toHaveText("Extra high");
  await expect(claude(page).getByRole("combobox", { name: "Light worker, model" })).toHaveText("Haiku 5.5");
});

test("a main chat is offered no model that runs workers only", async ({ page }) => {
  await page.goto("/settings/models");
  await claude(page).getByRole("combobox", { name: "Main chat, model" }).click();
  await expect(page.getByRole("option")).toHaveText(["Opus 5.6", "Sonnet 5.6"]);
  await page.keyboard.press("Escape");
  await claude(page).getByRole("combobox", { name: "Light worker, model" }).click();
  await expect(page.getByRole("option")).toHaveText(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5"]);
});

test("leaving with a choice that is not saved asks first", async ({ page }) => {
  await page.goto("/settings/models");
  await pick(page, claude(page), "Light worker, model", "Haiku 5.5");
  await page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Schedule" }).click();
  await page.getByRole("alertdialog", { name: "Leave without saving?" }).getByRole("button", { name: "Keep editing" }).click();
  await expect(claude(page).getByRole("combobox", { name: "Light worker, model" })).toHaveText("Haiku 5.5");
});

test("a hand edit shows without a reload, a bad one says so, and putting it right clears that", async ({ page, request }) => {
  await gotoLive(page, "/settings/models");
  const light = claude(page).getByRole("combobox", { name: "Light worker, model" });
  await expect(light).toHaveText("Sonnet 5.6");
  await control(request, "/config-write", { patch: { models: { claude: { light: { model: "haiku", effort: "low" } } } } });
  await expect(light).toHaveText("Haiku 5.5");
  const problem = page.getByRole("alert").filter({ hasText: "could not be used" });
  await control(request, "/config-write", { patch: { models: { claude: { light: { model: "nope", effort: "low" } } } } });
  await expect(problem).toBeVisible();
  await expect(light).toHaveText("Haiku 5.5");
  await control(request, "/config-write", { patch: { models: { claude: { light: { model: "haiku", effort: "low" } } } } });
  await expect(problem).toHaveCount(0);
});

test("with no Clot on ChatGPT the section says how to try it, and offers nothing else", async ({ page }) => {
  await page.goto("/settings/models");
  await expect(row(page)).toContainText("Not in use");
  await expect(row(page)).toContainText("No Clot runs on a ChatGPT plan.");
  await expect(chatgpt(page).getByRole("button")).toHaveCount(0);
  await expect(chatgpt(page).getByRole("combobox")).toHaveCount(0);
});

test("signing in shows a code, survives closing the dialog, and ends signed in", async ({ page, request }) => {
  await control(request, "/chatgpt/set", { state: "signed-out" });
  await page.goto("/settings/models");
  await expect(row(page)).toContainText("Not signed in");
  await row(page).getByRole("button", { name: "Sign in", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Get a code" }).click();
  const code = dialog(page).locator("code");
  await expect(code).toHaveText(/^ABCD-\d{5}$/);
  const shown = (await code.textContent())!;
  await expect(dialog(page).getByRole("link", { name: "Open ChatGPT" })).toHaveAttribute("href", "https://auth.openai.com/codex/device");
  await expectNoSeriousViolations(page);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await row(page).getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(code).toHaveText(shown);
  await control(request, "/chatgpt/finish", { status: "complete" });
  await expect(dialog(page).getByText("Signed in", { exact: true })).toBeVisible();
  await expect(dialog(page)).toHaveCount(0, { timeout: 5000 });
  await expect(row(page)).toContainText("Signed in as owner@example.com5-hour usage 8%");
  await expect(row(page).getByRole("button", { name: "Sign in again" })).toBeVisible();
});

test("a code that ran out says so and gives way to a new one", async ({ page, request }) => {
  await control(request, "/chatgpt/set", { state: "signed-out" });
  await page.goto("/settings/models");
  await row(page).getByRole("button", { name: "Sign in", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Get a code" }).click();
  await expect(dialog(page).locator("code")).toBeVisible();
  await control(request, "/chatgpt/finish", { status: "expired" });
  await expect(dialog(page).getByText("The code ran out. Get a new one.")).toBeVisible();
  await dialog(page).getByRole("button", { name: "Get a code" }).click();
  await expect(dialog(page).locator("code")).toBeVisible();
});

test("signing out asks first, and an edit that is not saved stays", async ({ page, request }) => {
  await control(request, "/chatgpt/set", { state: "signed-in" });
  await page.goto("/settings/models");
  await pick(page, chatgpt(page), "Hard worker, model", "GPT-6.1 Terra");
  await row(page).getByRole("button", { name: "Sign out" }).click();
  const ask = page.getByRole("alertdialog", { name: "Sign out of ChatGPT?" });
  await expect(ask).toContainText("Truecast waits until you sign in again.");
  await ask.getByRole("button", { name: "Sign out" }).click();
  await expect(row(page)).toContainText("Not signed in");
  await expect(chatgpt(page).getByRole("combobox", { name: "Hard worker, model" })).toHaveText("GPT-6.1 Terra");
});

test("an engine that cannot start says why", async ({ page, request }) => {
  await control(request, "/chatgpt/set", { state: "failed", reason: "the image clots-engine:dev is missing" });
  await page.goto("/settings/models");
  await expect(row(page)).toContainText("The engine can't start");
  await expect(row(page)).toContainText("the image clots-engine:dev is missing");
  await expect(row(page).getByRole("button")).toHaveCount(0);
});

for (const scheme of ["light", "dark"] as const)
  test(`the page has no serious accessibility violations (${scheme})`, async ({ page, request }) => {
    await control(request, "/chatgpt/set", { state: "signed-in" });
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/settings/models");
    await expect(chatgpt(page).getByRole("combobox", { name: "Main chat, model" })).toBeVisible();
    await expectNoSeriousViolations(page);
  });
