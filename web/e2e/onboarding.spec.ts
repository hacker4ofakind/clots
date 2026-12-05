import { expect, test, type Page } from "@playwright/test";
import { control, expectNoSeriousViolations, gotoLive } from "./helpers";
import { stubPicker } from "./picker";

// The scripted setup chat of a fresh install, against the fake daemon: the real OnboardingChat, creator and Claude sign-in over a
// fake GitHub, Docker and CLI. Every test starts a fresh chat and the last one leaves setup done for the other specs.

test.use({ timezoneId: "Europe/Zurich" });

const WELCOME = "Hi, I'm your first Clot. Let's get you set up. First, sign me in to your Claude account.";
const LOCKED = "Answer above, or skip setup";
const SKIP_LINE = "Setup skipped. Everything is in Settings when you want it.";
const PERSONAL_DONE = "That's it. Ask me for anything, like replying to an email or filling in a form in my browser.";
const ONE_SKILL = { "skills/tidy/SKILL.md": "---\nname: tidy\ndescription: Tidy up a messy file.\n---\nTidy it." };

test.afterAll(async ({ request }) => {
  await control(request, "/onboarding/end");
});

const composer = (page: Page) => page.getByRole("textbox", { name: "Message Home" });
const card = (page: Page, name: string) => page.locator(`[data-card="${name}"]`);
const live = (page: Page, name: string) => page.locator(`[data-card="${name}"][data-state="live"]`);
const widget = (page: Page) => page.locator('[data-setup-message][data-state="live"]').filter({ has: page.locator("[data-claritee]") });

type Fresh = { token?: boolean; composio?: boolean; noAddress?: boolean };

async function begin(page: Page, request: Parameters<typeof control>[0], o: Fresh = {}) {
  await control(request, "/onboarding/fresh", o);
  await gotoLive(page, "/c/home");
  await expect(page.getByText(WELCOME)).toBeVisible();
}

const withServersToken = (page: Page) => page.getByRole("button", { name: "Use the server's token for now" }).first().click();

async function next(page: Page, choose?: string) {
  if (choose) await widget(page).getByText(choose, { exact: true }).click();
  // The widget just answered can still be live for a moment, its button off, when the next one is drawn.
  await widget(page).getByRole("button", { name: /^(Next|Save)$/, disabled: false }).click();
}

/** Past the welcome card and the time zone, to a choice of uses. */
async function toWhatFor(page: Page, request: Parameters<typeof control>[0], o: Fresh = {}) {
  await begin(page, request, o);
  await withServersToken(page);
  await expect(widget(page).getByText("That's right")).toBeVisible();
  await next(page);
  await expect(widget(page).getByText("Automate tech projects")).toBeVisible();
}

const COMPOSIO = "A Composio API key lets me connect the services your plugins use.";

/** The import without importing: past the Composio key first, then the picker's Skip. */
async function skipImport(page: Page) {
  const composio = live(page, "composio");
  await expect(composio.getByText(COMPOSIO)).toBeVisible();
  await composio.getByRole("button", { name: "Skip" }).click();
  const importCard = live(page, "import");
  await expect(importCard.getByRole("button", { name: "Choose folder" })).toBeVisible();
  await importCard.getByRole("button", { name: "Skip" }).click();
  await expect(card(page, "import").getByText("Skipped")).toBeVisible();
}

