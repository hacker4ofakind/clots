import { expect, test, type Page } from "@playwright/test";
import { clearFailures, control, expectNoSeriousViolations, failRoute } from "./helpers";

test.beforeEach(async ({ request }) => {
  await control(request, "/integrations/reset");
});

/** A row of a list (the toasts are list items too). */
const row = (page: Page, text: string) => page.getByRole("listitem").filter({ hasText: text }).filter({ has: page.getByRole("button", { name: /^(Edit|Remove)/ }) });

const open = async (page: Page) => {
  await page.goto("/settings/integrations");
  await page.getByRole("button", { name: "Add a tool" }).click();
  return page.getByRole("dialog");
};
const pick = async (page: Page, toolkit: string) => {
  const dialog = await open(page);
  await dialog.getByRole("button", { name: toolkit, exact: true }).click();
  await expect(dialog.getByRole("heading", { name: `Configure ${toolkit}` })).toBeVisible();
  return dialog;
};

test("Integrations lists the inboxes, the Composio tools and the keys, each with an icon, where it is used and its buttons", async ({ page }) => {
  await page.goto("/settings/integrations");
  await expect(page.getByRole("heading", { name: "Integrations", exact: true })).toBeVisible();
  for (const name of ["Inboxes", "Composio", "Keys"]) await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  const gmail = row(page, "lukbicycles.com+clots@gmail.com");
  await expect(gmail).toContainText("Gmail · Home only");
  await expect(row(page, "lukas@tady.ch")).toContainText("Shared");
  await expect(row(page, "PostHog")).toContainText("Truecast only · public");
  await expect(row(page, "Microsoft Teams")).toContainText("Shared · team");
  await expect(page.getByRole("button", { name: "Edit PostHog" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove PostHog" })).toBeVisible();
  // Browser use, Computer use and the Save button are planned: not drawn at all.
  await expect(page.getByText("Browser use")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
});

test("the pick step searches Composio's toolkits and marks the ones already added", async ({ page }) => {
  const dialog = await open(page);
  await expect(dialog.getByRole("heading", { name: "Add a tool" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Granola", exact: true })).toBeVisible();
  // Added ones show "added" and a remove button instead of a way in.
  await expect(dialog.getByText("PostHog")).toContainText("added");
  await expect(dialog.getByRole("button", { name: "PostHog", exact: true })).toHaveCount(0);
  await dialog.getByLabel("Search Composio’s toolkits").fill("gran");
  await expect(dialog.getByRole("button", { name: "Granola", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Instagram", exact: true })).toHaveCount(0);
  await dialog.getByLabel("Search Composio’s toolkits").fill("zzzz");
  await expect(dialog.getByText("No toolkit matches")).toBeVisible();
  // Removing an added toolkit asks first.
  await dialog.getByLabel("Search Composio’s toolkits").fill("post");
  await dialog.getByRole("button", { name: "Remove PostHog" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  await expect(dialog.getByRole("button", { name: "Remove PostHog" })).toBeVisible();
  await dialog.getByRole("button", { name: "Remove PostHog" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(dialog.getByRole("button", { name: "PostHog", exact: true })).toBeVisible();
});

test.describe("without a public address", () => {
  // Put back whether or not the test passed: the specs after it expect an address.
  test.afterEach(async ({ request }) => {
    await control(request, "/onboarding/end");
  });

  test("with no public address, the connect dialog asks for it itself, and connecting goes on", async ({ page }) => {
    await page.goto("/settings/general");
    await page.getByLabel("Public URL").fill("");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Saved", { exact: false })).toBeVisible();
    const dialog = await pick(page, "Granola");
    await dialog.getByRole("button", { name: "Finish" }).click();
    await expect(dialog).toContainText("This needs the server's public address first");
    await expect(dialog).toContainText("Then press Check again.");
    await dialog.getByLabel("Public address").fill("https://unreachable.example.org");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveText("That address didn't reach this server.");
    await dialog.getByRole("button", { name: "Save anyway" }).click();
    await expect(dialog.getByRole("status", { name: "Setting up Granola" })).toBeVisible();
  });
});

test("an OAuth tool: skeletons while it works, no close button, Done off for five seconds and until the sign-in is active, then it is in the list", async ({ page, request }) => {
  const dialog = await pick(page, "Granola");
  // A toolkit with no triggers has no Events switch; with no Clot the tool is shared, so there is no "every Clot" switch.
  await expect(dialog.getByRole("button", { name: "Finish" })).toBeEnabled();
  await expect(dialog.getByRole("switch", { name: "Events" })).toHaveCount(0);
  await expect(dialog.getByText("Check every")).toHaveCount(0);
  await expect(dialog.getByLabel("Share with every Clot")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Finish" }).click();

  await expect(dialog.getByRole("status", { name: "Setting up Granola" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Back" })).toBeVisible();

  const done = dialog.getByRole("button", { name: /^Done/ });
  await expect(dialog.getByText("You’re almost done!")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close" })).toHaveCount(0);
  const signIn = dialog.getByRole("link", { name: /Sign in to Granola/ });
  await expect(signIn).toHaveAttribute("target", "_blank");
  await expect(signIn).toHaveAttribute("href", /^https:\/\/connect\.example\.test\//);
  await expect(done).toBeDisabled();
  await expect(done).toContainText(/\(\d\)/);
  // A stray click outside or Escape does not cancel a half-made connection.
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  await expect(dialog).toBeVisible();

  // The sign-in finishes at once, but Done still waits out its five seconds.
  await control(request, "/integrations/activate");
  await expect(dialog.getByText("Connected")).toBeVisible();
  await expect(done).toBeDisabled();
  await expect(done).toBeEnabled({ timeout: 8000 });
  await expect(done).not.toContainText("(");
  await done.click();
  await expect(dialog).toHaveCount(0);
  const granola = row(page, "Granola");
  await expect(granola).toContainText("Shared · team");
});

test("Done stays off while the sign-in is not active, even after the five seconds", async ({ page }) => {
  const dialog = await pick(page, "Instagram");
  await dialog.getByRole("button", { name: "Finish" }).click();
  const done = dialog.getByRole("button", { name: /^Done/ });
  await expect(done).toContainText("(", { timeout: 5000 });
  await page.waitForTimeout(5500);
  await expect(done).not.toContainText("(");
  await expect(done).toBeDisabled();
  // Back returns to the options, and the options step has its close button again.
  await dialog.getByRole("button", { name: "Back" }).click();
  await expect(dialog.getByRole("heading", { name: "Configure Instagram" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close" })).toBeVisible();
});

test("an API key tool: the key field with an eye toggle and the instructions, and Done is off while it is empty", async ({ page }) => {
  const dialog = await pick(page, "ElevenLabs");
  await dialog.getByRole("button", { name: "Finish" }).click();
  await expect(dialog.getByRole("button", { name: "Close" })).toHaveCount(0);
  const field = dialog.getByLabel("API key");
  await expect(field).toBeVisible();
  const done = dialog.getByRole("button", { name: "Done" });
  await expect(done).toBeDisabled();
  await expect(dialog.getByRole("heading", { name: "How to get one" })).toBeVisible();
  await expect(dialog.getByRole("listitem")).toHaveCount(4);
  await expect(dialog.getByRole("link", { name: "elevenlabs.io/app/developers/api-keys" })).toHaveAttribute("href", "https://elevenlabs.io/app/developers/api-keys");

  await field.fill("bad");
  await expect(field).toHaveAttribute("type", "password");
  await dialog.getByRole("button", { name: "Show the key" }).click();
  await expect(field).toHaveAttribute("type", "text");
  await expect(done).toBeEnabled();
  await done.click();
  await expect(dialog.getByRole("alert")).toHaveText("That key was refused.");
  await field.fill("sk_live_123");
  await done.click();
  await expect(dialog).toHaveCount(0);
  await expect(row(page, "ElevenLabs")).toBeVisible();
});

test("a key toolkit's fields and triggers: a checked trigger asks its settings, Finish waits for them, and the daemon gets them typed", async ({ page, request }) => {
  const picker = await open(page);
  await picker.getByRole("button", { name: "Remove PostHog" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await picker.getByRole("button", { name: "PostHog", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const domain = dialog.getByLabel("Sub Domain");
  await expect(domain).toHaveValue("us");
  const finish = dialog.getByRole("button", { name: "Finish" });
  await expect(finish).toBeEnabled();
  const captured = dialog.getByRole("checkbox", { name: "Event Captured" });
  await expect(captured).not.toBeChecked();
  await captured.click();
  await expect(finish).toBeDisabled();
  // A long word in a setting's help wraps, so nothing is pushed out of the dialog's sides.
  const scroller = dialog.locator('[data-slot="scroll-area-viewport"]');
  expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await dialog.getByLabel("Project Id").fill("twelve");
  await expect(dialog.getByRole("alert")).toHaveText("Enter a whole number.");
  await dialog.getByLabel("Project Id").fill("12345");
  await dialog.getByLabel("Event Names").fill(" signup, purchase ,");
  await expect(finish).toBeEnabled();
  await domain.fill("");
  await expect(finish).toBeDisabled();
  await domain.fill("eu");
  // Nothing chosen is polled.
  await expect(dialog.getByText("Check every")).toHaveCount(0);
  await finish.click();
  await dialog.getByLabel("API key").fill("phx_value");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await control(request, "/integrations/posted")).toMatchObject({ toolkit: "posthog", events: true, fields: { subdomain: "eu" }, triggers: [{ slug: "POSTHOG_EVENT_CAPTURED", config: { project_id: 12345, event_names: ["signup", "purchase"] } }] });
  expect(await control(request, "/integrations/posted")).not.toHaveProperty("pollMinutes");
});

test("a long trigger list has a search box; one the dialog cannot set up cannot be checked, and a polled one asks how often", async ({ page }) => {
  const dialog = await pick(page, "GitHub");
  const triggers = dialog.getByRole("list", { name: "Triggers" });
  await expect(triggers.getByRole("listitem")).toHaveCount(11);
  await expect(triggers.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await dialog.getByLabel("Search triggers").fill("issue");
  await expect(triggers.getByRole("listitem")).toHaveCount(3);
  await expect(dialog.getByRole("checkbox", { name: "Issue Matching Rules" })).toBeDisabled();
  await expect(triggers.getByText("Ask a Clot to set this one up")).toBeVisible();
  // The list takes focus itself, so the keyboard can scroll it when no checkbox in view can be reached.
  await expect(dialog.getByRole("group", { name: "Trigger results" })).toHaveAttribute("tabindex", "0");

  await expect(dialog.getByText("Check every")).toHaveCount(0);
  await dialog.getByRole("checkbox", { name: "Issue Updated" }).click();
  await expect(dialog.getByText("Check every")).toBeVisible();
  // A checked one stays in view whatever is searched for.
  await dialog.getByLabel("Search triggers").fill("zzzz");
  await expect(triggers.getByRole("listitem")).toHaveCount(1);
  await dialog.getByRole("checkbox", { name: "Issue Updated" }).click();
  await expect(dialog.getByText("No trigger matches “zzzz”.")).toBeVisible();
  await expect(dialog.getByText("Check every")).toHaveCount(0);
  // With events off there is nothing to choose.
  await dialog.getByRole("switch", { name: "Events" }).click();
  await expect(dialog.getByLabel("Search triggers")).toHaveCount(0);
});

test("editing a tool shows the fields and triggers it has now", async ({ page }) => {
  await page.goto("/settings/integrations");
  await page.getByRole("button", { name: "Edit PostHog" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Sub Domain")).toHaveValue("eu");
  await expect(dialog.getByRole("checkbox", { name: "Event Captured" })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "Person Updated" })).not.toBeChecked();
  await expect(dialog.getByLabel("Project Id")).toHaveValue("12345");
  await expect(dialog.getByLabel("Event Names")).toHaveValue("signup, purchase");
});

test("a setup that cannot be loaded offers to try again, with Finish off", async ({ page, request }) => {
  await failRoute(request, "/integrations/toolkits/:slug/setup", "error");
  const dialog = await pick(page, "Slack");
  await expect(dialog.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Finish" })).toBeDisabled();
  await clearFailures(request);
  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect(dialog.getByRole("checkbox", { name: "Channel Message Received" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Finish" })).toBeEnabled();
});

test("a toolkit with webhooks still offers how often to check, as a fallback, and hides it when events are off", async ({ page }) => {
  const dialog = await pick(page, "Notion");
  await expect(dialog.getByText("Check every")).toBeVisible();
  await dialog.getByRole("switch", { name: "Events" }).click();
  await expect(dialog.getByText("Check every")).toHaveCount(0);
});

test("long key instructions scroll inside the dialog while the buttons stay in view", async ({ page }) => {
  const dialog = await pick(page, "ElevenLabs");
  await dialog.getByRole("button", { name: "Finish" }).click();
  const field = dialog.getByLabel("API key");
  await expect(field).toBeVisible();
  // Long instructions: the fixture's four steps, repeated until they cannot fit.
  await dialog.getByRole("listitem").first().evaluate((li) => {
    for (let i = 0; i < 12; i++) li.parentElement?.appendChild(li.cloneNode(true));
  });
  const box = await dialog.boundingBox();
  const scroller = dialog.getByRole("heading", { name: "How to get one" }).locator("xpath=ancestor::div[contains(@class,'overflow-y-auto')][1]");
  const overflows = await scroller.evaluate((el) => el.scrollHeight > el.clientHeight);
  expect(overflows).toBe(true);
  await scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect(dialog.getByRole("listitem").last()).toBeInViewport();
  await expect(dialog.getByRole("button", { name: "Done" })).toBeInViewport();
  expect((await dialog.boundingBox())?.height).toBe(box?.height);
});

test("a failure shows its error with Try again and Back, and Try again goes on", async ({ page }) => {
  const dialog = await pick(page, "Flaky");
  await dialog.getByRole("button", { name: "Finish" }).click();
  await expect(dialog.getByRole("alert")).toContainText("could not find a way to connect Flaky");
  await expect(dialog.getByRole("button", { name: "Close" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByText("You’re almost done!")).toBeVisible();
  // Back goes to the options.
  await dialog.getByRole("button", { name: "Back" }).click();
  await expect(dialog.getByRole("heading", { name: "Configure Flaky" })).toBeVisible();
  await expect(dialog.getByText("Audience")).toBeVisible();
});

test("editing a tool opens its options filled in, and Finish replaces it, keeping the Clot it is for", async ({ page }) => {
  await page.goto("/settings/integrations");
  await page.getByRole("button", { name: "Edit PostHog" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Configure PostHog" })).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "Audience" })).toContainText("Public");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeVisible();
  await dialog.getByRole("combobox", { name: "Audience" }).click();
  await page.getByRole("option", { name: "Private" }).click();
  await dialog.getByRole("button", { name: "Finish" }).click();
  await dialog.getByLabel("API key").fill("sk_live_456");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);
  const rows = row(page, "PostHog");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Truecast only · private");
});

// The tool tile's menu and the dialog opened for a Clot are tested on the New Clot Tools step (new-clot.spec.ts).

test("an inbox: the provider is detected from the address, and it can be added, edited and removed", async ({ page }) => {
  await page.goto("/settings/integrations");
  await page.getByRole("button", { name: "Add inbox" }).click();
  const dialog = page.getByRole("dialog", { name: "Add an inbox" });
  const add = dialog.getByRole("button", { name: "Add inbox" });
  await expect(add).toBeDisabled();
  await dialog.getByLabel("Address").fill("me@example.org");
  await expect(dialog.getByLabel("Password", { exact: true })).toBeVisible();
  await dialog.getByLabel("Address").fill("me@gmail.com");
  await expect(dialog.getByText("Gmail", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("App password")).toBeVisible();
  await dialog.getByLabel("App password").fill("abcd efgh ijkl mnop");
  await dialog.getByLabel("Folders to watch").fill("INBOX, Alerts");
  await dialog.getByRole("switch", { name: "Share with every Clot" }).click();
  await dialog.getByRole("combobox", { name: "Only this Clot" }).click();
  await page.getByRole("option", { name: "Truecast" }).click();
  await add.click();
  await expect(dialog).toHaveCount(0);
  const inbox = row(page, "me@gmail.com");
  await expect(inbox).toContainText("Gmail · Truecast only");

  await page.getByRole("button", { name: "Edit me@gmail.com" }).click();
  const edit = page.getByRole("dialog", { name: "Edit inbox" });
  await expect(edit.getByLabel("Address")).toBeDisabled();
  await expect(edit.getByLabel("Folders to watch")).toHaveValue("INBOX, Alerts");
  await edit.getByRole("switch", { name: "Share with every Clot" }).click();
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(inbox).toContainText("Gmail · Shared");

  await page.getByRole("button", { name: "Remove me@gmail.com" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(inbox).toHaveCount(0);
});

for (const scheme of ["light", "dark"] as const) {
  test(`the integration dialog's steps and Settings have no serious accessibility violations (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/settings/integrations");
    await expect(row(page, "PostHog")).toBeVisible();
    await expectNoSeriousViolations(page);

    await page.getByRole("button", { name: "Add a tool" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: "Granola", exact: true })).toBeVisible();
    await expectNoSeriousViolations(page);
    await dialog.getByRole("button", { name: "Granola", exact: true }).click();
    await expect(dialog.getByText("Audience")).toBeVisible();
    await expectNoSeriousViolations(page);
    await dialog.getByRole("button", { name: "Finish" }).click();
    await expect(dialog.getByRole("status", { name: "Setting up Granola" })).toBeVisible();
    await expectNoSeriousViolations(page);
    await expect(dialog.getByText("You’re almost done!")).toBeVisible();
    await expectNoSeriousViolations(page);
    await dialog.getByRole("button", { name: "Back" }).click();
    await dialog.getByRole("button", { name: "Back" }).click();
    await dialog.getByRole("button", { name: "ElevenLabs", exact: true }).click();
    await dialog.getByRole("button", { name: "Finish" }).click();
    await expect(dialog.getByLabel("API key")).toBeVisible();
    await expectNoSeriousViolations(page);
    await dialog.getByRole("button", { name: "Back" }).click();
    await dialog.getByRole("button", { name: "Back" }).click();
    await dialog.getByRole("button", { name: "GitHub", exact: true }).click();
    await dialog.getByRole("checkbox", { name: "Issue Updated" }).click();
    await expect(dialog.getByLabel("Repository")).toBeVisible();
    await expectNoSeriousViolations(page);
  });
}
