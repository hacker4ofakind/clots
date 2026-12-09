import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { clearAsks, control, expectNoSeriousViolations, gotoLive } from "./helpers";

const CLOT = "Truecast";
const TABS = [
  { id: "t1", title: "Pricing", url: "https://example.com/pricing", owner: "main", ownerLabel: "Main" },
  { id: "t2", title: "Docs lookup", url: "https://example.com/docs", owner: "w1", ownerLabel: "Docs lookup" },
  { id: "t3", title: "Billing check", url: "https://accounts.example.com/billing", owner: "w2", ownerLabel: "Billing check" },
];

const setBrowser = (request: APIRequestContext, state: object) => control(request, "/browser-set", { clot: CLOT, state });
const calls = async (request: APIRequestContext): Promise<{ clot: string; action: string; body: unknown }[]> => (await control(request, "/browser-calls")).filter((c: { clot: string }) => c.clot === CLOT);
const running = (request: APIRequestContext, extra: object = {}) => setBrowser(request, { status: "running", tabs: TABS, shownTabId: "t1", control: { mode: "clot" }, ...extra });

/** Opens the Clot's chat and its live view through the header button. */
async function openLiveView(page: Page) {
  await gotoLive(page, `/c/${CLOT}`);
  await page.getByRole("button", { name: "Browser", exact: true }).click();
  return page.getByRole("complementary", { name: `Browser of ${CLOT}` });
}

test.beforeEach(async ({ page, request }) => {
  await control(request, "/browser-reset");
  await clearAsks(page);
});

for (const scheme of ["light", "dark"] as const) {
  test.describe(scheme, () => {
    test.beforeEach(async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    });

    test("tabs are one line each and name a worker's owner; a click shows that tab, and nothing else moves it", async ({ page, request }) => {
      await running(request);
      const pane = await openLiveView(page);
      const tabs = pane.getByRole("tab");
      await expect(tabs).toHaveCount(3);
      await expect(tabs.nth(0)).toContainText("Pricing");
      // The main session's tab says nothing of its owner; a worker's tab is named for it (hover text and accessible name).
      await expect(tabs.nth(0)).not.toContainText("Main");
      await expect(tabs.nth(1)).toHaveAccessibleName(/Docs lookup/);
      await expect(tabs.nth(2)).toHaveAccessibleName(/Billing check/);
      await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
      await expectNoSeriousViolations(page);

      await tabs.nth(1).click();
      await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
      await expect(pane.getByRole("textbox", { name: "Address" })).toHaveValue("https://example.com/docs");
      expect((await calls(request)).filter((c) => c.action === "show")).toEqual([{ clot: CLOT, action: "show", body: { tabId: "t2" } }]);

      // A worker acting in another tab (the state changes under it) never moves the shown tab.
      await running(request, { shownTabId: "t2", tabs: TABS.map((t) => (t.id === "t3" ? { ...t, title: "Billing check (2)" } : t)) });
      await expect(tabs.nth(2)).toContainText("Billing check (2)");
      await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
      expect((await calls(request)).filter((c) => c.action === "show")).toHaveLength(1);
    });

    test("Take over becomes You have control, the address bar works, and Give back returns it", async ({ page, request }) => {
      await running(request);
      const pane = await openLiveView(page);
      const address = pane.getByRole("textbox", { name: "Address" });
      await expect(address).toHaveAttribute("readonly", "");
      await expect(pane.getByRole("button", { name: "Back", exact: true })).toBeDisabled();
      await expect(pane.getByRole("button", { name: "Teach" })).toBeVisible();

      await pane.getByRole("button", { name: "Take over" }).click();
      await expect(pane.getByText("You have control")).toBeVisible();
      await expect(pane.getByRole("button", { name: "Give back" })).toBeVisible();
      await expect(pane.getByRole("button", { name: "Take over" })).toHaveCount(0);
      await expect(address).not.toHaveAttribute("readonly", "");
      await expect(pane.getByRole("button", { name: "Back", exact: true })).toBeEnabled();
      await expectNoSeriousViolations(page);

      await address.fill("example.org/new");
      await address.press("Enter");
      await expect.poll(async () => (await calls(request)).filter((c) => c.action === "navigate")).toEqual([{ clot: CLOT, action: "navigate", body: { url: "example.org/new" } }]);
      await pane.getByRole("button", { name: "Reload" }).click();
      await expect.poll(async () => (await calls(request)).some((c) => c.action === "reload")).toBe(true);

      await pane.getByRole("button", { name: "Give back" }).click();
      await expect(pane.getByRole("button", { name: "Take over" })).toBeVisible();
      expect((await calls(request)).filter((c) => c.action === "takeover" || c.action === "giveback").map((c) => c.action)).toEqual(["takeover", "giveback"]);
    });

    test("with control, any tab closes: a running worker's only after a confirmation", async ({ page, request }) => {
      await running(request, { control: { mode: "user", via: "takeover" } });
      await control(request, "/browser-set", { clot: CLOT, state: {}, runningWorkers: ["w2"] });
      const pane = await openLiveView(page);
      const tabs = pane.getByRole("tab");
      await expect(tabs).toHaveCount(3);

      // An idle worker's tab closes at once.
      await tabs.nth(1).hover();
      await tabs.nth(1).locator("[data-close-tab]").click();
      await expect(tabs).toHaveCount(2);
      await expect(page.getByRole("alertdialog")).toHaveCount(0);

      // A running worker's asks first, naming the worker; Cancel keeps the tab.
      await tabs.nth(1).hover();
      await tabs.nth(1).locator("[data-close-tab]").click();
      const dialog = page.getByRole("alertdialog", { name: "Close this tab?" });
      await expect(dialog).toContainText("Billing check is working in this tab right now");
      await expectNoSeriousViolations(page);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(tabs).toHaveCount(2);

      await tabs.nth(1).hover();
      await tabs.nth(1).locator("[data-close-tab]").click();
      await page.getByRole("alertdialog", { name: "Close this tab?" }).getByRole("button", { name: "Close tab" }).click();
      await expect(tabs).toHaveCount(1);
      expect((await calls(request)).filter((c) => c.action === "close-tab").map((c) => c.body)).toEqual([{ tabId: "t2" }, { tabId: "t3" }, { tabId: "t3" }, { tabId: "t3", confirm: true }]);
    });

    test("an intervention shows the address above the instruction and Done, with no Take over", async ({ page, request }) => {
      await running(request, { control: { mode: "user", via: "intervention", askId: "7", instruction: "Tick the box and solve the captcha" } });
      const pane = await openLiveView(page);
      const band = pane.locator("[data-intervention]");
      await expect(band).toContainText("example.com");
      await expect(band).toContainText("Tick the box and solve the captcha");
      // The address is above the instruction.
      const lines = await band.locator("span").allTextContents();
      expect(lines.findIndex((l) => l.includes("example.com"))).toBeLessThan(lines.findIndex((l) => l.includes("Tick the box")));
      await expect(pane.getByRole("button", { name: "Take over" })).toHaveCount(0);
      await expect(pane.getByRole("button", { name: "Done", exact: true })).toBeVisible();
      await expectNoSeriousViolations(page);

      await pane.getByRole("button", { name: "Done", exact: true }).click();
      await expect.poll(async () => (await calls(request)).some((c) => c.action === "done")).toBe(true);
      await expect(band).toHaveCount(0);
    });

    test("a recording shows Recording and a Stop button without a timer", async ({ page, request }) => {
      await running(request, { control: { mode: "user", via: "teach" }, recording: { startedAt: Date.now() } });
      const pane = await openLiveView(page);
      await expect(pane.getByText("Recording")).toBeVisible();
      await expect(pane.getByRole("button", { name: "Stop recording" })).toBeVisible();
      await expect(pane.getByText(/\d:\d\d/)).toHaveCount(0);
      await expectNoSeriousViolations(page);
      await pane.getByRole("button", { name: "Stop recording" }).click();
      await expect.poll(async () => (await calls(request)).some((c) => c.action === "teach/stop")).toBe(true);
    });

    test("a stopped browser shows Starting the browser on open and starts it with a JSON body", async ({ page, request }) => {
      const pane = await openLiveView(page);
      await expect(pane.getByText("Starting the browser")).toBeVisible();
      await expect(pane.getByRole("button", { name: "Take over" })).toBeDisabled();
      await expectNoSeriousViolations(page);
      expect((await calls(request)).find((c) => c.action === "start")).toEqual({ clot: CLOT, action: "start", body: {} });

      // The daemon's event brings the running browser in.
      await running(request);
      await expect(pane.getByRole("tab")).toHaveCount(3);
      await expect(pane.getByText("Starting the browser")).toHaveCount(0);
    });
  });
}