test("Personal: sign in, the time zone, no import and no inbox, then the box works again", async ({ page, request }) => {
  await stubPicker(page, ONE_SKILL);
  await begin(page, request);
  await expect(composer(page)).toBeDisabled();
  await expect(composer(page)).toHaveAttribute("placeholder", LOCKED);
  await expect(page.getByRole("button", { name: "Skip setup" })).toBeVisible();
  await expect(page.getByText("I recommend signing in.")).toBeVisible();
  await expectNoSeriousViolations(page);

  await live(page, "sign-in").getByRole("button", { name: "Sign in with Claude" }).click();
  await page.getByLabel("Paste the code").fill("good-code#state");
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  await expect(card(page, "sign-in").getByText("Signed in as owner@example.com")).toBeVisible();

  await expect(page.getByText("You're in Zurich, going by your browser. I'll use that for schedules and quiet hours.")).toBeVisible();
  await next(page);
  await expect(page.getByText("That's right").last()).toBeVisible();
  await next(page, "Organize my personal life");
  await expect(page.getByText("Great! I'm your home Clot.")).toBeVisible();
  await skipImport(page);
  await expect(live(page, "inbox")).toContainText("Want me to watch an email inbox? I can sort mail and draft replies.");
  await live(page, "inbox").getByRole("button", { name: "Not now" }).click();
  await expect(page.getByText(PERSONAL_DONE)).toBeVisible();
  await expect(card(page, "inbox").getByText("Not now")).toBeVisible();
  await expect(composer(page)).toBeEnabled();
  await expect(composer(page)).toBeFocused();
  await expect(page.getByRole("button", { name: "Skip setup" })).toHaveCount(0);
});

test("Projects with no token: the key card, the project Clot and its build, one imported skill, and no inbox", async ({ page, request }) => {
  await stubPicker(page, ONE_SKILL);
  await toWhatFor(page, request);
  await next(page, "Automate tech projects");
  await expect(page.getByText("Splendid. I'm only here to get a project Clot set up, and you can delete me after.")).toBeVisible();

  const key = live(page, "github-key");
  await expect(key.getByRole("listitem")).toHaveCount(3);
  await expect(key.getByRole("link", { name: "Generate new token (classic)" })).toHaveAttribute("href", "https://github.com/settings/tokens/new?scopes=repo,workflow&description=Clots");
  await key.getByLabel("GitHub token").fill("ghp_bad");
  await key.getByRole("button", { name: "Save" }).click();
  await expect(key.getByRole("alert")).toHaveText("GitHub didn't accept this token.");
  await key.getByLabel("GitHub token").fill("ghp_good_e2e");
  await key.getByRole("button", { name: "Save" }).click();
  await expect(card(page, "github-key").getByText("Connected as clots-dot-dev")).toBeVisible();
  await expect(page.getByText("ghp_good_e2e")).toHaveCount(0);

  const project = live(page, "project");
  await expect(project).toContainText("add clots-dot-dev as a collaborator first.");
  await project.getByLabel("Name").fill("home");
  await project.getByLabel("GitHub repository").fill("octo/widgets");
  await project.getByRole("button", { name: "Create" }).click();
  await expect(project.getByRole("alert")).toHaveText("There is a Clot named home already.");
  await project.getByLabel("Name").fill("Widgets");
  await project.getByRole("button", { name: "Create" }).click();
  await expect(card(page, "project").getByText("Created Widgets")).toBeVisible();
  await expect(card(page, "project-build").locator('[data-build-step="starting"][data-state="done"]')).toBeVisible({ timeout: 15_000 });
  await expect(card(page, "project-build")).toContainText("Widgets is set up.");
  await expect(live(page, "sign-in")).toContainText("Widgets has to be signed in to Claude as well. Each Clot signs in on its own.");
  // The two ways on sit in one row.
  const [signIn, token] = [await live(page, "sign-in").getByRole("button", { name: "Sign in with Claude" }).boundingBox(), await live(page, "sign-in").getByRole("button", { name: "Use the server's token for now" }).boundingBox()];
  expect(token!.y).toBe(signIn!.y);

  // The import comes below the Composio key and the sign-in, and only once both are settled.
  await expect(card(page, "import")).toHaveCount(0);
  await live(page, "composio").getByRole("button", { name: "Skip" }).click();
  await expect(card(page, "composio").getByText("Skipped")).toBeVisible();
  await expect(card(page, "import")).toHaveCount(0);
  await withServersToken(page);
  const importCard = live(page, "import");
  await expect(importCard.getByRole("button", { name: "Choose folder" })).toBeVisible();
  expect(await page.locator("[data-card]").evaluateAll((cards) => cards.map((c) => c.getAttribute("data-card")))).toEqual(["sign-in", "github-key", "project", "project-build", "composio", "sign-in", "import"]);
  await page.reload();
  await expect(importCard.getByRole("button", { name: "Choose folder" })).toBeVisible();
  await expect(page.getByLabel("Composio API key")).toHaveCount(0);
  await importCard.getByRole("button", { name: "Choose folder" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "What to import" })).toBeVisible();
  await dialog.getByRole("button", { name: "Import 1" }).click();
  // A clean import with no service to set up has nothing to show: the dialog closes by itself.
  await expect(card(page, "import").getByText("Imported")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("Here you go: Widgets is ready to become a software factory. You can delete me in Manage Clots.")).toBeVisible();
  await expect(card(page, "inbox")).toHaveCount(0);
  await expect(composer(page)).toBeEnabled();
});

