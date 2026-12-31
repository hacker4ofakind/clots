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
  /** Waits for what the skeleton only shows once the page has hydrated (the Import picker draws nothing until then). */
  hydrated?: (page: Page) => Promise<void>;
  /** Waits for everything the layout check measures against (the General page also waits for its Claude row). */
  ready: (page: Page) => Promise<void>;
  /** The routes held back for the layout check, when the page loads from more than one (default: `route`). */
  layoutRoutes?: string[];
  /** Headings compared by the layout check; unset means all of them. */
  only?: string[];
  /** Whether the page has a Save button (it is disabled until the form is there). */
  hasSave: boolean;
}

const panels = (page: Page) => page.getByRole("alert").filter({ has: page.getByRole("button", { name: /Retry/ }) });
const panel = (page: Page) => panels(page).first();
const SENTENCE = "Couldn't load this page.";
const saveButton = (page: Page) => page.getByRole("button", { name: "Save", exact: true });

const PAGES: Row[] = [
  {
    name: "General",
    path: "/settings/general",
    route: "/settings/general",
    header: "General",
    loaded: (page) => expect(page.locator("#workers")).toBeVisible({ timeout: 15_000 }),
    ready: (page) => expect(saveButton(page)).toBeEnabled(),
    hasSave: true,
  },
  {
    name: "Models",
    path: "/settings/models",
    route: "/settings/models",
    header: "Models",
    loaded: (page) => expect(page.locator("#claude-main")).toBeVisible({ timeout: 15_000 }),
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
  {
    name: "Integrations",
    path: "/settings/integrations",
    route: "/integrations",
    header: "Integrations",
    loaded: (page) => expect(page.getByRole("button", { name: "Edit lukas@tady.ch" })).toBeVisible({ timeout: 15_000 }),
    ready: (page) => expect(page.getByRole("button", { name: "Add inbox" })).toBeEnabled({ timeout: 15_000 }),
    // The Keys section sits below a section whose presence depends on the data (MCP servers), so only the two above it are compared.
    only: ["Inboxes", "Composio"],
    layoutRoutes: ["/integrations", "/keys"],
    hasSave: false,
  },
  {
    name: "Permissions",
    path: "/settings/permissions",
    route: "/permissions",
    header: "Permissions",
    loaded: (page) => expect(page.getByRole("button", { name: "Remove Delete(**)" })).toBeVisible({ timeout: 15_000 }),
    ready: (page) => expect(page.getByRole("button", { name: "Remove Delete(**)" })).toBeVisible({ timeout: 15_000 }),
    // The Clots' own tables are not known until the list has loaded.
    only: ["All Clots"],
    hasSave: false,
  },
  {
    name: "Skills",
    path: "/settings/skills",
    route: "/plugins",
    header: "Skills and plugins",
    loaded: (page) => expect(page.getByRole("button", { name: "Remove pro-skills" })).toBeVisible({ timeout: 15_000 }),
    hydrated: (page) => expect(page.getByRole("button", { name: "Choose folder" })).toBeVisible({ timeout: 15_000 }),
    ready: (page) => expect(page.getByRole("button", { name: "Choose folder" })).toBeEnabled({ timeout: 15_000 }),
    // The lists below the first one have a length of their own.
    only: ["Import from Claude Code", "Plugins"],
    hasSave: false,
  },
];

test.beforeEach(async ({ request }) => {
  await clearFailures(request);
  await control(request, "/config-reset");
  // Rows a removal test of an earlier run (or suite) took away on a reused fake daemon.
  await control(request, "/integrations/reset");
  await control(request, "/import/reset");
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
      await page.getByRole("button", { name: "Retry" }).first().click();
      await expect(page.getByRole("button", { name: "Retrying…" }).first()).toBeDisabled();
      await row.loaded(page);
      await expect(panels(page)).toHaveCount(0);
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
      await expect(panels(page)).toHaveCount(0);
    });

    test("the skeleton and the loaded page put each heading at the same y", async ({ page, request }) => {
      await expectSameLayout(page, request, { path: row.path, route: row.layoutRoutes ?? row.route, label: row.header, ready: row.ready, only: row.only, hydrated: row.hydrated });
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
    await expect(panels(page)).toHaveCount(0);
    await expect(page.getByText("Couldn't refresh this page.")).toHaveCount(0);
  });
});

