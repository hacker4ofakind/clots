import { expect, test, type Page } from "@playwright/test";
import { clearFailures, control, expectNoSeriousViolations, expectSameLayout, failRoute, gotoLive } from "./helpers";

// Every settings page that loads on the client: a skeleton shaped like the page while it loads, and a panel with Retry when the first
// load fails. One table of pages; each page's task adds its row. `route` is the fake daemon's route pattern that the control fails.

interface Row {
  name: string;
  path: string;
  /** The route that makes the page fail. */
  route: string;
  /** What the page's header is. */
  header: string;
  /** The page's own control: it exists only once the page has loaded. */
  loaded: (page: Page) => Promise<void>;
  /** Waits for everything the layout check measures against (the General page also waits for its Claude row). */
  ready: (page: Page) => Promise<void>;
  /** What stands in for the page's content when its load failed: the panel's place. */
  failedIn?: (page: Page) => ReturnType<Page["locator"]>;
  /** Headings compared by the layout check; unset means all of them. */
  only?: string[];
  /** Whether the page has a Save button (it is disabled until the form is there). */
  hasSave: boolean;
}

const panel = (page: Page) => page.getByRole("alert").filter({ has: page.getByRole("button", { name: /Retry/ }) });
const SENTENCE = "Couldn't load this page.";
const saveButton = (page: Page) => page.getByRole("button", { name: "Save", exact: true });

const PAGES: Row[] = [
  {
    name: "General",
    path: "/settings/general",
    route: "/settings/general",
    header: "General",
    loaded: (page) => expect(page.locator("#workers")).toBeVisible({ timeout: 15_000 }),
    ready: async (page) => {
      await expect(saveButton(page)).toBeEnabled();
      await expect(page.locator("[data-claude-account]")).toBeVisible();
    },
    hasSave: true,
  },
  {
    name: "Schedule",
    path: "/settings/schedule",
    route: "/settings/schedule",
    header: "Schedule",
    loaded: (page) => expect(page.locator("#lead-in-percent")).toBeVisible({ timeout: 15_000 }),
    ready: (page) => expect(saveButton(page)).toBeEnabled(),
    hasSave: true,
  },
];

test.beforeEach(async ({ request }) => {
  await clearFailures(request);
  await control(request, "/config-reset");
});
test.afterEach(async ({ request }) => clearFailures(request));

test("the fake daemon's /fail control makes a route answer 500 and puts it right again", async ({ page, request }) => {
  await page.goto("/settings/general");
  const status = () => page.evaluate(async () => (await fetch("/api/d/settings/general")).status);
  expect(await status()).toBe(200);
  await failRoute(request, "/settings/general", "error");
  expect(await status()).toBe(500);
  await failRoute(request, "/settings/general", null);
  expect(await status()).toBe(200);
});

for (const row of PAGES) {
  test.describe(row.name, () => {
    test("a failed load shows the header and the panel with the readable sentence, and no form", async ({ page, request }) => {
      await failRoute(request, row.route, "error");
      await page.goto(row.path);
      await expect(page.getByRole("heading", { name: row.header, level: 1 })).toBeVisible();
      await expect(panel(page)).toContainText(SENTENCE);
      if (row.hasSave) await expect(saveButton(page)).toBeDisabled();
      await expect(page.getByRole("status", { name: `Loading ${row.header}` })).toHaveCount(0);
      await expect(page.locator("form input, form [role=combobox]")).toHaveCount(0);
    });

    test("Retry after the route is put right shows the page and removes the panel", async ({ page, request }) => {
      await failRoute(request, row.route, "error");
      // The stream's own first resync reloads a page: let it fail too, and answer late, so the click is the one that recovers it.
      await gotoLive(page, row.path);
      await expect(panel(page)).toBeVisible();
      await failRoute(request, row.route, "slow", 1500);
      await page.getByRole("button", { name: "Retry" }).click();
      await expect(page.getByRole("button", { name: "Retrying…" })).toBeDisabled();
      await row.loaded(page);
      await expect(panel(page)).toHaveCount(0);
      if (row.hasSave) await expect(saveButton(page)).toBeEnabled();
    });

    test("a page that failed shows its data again when the stream resyncs, with no click", async ({ page, request }) => {
      await failRoute(request, row.route, "error");
      await gotoLive(page, row.path);
      await expect(panel(page)).toBeVisible();
      await failRoute(request, row.route, null);
      // The daemon dies and comes back: the stream reconnects and the app resyncs.
      await control(request, "/kill");
      await control(request, "/start");
      await row.loaded(page);
      await expect(panel(page)).toHaveCount(0);
    });

    test("the skeleton and the loaded page put each heading at the same y", async ({ page, request }) => {
      await expectSameLayout(page, request, { path: row.path, route: row.route, label: row.header, ready: row.ready, only: row.only });
    });

    for (const scheme of ["light", "dark"] as const) {
      test(`the panel and the skeleton have no serious accessibility violations (${scheme})`, async ({ page, request }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await failRoute(request, row.route, "error");
        await page.goto(row.path);
        await expect(panel(page)).toBeVisible();
        await expectNoSeriousViolations(page);
        await failRoute(request, row.route, "slow", 4000);
        await page.reload();
        await expect(page.getByRole("status", { name: `Loading ${row.header}` })).toBeVisible();
        await expectNoSeriousViolations(page);
      });
    }
  });
}

test.describe("General and Schedule keep what is on screen", () => {
  test("a failed reload leaves the form and its unsaved edits as they are, with no panel", async ({ page, request }) => {
    await gotoLive(page, "/settings/general");
    await expect(page.locator("#workers")).toBeVisible();
    await page.locator("#workers").fill("7");
    await failRoute(request, "/settings/general", "error");
    await control(request, "/kill");
    await control(request, "/start");
    // The stream is back, and so the page has resynced against the failing route. Wait until the app reaches the daemon again too, so
    // the next test does not start on a connection the restart broke.
    await expect.poll(() => page.evaluate(async () => (await fetch("/api/d/clots")).status), { timeout: 30_000 }).toBe(200);
    await page.waitForTimeout(2000);
    await expect(page.locator("#workers")).toHaveValue("7");
    await expect(panel(page)).toHaveCount(0);
    await expect(page.getByText("Couldn't refresh this page.")).toHaveCount(0);
  });
});