test("a failed project build says only that, leaves the rail, and comes back to it when tried again", async ({ page, request }) => {
  await toWhatFor(page, request, { token: true });
  await next(page, "Automate tech projects");
  const project = live(page, "project");
  await project.getByLabel("Name").fill("Flaky");
  // The fake daemon fails the first build of a repository with "broken" in its name.
  await project.getByLabel("GitHub repository").fill("octo/broken-flaky");
  await project.getByRole("button", { name: "Create" }).click();
  const build = card(page, "project-build");
  await expect(build.getByText("Flaky couldn't be set up.")).toBeVisible({ timeout: 15_000 });
  await expect(build.getByText("Setting up Flaky.")).toHaveCount(0);
  await page.reload();
  await expect(build.getByText("Flaky couldn't be set up.")).toBeVisible();
  await expect(build.getByText("Setting up Flaky.")).toHaveCount(0);
  await expect(page.locator('[data-rail-clot="Flaky"]')).toHaveCount(0);
  await build.getByRole("button", { name: "Try again" }).click();
  await expect(build.getByText("Flaky is set up.")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-rail-clot="Flaky"]')).toBeVisible();
});

test("Both, with the time zone changed: the pick is saved, and Connect one opens the inbox dialog", async ({ page, request }) => {
  await stubPicker(page, ONE_SKILL);
  await begin(page, request, { token: true, composio: true });
  await withServersToken(page);
  await next(page, "Change");
  await expect(page.getByText("Which time zone are you in?")).toBeVisible();
  await widget(page).getByRole("combobox").click();
  await page.getByRole("option", { name: "New York", exact: true }).click();
  await next(page);
  await widget(page).getByText("Organize my personal life", { exact: true }).click();
  await next(page, "Automate tech projects");
  await expect(page.getByText("Both it is.")).toBeVisible();
  await live(page, "project").getByLabel("Name").fill("Gadgets");
  await live(page, "project").getByLabel("GitHub repository").fill("octo/gadgets");
  await live(page, "project").getByRole("button", { name: "Create" }).click();
  // Composio is there already: no key step, and the picker once the project Clot's sign-in is answered.
  await live(page, "sign-in").getByRole("button", { name: "Use the server's token for now" }).click();
  await expect(card(page, "composio")).toHaveCount(0);
  await expect(live(page, "import").getByRole("button", { name: "Choose folder" })).toBeVisible();
  await live(page, "import").getByRole("button", { name: "Skip" }).click();
  await live(page, "inbox").getByRole("button", { name: "Connect one" }).click();
  await expect(page.getByRole("dialog", { name: /inbox/i })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(live(page, "inbox")).toBeVisible();
  await live(page, "inbox").getByRole("button", { name: "Not now" }).click();
  await expect(page.getByText(/You're done\. You have me for your personal life, and Gadgets/)).toBeVisible();
  await page.goto("/settings/general");
  await expect(page.getByLabel("Time zone")).toHaveText("America/New_York");
});

/** A `.claude` folder with one plugin that holds nothing but servers. */
const serverPlugin = (name: string, servers: object) => ({
  "plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: { [`${name}@m`]: [{ scope: "user", installPath: `/home/sam/.claude/plugins/cache/m/${name}/1.0.0`, version: "1.0.0" }] } }),
  [`plugins/cache/m/${name}/1.0.0/.claude-plugin/plugin.json`]: JSON.stringify({ name, description: "Servers." }),
  [`plugins/cache/m/${name}/1.0.0/.mcp.json`]: JSON.stringify({ mcpServers: servers }),
});

/** To the import card's picker, past the Composio key. */
async function toPicker(page: Page, request: Parameters<typeof control>[0], o: Fresh = {}) {
  await control(request, "/import/reset");
  await control(request, "/integrations/reset");
  await toWhatFor(page, request, { composio: true, ...o });
  await next(page, "Organize my personal life");
  await live(page, "import").getByRole("button", { name: "Choose folder" }).click();
  return page.getByRole("dialog");
}

test("ticked services are set up at once, with no services step, and setup moves on by itself", async ({ page, request }) => {
  await stubPicker(page, serverPlugin("docs", { docs: { type: "http", url: "https://docs.example.com/mcp" } }));
  const dialog = await toPicker(page, request);
  await expect(dialog.getByRole("checkbox", { name: "docs" })).toBeChecked();
  await dialog.getByRole("button", { name: "Import 1" }).click();
  await expect(card(page, "import").getByText("Imported")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(live(page, "inbox")).toBeVisible();
  const posted = (await control(request, "/import/posted")) as { path: string; body: { server?: { name: string } } }[];
  expect(posted.filter((p) => p.path === "/import/services/mcp").map((p) => p.body.server!.name)).toEqual(["docs"]);
});

test("closing while the files still come in asks first when services wait to be set up", async ({ page, request }) => {
  // A skill beside the servers: with servers alone there is nothing to upload and nothing to wait for.
  const skill = ["---", "name: tidy", "description: Tidies.", "---", "Tidy."].join("\n");
  await stubPicker(page, { ...serverPlugin("docs", { docs: { type: "http", url: "https://docs.example.com/mcp" } }), "skills/tidy/SKILL.md": skill });
  const dialog = await toPicker(page, request);
  // The import stays under way for as long as this test looks.
  await page.route(/\/api\/d\/import\/[0-9a-f-]+$/, (route) => route.fulfill({ json: { state: "running", rows: [] } }));
  await dialog.getByRole("button", { name: "Import 2" }).click();
  await expect(dialog.getByRole("heading", { name: "Importing" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toContainText("Close before your services are set up?");
  await page.getByRole("button", { name: "Keep going" }).click();
  await expect(dialog.getByRole("heading", { name: "Importing" })).toBeVisible();
});

test("a service that needs a value waits for it, in the import itself", async ({ page, request }) => {
  await stubPicker(page, serverPlugin("keyed", { keyed: { type: "http", url: "https://keyed.example.com/mcp", headers: { Authorization: "Bearer ${KEYED_TOKEN}" } } }));
  const dialog = await toPicker(page, request);
  await dialog.getByRole("button", { name: "Import 1" }).click();
  await expect(dialog.getByRole("heading", { name: "Imported" })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Services" })).toHaveCount(0);
  const go = dialog.getByRole("button", { name: "Set them up" });
  await expect(go).toBeDisabled();
  await dialog.getByLabel("KEYED_TOKEN").fill("k-1");
  await go.click();
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 15_000 });
  await expect(card(page, "import").getByText("Imported")).toBeVisible();
});

test("a Composio service is left with its finishing step, and an unticked plugin is not touched", async ({ page, request }) => {
  // The plugin has another name than the one the fake daemon already holds; its server's name is what Composio knows.
  const supabase = serverPlugin("database", { supabase: { type: "http", url: "https://mcp.supabase.com/mcp" } });
  const other = serverPlugin("other", { other: { type: "http", url: "https://other.example.com/mcp" } });
  const installed = (files: Record<string, string>) => (JSON.parse(files["plugins/installed_plugins.json"]!) as { plugins: object }).plugins;
  await stubPicker(page, { ...supabase, ...other, "plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: { ...installed(supabase), ...installed(other) } }) });
  const dialog = await toPicker(page, request);
  await dialog.getByRole("checkbox", { name: "other" }).click();
  await dialog.getByRole("button", { name: "Import 1" }).click();
  // Set up with no press of a button; what is left is Composio's sign-in.
  await expect(dialog.getByRole("button", { name: "Finish connecting" })).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByRole("button", { name: "Set them up" })).toHaveCount(0);
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(dialog).not.toContainText("other.example.com");
  const posted = (await control(request, "/import/posted")) as { path: string; body: unknown }[];
  expect(JSON.stringify(posted)).not.toContain("/import/services/mcp");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("Some services aren't connected yet. Close anyway?");
});

test("with no public address, a project asks for it first, and Check again goes on once Funnel is on", async ({ page, request }) => {
  await toWhatFor(page, request, { token: true, noAddress: true });
  await next(page, "Automate tech projects");
  const address = live(page, "address");
  await expect(address).toContainText("I need this server's public address");
  await expect(address).toContainText("sudo tailscale funnel --bg 8787");
  await expectNoSeriousViolations(page);
  await address.getByRole("button", { name: "Check again" }).click();
  await expect(address.getByRole("alert")).toHaveText("Tailscale still gives no address.");
  await address.getByLabel("Public address").fill("https://100.64.0.1");
  await address.getByRole("button", { name: "Save" }).click();
  await expect(address.getByRole("alert")).toContainText("not an IP address");
  await control(request, "/onboarding/funnel", { url: "https://box.tail.ts.net" });
  await address.getByRole("button", { name: "Check again" }).click();
  await expect(card(page, "address").getByText("Using https://box.tail.ts.net")).toBeVisible();
  await expect(live(page, "project")).toBeVisible();
  await page.goto("/settings/general");
  await expect(page.getByLabel("Public URL")).toHaveValue("https://box.tail.ts.net");
});

test("a service that needs the public address asks for it in the import, then is set up", async ({ page, request }) => {
  await stubPicker(page, serverPlugin("signin", { signin: { type: "http", url: "https://signin.example.com/mcp" } }));
  // Someone who only organizes their life is not asked in the chat.
  const dialog = await toPicker(page, request, { noAddress: true });
  await expect(card(page, "address")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Import 1" }).click();
  await expect(dialog).toContainText("Some of these need this server's public address");
  await expect(dialog).toContainText("Waits for the public address");
  await dialog.getByLabel("Public address").fill("https://mine.example.org");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 15_000 });
  await expect(card(page, "import").getByText("Imported")).toBeVisible();
});

test("a saved Composio key says how to restart, and Skip restart goes on with the key kept", async ({ page, request }) => {
  await toWhatFor(page, request);
  await next(page, "Organize my personal life");
  const composio = live(page, "composio");
  await composio.getByLabel("Composio API key").fill("ak_e2e");
  await composio.getByRole("button", { name: "Save" }).click();
  await expect(composio).toContainText("Restart Clots to use Composio: sudo systemctl restart clots on your server, or stop the daemon and run pnpm run daemon again.");
  await expect(composio.getByText(COMPOSIO)).toHaveCount(0);
  await composio.getByRole("button", { name: "Skip restart" }).click();
  await expect(card(page, "composio").getByText("Skipped")).toBeVisible();
  await expect(live(page, "import").getByRole("button", { name: "Choose folder" })).toBeVisible();
});

test("a typed address that does not reach the server is refused, and can be saved anyway", async ({ page, request }) => {
  await toWhatFor(page, request, { token: true, noAddress: true });
  await next(page, "Automate tech projects");
  const address = live(page, "address");
  await address.getByLabel("Public address").fill("https://unreachable.example.org");
  await address.getByRole("button", { name: "Save", exact: true }).click();
  await expect(address.getByRole("alert")).toHaveText("That address didn't reach this server.");
  await address.getByRole("button", { name: "Save anyway" }).click();
  await expect(card(page, "address").getByText("Using https://unreachable.example.org")).toBeVisible();
  // Settings, General tries a new address the same way.
  await page.goto("/settings/general");
  await page.getByLabel("Public URL").fill("https://unreachable.example.com");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "That address didn't reach this server." })).toBeVisible();
  await page.getByRole("button", { name: "Save anyway" }).click();
  // The button goes as soon as it is pressed: a reload before the save is in would meet the unsaved-changes warning.
  await expect(page.getByText(/^Saved/)).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Public URL")).toHaveValue("https://unreachable.example.com");
});

test("Next with nothing picked says so, and the widget stays usable", async ({ page, request }) => {
  await toWhatFor(page, request);
  await next(page);
  await expect(page.getByRole("alert").filter({ hasText: "Pick one or both." })).toBeVisible();
  await next(page, "Organize my personal life");
  await expect(page.getByText("Great! I'm your home Clot.")).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "Pick one or both." })).toHaveCount(0);
});