test.describe("Integrations and Keys load on their own", () => {
  const keysSection = (page: Page) => page.locator("section").filter({ has: page.getByRole("heading", { name: "Keys", exact: true }) });
  const inboxes = (page: Page) => page.locator("section").filter({ has: page.getByRole("heading", { name: "Inboxes", exact: true }) });
  const composio = (page: Page) => page.locator("section").filter({ has: page.getByRole("heading", { name: "Composio", exact: true }) });

  test("with /integrations failing, Inboxes and Composio each hold a panel and the Keys section still lists keys", async ({ page, request }) => {
    await failRoute(request, "/integrations", "error");
    await gotoLive(page, "/settings/integrations");
    await expect(inboxes(page).getByRole("alert")).toContainText(SENTENCE);
    await expect(composio(page).getByRole("alert")).toContainText(SENTENCE);
    await expect(page.locator("[data-key=CLOT_GITHUB_TOKEN]")).toBeVisible({ timeout: 15_000 });
    await expect(keysSection(page).getByRole("alert")).toHaveCount(0);
    // One Retry restores both sections.
    await failRoute(request, "/integrations", "slow", 1500);
    await inboxes(page).getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("button", { name: "Edit lukas@tady.ch" })).toBeVisible();
    await expect(panels(page)).toHaveCount(0);
  });

  test("with /keys failing, only the Keys section holds a panel, and its Retry recovers it alone", async ({ page, request }) => {
    await failRoute(request, "/keys", "error");
    // gotoLive: the stream's own first resync has happened (and failed too) before the click below is the one that recovers the list.
    await gotoLive(page, "/settings/integrations");
    await expect(keysSection(page).getByRole("alert")).toContainText(SENTENCE);
    await expect(page.getByRole("button", { name: "Edit lukas@tady.ch" })).toBeVisible({ timeout: 15_000 });
    await expect(inboxes(page).getByRole("alert")).toHaveCount(0);
    await expect(composio(page).getByRole("alert")).toHaveCount(0);
    await failRoute(request, "/keys", "slow", 1500);
    await keysSection(page).getByRole("button", { name: "Retry" }).click();
    await expect(page.locator("[data-key=CLOT_GITHUB_TOKEN]")).toBeVisible();
    await expect(panels(page)).toHaveCount(0);
  });

  test("a key removed while the list cannot be refreshed says so", async ({ page, request }) => {
    await page.goto("/settings/integrations");
    await page.getByRole("button", { name: "Add key" }).click();
    await page.getByLabel("Name", { exact: true }).fill("E2E_LOAD_STATES");
    await page.getByLabel("Value", { exact: true }).fill("secret-value");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const row = page.locator("[data-key=E2E_LOAD_STATES]");
    await expect(row).toBeVisible();
    try {
      await failRoute(request, "/keys", "error");
      await row.getByRole("button", { name: "Remove E2E_LOAD_STATES" }).click();
      await page.getByRole("button", { name: "Remove", exact: true }).click();
      await expect(page.getByText("Couldn't refresh this page.")).toBeVisible();
      // The list on screen is kept, not replaced by a panel.
      await expect(page.locator("[data-key=CLOT_GITHUB_TOKEN]")).toBeVisible();
      await expect(panels(page)).toHaveCount(0);
    } finally {
      await failRoute(request, "/keys", null);
      await page.evaluate(() => fetch("/api/d/keys/E2E_LOAD_STATES", { method: "DELETE" }));
    }
  });
});