test("the frame fills the pane with no border or radius, and closing the pane tells the daemon", async ({ page, request }) => {
  await running(request);
  const pane = await openLiveView(page);
  const frame = pane.locator("[data-browser-frame]");
  const box = await frame.evaluate((el) => {
    const s = getComputedStyle(el);
    const outer = el.parentElement!.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return { border: s.borderTopWidth, radius: s.borderTopLeftRadius, same: Math.abs(outer.width - r.width) < 1 && Math.abs(outer.height - r.height) < 1 };
  });
  expect(box).toEqual({ border: "0px", radius: "0px", same: true });

  // A Clapboard-style replacement keeps control; the button toggles the pane and closing it says so.
  await page.getByRole("button", { name: "Browser", exact: true }).click();
  await expect(pane).toHaveCount(0);
  await expect.poll(async () => (await calls(request)).some((c) => c.action === "pane-closed")).toBe(true);
  await page.getByRole("button", { name: "Browser", exact: true }).click();
  await expect(page.getByRole("complementary", { name: `Browser of ${CLOT}` })).toBeVisible();
});

test("an intervention card's Open browser hands over control and opens the live view", async ({ page, request }) => {
  await running(request);
  await gotoLive(page, `/c/${CLOT}`);
  await control(request, "/ask", { kind: "intervention", clot: CLOT });
  const card = page.getByRole("region", { name: `${CLOT} needs you in the browser` });
  await expect(card).toContainText("Tick the box and solve the captcha");
  await expect(card.getByRole("button", { name: "Done" })).toHaveCount(0);
  await card.getByRole("button", { name: "Open browser" }).click();
  const pane = page.getByRole("complementary", { name: `Browser of ${CLOT}` });
  await expect(pane.locator("[data-intervention]")).toContainText("Tick the box and solve the captcha");
  const open = (await calls(request)).find((c) => c.action === "open-intervention");
  expect(open?.body).toEqual({ askId: expect.any(Number) });
});