test("Skip setup asks first, then everything works", async ({ page, request }) => {
  await begin(page, request);
  await withServersToken(page);
  await expect(widget(page)).toBeVisible();
  await page.getByRole("button", { name: "Skip setup" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("You can do all of this later in Settings");
  await confirm.getByRole("button", { name: "Keep going" }).click();
  await expect(composer(page)).toBeDisabled();
  await page.getByRole("button", { name: "Skip setup" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Skip setup" }).click();
  await expect(page.getByText(SKIP_LINE)).toBeVisible();
  // Nothing replaces the card that was left: it says it was skipped.
  await expect(page.locator('[data-setup-message][data-state="withdrawn"]')).toContainText("Skipped");
  await expect(page.getByText("Replaced below")).toHaveCount(0);
  await expect(composer(page)).toBeEnabled();
  // A setup answer cannot be rewound to.
  await expect(page.getByRole("button", { name: "Rewind to here" })).toHaveCount(0);
  await page.locator('[data-rail-clot="home"]').click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Delete Clot" })).not.toHaveAttribute("data-disabled");
});

test("a reload keeps the current card live and the earlier ones as they ended", async ({ page, request }) => {
  await toWhatFor(page, request);
  await page.reload();
  await expect(card(page, "sign-in").getByText("Uses the server's token")).toBeVisible();
  await expect(widget(page).getByText("Automate tech projects")).toBeVisible();
  await expect(widget(page)).toHaveCount(1);
  await expect(page.getByRole("radio", { name: "That's right" })).toBeDisabled();
  await expect(composer(page)).toBeDisabled();
});

test("a reload after the sign-in finished and before it was answered gets Continue", async ({ page, request }) => {
  await control(request, "/onboarding/fresh");
  await control(request, "/claude-login/signed-in", { clot: "home" });
  await gotoLive(page, "/c/home");
  await expect(live(page, "sign-in").getByText("Signed in as owner@example.com")).toBeVisible();
  await expect(page.getByRole("button", { name: "Use the server's token for now" })).toHaveCount(0);
  await live(page, "sign-in").getByRole("button", { name: "Continue" }).click();
  await expect(widget(page).getByText("That's right")).toBeVisible();
});

test("a card posted again after a restart replaces the old one, which says so and not Skipped", async ({ page, request }) => {
  await toWhatFor(page, request);
  const old = await widget(page).getAttribute("data-setup-message");
  await control(request, "/onboarding/restart");
  const replaced = page.locator(`[data-setup-message="${old}"]`);
  await expect(replaced).toContainText("Replaced below");
  await expect(replaced).not.toContainText("Skipped");
  await expect(replaced.getByRole("button", { name: "Next" })).toBeDisabled();
  await expect(widget(page)).toHaveCount(1);
  await next(page, "Organize my personal life");
  await expect(live(page, "composio")).toBeVisible();
  const composio = await live(page, "composio").getAttribute("data-setup-message");
  await control(request, "/onboarding/restart");
  await expect(page.locator(`[data-setup-message="${composio}"]`)).toContainText("Replaced below");
});

test("the setup chat's Clot cannot be deleted, and says why beside the disabled controls", async ({ page, request }) => {
  await begin(page, request);
  await page.locator('[data-rail-clot="home"]').click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "Delete Clot" })).toHaveAttribute("data-disabled", "");
  await expect(menu.getByText("Finish setup first")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.goto("/settings/clots");
  await expect(page.getByRole("button", { name: "Delete Home" })).toBeDisabled();
  await expect(page.getByText("Finish setup first")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete Truecast" })).toBeEnabled();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test("Skip setup is in the header and asks first", async ({ page, request }) => {
    await begin(page, request);
    await expect(page.getByRole("button", { name: "Skip setup" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    await page.getByRole("button", { name: "Skip setup" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Skip setup" }).click();
    await expect(page.getByText(SKIP_LINE)).toBeVisible();
  });
});