test.describe("Skills", () => {
  test.beforeEach(async ({ request }) => control(request, "/import/reset"));

  test("a failed load disables the Import picker and shows one panel in place of the three lists", async ({ page, request }) => {
    await failRoute(request, "/plugins", "error");
    await page.goto("/settings/skills");
    await expect(panels(page)).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Choose folder" })).toBeDisabled();
    for (const name of ["Plugins", "Skills", "Rules"]) await expect(page.getByRole("heading", { name, exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Import from Claude Code" })).toBeVisible();
    await failRoute(request, "/plugins", null);
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("heading", { name: "Plugins", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Choose folder" })).toBeEnabled();
  });

  test("the Update button stays disabled until its follow-up reload settles, so a second click cannot send a second update", async ({ page, request }) => {
    const posts: string[] = [];
    page.on("request", (r) => r.method() === "POST" && r.url().endsWith("/update") && posts.push(r.url()));
    await page.goto("/settings/skills");
    const update = page.getByRole("button", { name: "Update", exact: true });
    await expect(update).toBeVisible({ timeout: 15_000 });
    await failRoute(request, "/plugins", "slow", 2500);
    await update.click();
    await expect(update).toBeDisabled();
    // The update itself is done; the list is still on its way.
    await page.waitForTimeout(800);
    await expect(update).toBeDisabled();
    await update.click({ force: true });
    await expect(page.getByText("Update 1.1.0 is waiting")).toHaveCount(0, { timeout: 15_000 });
    expect(posts).toHaveLength(1);
  });
});

test.describe("The Claude sign-in row", () => {
  const claude = (page: Page) => page.locator("section").filter({ has: page.getByRole("heading", { name: "Claude", exact: true }) });

  test("with /claude-login failing, the rest of Models is loaded and the Claude section holds the panel; Retry shows the account row", async ({ page, request }) => {
    await control(request, "/claude-login/reset");
    await failRoute(request, "/claude-login", "error");
    await gotoLive(page, "/settings/models");
    await expect(page.locator("#claude-main")).toBeVisible({ timeout: 15_000 });
    await expect(claude(page).getByRole("alert")).toContainText(SENTENCE);
    await expect(page.locator("[data-claude-account]")).toHaveCount(0);
    await failRoute(request, "/claude-login", "slow", 1500);
    await claude(page).getByRole("button", { name: "Retry" }).click();
    await expect(page.locator("[data-claude-account]")).toBeVisible({ timeout: 15_000 });
    await expect(panels(page)).toHaveCount(0);
  });

  test("its Retry sits inside the page's form and neither saves it nor says Saved", async ({ page, request }) => {
    const puts: string[] = [];
    page.on("request", (r) => r.method() === "PUT" && r.url().includes("/settings/models") && puts.push(r.url()));
    await failRoute(request, "/claude-login", "error");
    await gotoLive(page, "/settings/models");
    await expect(claude(page).getByRole("alert")).toBeVisible({ timeout: 15_000 });
    await claude(page).getByRole("button", { name: "Retry" }).click();
    await expect(claude(page).getByRole("alert")).toContainText(SENTENCE);
    await expect(page.getByText("Saved", { exact: true })).toHaveCount(0);
    expect(puts).toEqual([]);
  });

  test("its skeleton is as tall as the loaded row, so no heading below it moves when it answers", async ({ page, request }) => {
    await control(request, "/claude-login/reset");
    await failRoute(request, "/claude-login", "slow", 2500);
    await page.goto("/settings/models");
    await expect(page.locator("#claude-main")).toBeVisible({ timeout: 15_000 });
    const skeleton = page.locator("[data-plan-loading]");
    await expect(skeleton).toBeVisible();
    const heading = page.getByRole("heading", { name: "ChatGPT", exact: true });
    const before = { height: (await skeleton.boundingBox())!.height, y: (await heading.boundingBox())!.y };
    await expect(page.locator("[data-claude-account]")).toBeVisible({ timeout: 15_000 });
    const after = { height: (await page.locator("[data-claude-account]").locator("xpath=ancestor::ul/..").boundingBox())!.height, y: (await heading.boundingBox())!.y };
    expect(Math.abs(before.height - after.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(before.y - after.y)).toBeLessThanOrEqual(1);
  });
});
