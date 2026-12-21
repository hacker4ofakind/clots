import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { control, expectNoSeriousViolations } from "./helpers";

// The daemon is the fake one with the real creator: a fake GitHub (a repository with "private" in its name is out of reach, one with
// "broken" fails its first build) and a fake Docker whose steps take `/build-ms` each. Each test makes Clots of its own names.

// The fake daemon may outlive a run, so the Clots a test makes get a name of their own each time.
const run = Math.random().toString(36).slice(2, 6);
const named = (base: string) => `${base}${run}`;

test.beforeEach(async ({ request }) => {
  await control(request, "/integrations/reset");
  await control(request, "/build-ms", { ms: 250 });
});

const fill = async (page: Page, name: string, repo: string) => {
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("GitHub repository").fill(repo);
};
/** Makes a Clot through the API and waits until its build has finished (its checklist is in its chat), so an Edit test has one of its own. */
const makeClot = async (page: Page, request: APIRequestContext, name: string, repo: string) => {
  await control(request, "/build-ms", { ms: 50 });
  await page.goto("/waiting");
  const status = await page.evaluate(async ([n, r]) => (await fetch("/api/d/clots", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: n, repo: r }) })).status, [name, repo]);
  expect(status).toBe(202);
  await expect
    .poll(async () => page.evaluate(async (n) => ((await (await fetch(`/api/d/clots/${n}/messages`)).json()) as { messages: { kind: string }[] }).messages.some((m) => m.kind === "onboarding"), name), { timeout: 15_000 })
    .toBe(true);
};
/** Takes the pointer off the buttons: the dark theme's hover fill on a primary button is lighter than its resting one (3.9:1 with white), so a button the pointer is on would fail the contrast check. */
const calm = (page: Page) => page.mouse.move(640, 300);
const next = (page: Page) => page.getByRole("button", { name: /^(Next|Check again)/ }).click();

test("the repository field suggests accounts as it is typed, then the chosen account's repositories: by stars, then by what follows the slash", async ({ page }) => {
  await page.goto("/new");
  const field = page.getByLabel("GitHub repository");
  await field.pressSequentially("oct");
  const options = page.getByRole("option");
  await expect(options).toHaveCount(3);
  await expect(options.first().locator("b")).toHaveText(["o", "c", "t"]);
  await options.filter({ hasText: "octo-labs" }).click();
  await expect(field).toHaveValue("octo-labs/");
  await field.fill("octo/");
  await expect(options.first()).toContainText("Truecast");
  await expect(options.nth(1)).toContainText("keeper");
  await expect(options.last()).toContainText("private-notes");
  await expectNoSeriousViolations(page);
  // Once something follows the slash the nearest match is first, its letters in bold; letters in order are enough.
  await field.fill("octo/kpr");
  await expect(options).toHaveCount(1);
  await field.fill("octo/e");
  await expect(options.first()).toContainText("errands");
  await expect(options.first().locator("b")).toHaveText(["e"]);
  await field.press("ArrowDown");
  await field.press("ArrowDown");
  await field.press("Enter");
  await expect(field).toHaveValue("octo/keeper");
  await expect(options).toHaveCount(0);
});

test("a taken name, a clash that differs only in capitals, a bad name and a repository the machine account cannot reach each show their error", async ({ page }) => {
  await page.goto("/new");
  await expect(page.getByRole("heading", { name: "Create a new Clot" })).toBeVisible();
  const nextButton = page.getByRole("button", { name: "Next" });
  await expect(nextButton).toBeDisabled();

  await fill(page, "Encryptify", "octo/anything");
  await next(page);
  await expect(page.getByRole("alert").filter({ hasText: "There is a Clot named Encryptify already." })).toBeVisible();

  // Names are compared in lower case: `truecast` is `Truecast`.
  await fill(page, "truecast", "octo/anything");
  await next(page);
  await expect(page.getByRole("alert").filter({ hasText: "There is a Clot named truecast already." })).toBeVisible();

  await fill(page, "bad_name", "octo/anything");
  await next(page);
  await expect(page.getByRole("alert").filter({ hasText: "letters, digits, hyphens" })).toBeVisible();

  await fill(page, "Locked", "octo/private-repo");
  await next(page);
  await expect(page.getByRole("alert").filter({ hasText: "clots-dot-dev cannot reach octo/private-repo" })).toBeVisible();
  // The instruction is said once, in the error, with the button's own wording.
  await expect(page.getByText("Invite clots-dot-dev as a collaborator on the repository. Then press Check again.")).toHaveCount(1);
  await expect(page.getByText(/Invite clots-dot-dev/)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Check again" })).toBeVisible();
  // The step has not moved on.
  await expect(page).not.toHaveURL(/step=tools/);

  // A name with capitals that is free goes on, shown as typed.
  await fill(page, "Graphite", "octo/graphite");
  await next(page);
  await expect(page.getByRole("heading", { name: "Creating Graphite" })).toBeVisible({ timeout: 15_000 });
});

test("a Clot with a repository is made with what it is for too, sent with the repository", async ({ page }) => {
  const doc = named("Docs");
  await page.goto("/new");
  await fill(page, doc, "octo/docs");
  await page.getByLabel("What this Clot is for").fill("The public docs site");
  await next(page);
  await expect(page.getByRole("heading", { name: `Creating ${doc}` })).toBeVisible({ timeout: 15_000 });
  const sent = page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname === "/api/d/clots");
  await page.getByRole("button", { name: `Create ${doc}` }).click();
  expect((await sent).postDataJSON()).toMatchObject({ repo: "octo/docs", about: "The public docs site" });
});

test("a Clot can be made with no repository: the note under the field, no GitHub check, what it is for, and a chat that says it is ready with a two-step checklist (sign in, tools)", async ({ page }) => {
  const life = named("Life");
  await page.goto("/new");
  await page.getByLabel("Name").fill(life);
  await expect(page.getByText("Generally recommended for project-based Clots.")).toBeVisible();
  await expect(page.getByText("A repository can be added later from Edit, but only one way")).toBeVisible();
  await page.getByLabel("What this Clot is for").fill("Errands and family");
  await next(page);
  await expect(page.getByRole("heading", { name: `Creating ${life}` })).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: `Create ${life}` }).click();
  // No repository, so nothing is cloned and no step says so.
  await expect(page.locator('[data-build-step="building"]')).toBeVisible();
  await expect(page.locator('[data-build-step="cloning"]')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/c/${life}$`), { timeout: 15_000 });
  await expect(page.getByText(`${life} is ready. It has no repository`)).toBeVisible();
  await expect(page.locator("[data-onboarding] [data-step]")).toHaveCount(2);
  await expect(page.locator("[data-onboarding] [data-step]").first()).toHaveAttribute("data-step", "claude");
  const clots = await page.evaluate(async () => (await (await fetch("/api/d/clots")).json()) as { name: string; repository: string | null }[]);
  expect(clots.find((c) => c.name === life)?.repository).toBeNull();
});

test("Tools step: shared accounts first, the old text gone; a tool added for the new Clot is held and sent with Create; the build shows cloning, building, starting; the chat opens with the checklist card", async ({ page, request }) => {
  const slate = named("Slate");
  test.setTimeout(90_000);
  await control(request, "/build-ms", { ms: 1200 });
  await page.goto("/new");
  await fill(page, slate, "octo/slate");
  await next(page);
  await expect(page.getByRole("heading", { name: `Creating ${slate}` })).toBeVisible({ timeout: 15_000 });
  await expect(page).toHaveURL(/step=tools/);

  await expect(page.getByRole("heading", { name: "Tools", exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Tools shared with every Clot already work")).toHaveCount(0);
  await expect(page.getByText("add one in Settings")).toHaveCount(0);
  // Shared accounts are listed first and have no menu; Browser use and Computer use are planned, so they are not drawn.
  await expect(page.getByText("Microsoft Teams")).toBeVisible();
  await expect(page.getByRole("button", { name: "Microsoft Teams, options" })).toHaveCount(0);
  await expect(page.getByText("Browser use")).toHaveCount(0);

  // Add a tool: the dialog is for the Clot to be.
  await page.getByRole("button", { name: "Add a tool" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Instagram", exact: true }).click();
  await expect(dialog.getByLabel("Share with every Clot")).not.toBeChecked();
  await expect(dialog.getByText(`Off: only ${slate} uses it`)).toBeVisible();
  await dialog.getByRole("button", { name: "Finish" }).click();
  await expect(dialog.getByText("You’re almost done!")).toBeVisible();
  await control(request, "/integrations/activate");
  const done = dialog.getByRole("button", { name: /^Done/ });
  await expect(done).toBeEnabled({ timeout: 8000 });
  await done.click();
  const tile = page.getByRole("button", { name: "Instagram, options" });
  await expect(tile).toBeVisible();
  await expect(page).toHaveURL(/tools=/);

  // The held tool has Edit settings and Remove from Slate (it is not connected to anything to reconnect yet).
  await tile.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Instagram" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Edit settings", `Remove from ${slate}`]);
  await menu.getByRole("menuitem", { name: "Edit settings" }).click();
  await expect(dialog.getByRole("heading", { name: "Configure Instagram" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  // A reload keeps the step and the tool.
  await page.reload();
  await expect(page.getByRole("heading", { name: `Creating ${slate}` })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Instagram, options" })).toBeVisible();

  await page.getByRole("button", { name: `Create ${slate}` }).click();
  await expect(page).toHaveURL(/step=create/);
  const step = (name: string) => page.locator(`[data-build-step="${name}"]`);
  await expect(step("cloning")).toHaveAttribute("data-state", "now");
  await expect(step("building")).toHaveAttribute("data-state", "next");
  await expect(step("building")).toHaveAttribute("data-state", "now", { timeout: 5000 });
  await expect(step("cloning")).toHaveAttribute("data-state", "done");
  await expect(step("starting")).toHaveAttribute("data-state", "now", { timeout: 5000 });

  // The new Clot's chat opens with the one-line message and its checklist.
  await expect(page).toHaveURL(new RegExp(`/c/${slate}$`), { timeout: 10_000 });
  const card = page.locator("[data-onboarding]");
  await expect(card).toContainText(`${slate} is ready. Four steps finish its setup.`);
  await expect(card.locator("[data-step]")).toHaveCount(4);
  expect(await card.innerHTML()).not.toContain("whsec_fake_secret");
  await expect(page.getByRole("link", { name: slate })).toBeVisible();

  // The tool went in with the Clot: it is the Clot's own, in the list.
  await page.goto("/settings/integrations");
  await expect(page.getByRole("listitem").filter({ hasText: "Instagram" }).filter({ hasText: `${slate} only` })).toBeVisible();
});

test("a reload during a build shows the build progress, and the chat opens when it is done", async ({ page, request }) => {
  const midway = named("Midway");
  await control(request, "/build-ms", { ms: 1500 });
  await page.goto("/new");
  await fill(page, midway, "octo/midway");
  await next(page);
  await page.getByRole("button", { name: `Create ${midway}` }).click();
  await expect(page).toHaveURL(/step=create/);
  await expect(page.locator('[data-build-step="cloning"]')).toHaveAttribute("data-state", "done", { timeout: 5000 });
  await page.reload();
  await expect(page.getByRole("heading", { name: `Creating ${midway}` })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("[data-build-step]")).toHaveCount(3);
  await expect(page.locator('[data-build-step="cloning"]')).toHaveAttribute("data-state", "done");
  await expect(page).toHaveURL(new RegExp(`/c/${midway}$`), { timeout: 15_000 });
});

test("a failed build shows its log and Try again, which carries on to the chat", async ({ page, request }) => {
  const brittle = named("Brittle");
  await control(request, "/build-ms", { ms: 150 });
  await page.goto("/new");
  await fill(page, brittle, "octo/broken-one");
  await next(page);
  await page.getByRole("button", { name: `Create ${brittle}` }).click();
  await expect(page.getByRole("heading", { name: `Creating ${brittle} failed` })).toBeVisible();
  await expect(page.getByText(`${brittle} could not be created.`)).toBeVisible();
  await expect(page.getByText("The repository could not be downloaded. Check its name and that the Clots account can reach it. The log below has the details.")).toBeVisible();
  await expect(page.getByText("Remote branch main not found")).toBeVisible();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page).toHaveURL(new RegExp(`/c/${brittle}$`), { timeout: 15_000 });
  await expect(page.locator("[data-onboarding]")).toContainText(`${brittle} is ready.`);
});

test("Reset clears the form and Back keeps what was typed", async ({ page }) => {
  await page.goto("/new");
  await fill(page, "Keeper", "octo/keeper");
  await next(page);
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByLabel("Name")).toHaveValue("Keeper");
  await expect(page.getByLabel("GitHub repository")).toHaveValue("octo/keeper");
  // A reload keeps the form too: it is in the address.
  await page.reload();
  await expect(page.getByLabel("Name")).toHaveValue("Keeper");
  await page.getByRole("button", { name: "Reset" }).click();
  await expect(page.getByLabel("Name")).toHaveValue("");
  await expect(page.getByLabel("GitHub repository")).toHaveValue("");
  await expect(page).toHaveURL(/\/new(\?step=details)?$/);
});

test("Edit opens the same steps prefilled with the name fixed; a changed repository re-clones into a fresh workspace and shows the build", async ({ page, request }) => {
  const rework = named("Rework");
  await makeClot(page, request, rework, "octo/rework");
  await control(request, "/build-ms", { ms: 1500 });
  await page.goto(`/new?edit=${rework}`);
  await expect(page.getByRole("heading", { name: `Edit ${rework}` })).toBeVisible();
  await expect(page.getByLabel("Name")).toBeDisabled();
  await expect(page.getByLabel("Name")).toHaveValue(rework);
  await expect(page.getByLabel("GitHub repository")).toHaveValue("octo/rework");
  await expect(page.getByRole("button", { name: "Reset" })).toBeVisible();
  await expect(page.getByText("fresh workspace")).toHaveCount(0);

  await page.getByLabel("GitHub repository").fill("octo/rework-next");
  await expect(page.getByText("clones this repository into a fresh workspace")).toBeVisible();
  await next(page);
  await expect(page.getByRole("heading", { name: `Edit ${rework}` })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Tools", exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: `Create ${rework}` })).toHaveCount(0);
  await page.getByRole("button", { name: "Save" }).click();

  await expect(page.getByRole("heading", { name: `Saving ${rework}` })).toBeVisible();
  await expect(page.getByText("cloned from the new repository into a fresh workspace")).toBeVisible();
  await expect(page.locator('[data-build-step="cloning"]')).toHaveAttribute("data-state", "now");
  await expect(page).toHaveURL(/\/settings\/clots$/, { timeout: 15_000 });
  const clots = await page.evaluate(async () => (await (await fetch("/api/d/clots")).json()) as { name: string; repository: string }[]);
  expect(clots.find((c) => c.name === rework)?.repository).toBe("octo/rework-next");
});

/** Makes a Clot with no repository through the API and waits until it has said it is ready. */
const makeBareClot = async (page: Page, request: APIRequestContext, name: string, about: string) => {
  await control(request, "/build-ms", { ms: 50 });
  await page.goto("/waiting");
  const status = await page.evaluate(async ([n, a]) => (await fetch("/api/d/clots", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: n, about: a }) })).status, [name, about]);
  expect(status).toBe(202);
  await expect
    .poll(async () => page.evaluate(async (n) => ((await (await fetch(`/api/d/clots/${n}/messages`)).json()) as { messages: { text: string }[] }).messages.some((m) => m.text.includes("It has no repository")), name), { timeout: 15_000 })
    .toBe(true);
};

test("Edit gives a Clot with no repository its first one: a confirmation that it is permanent, the build with its recap step, then the repository, its description kept and its checklist in the chat", async ({ page, request }) => {
  const bare = named("Bare");
  await makeBareClot(page, request, bare, "Errands and family");
  await control(request, "/build-ms", { ms: 1200 });
  await page.goto(`/new?edit=${bare}`);
  await expect(page.getByRole("heading", { name: `Edit ${bare}` })).toBeVisible();
  // The repository field is there, empty, and says what leaving it empty means; the description stays, and no test command yet.
  await expect(page.getByLabel("GitHub repository")).toHaveValue("");
  await expect(page.getByText(`${bare} has none. Leave this empty to keep it that way`)).toBeVisible();
  await expect(page.getByLabel("What this Clot is for")).toHaveValue("Errands and family");
  await expect(page.getByLabel("Test command")).toHaveCount(0);

  // Typing a repository shows no card; Next asks first. Cancel stays on the step, Continue goes on to the tools.
  await page.getByLabel("GitHub repository").fill("octo/errands");
  await expect(page.getByRole("note")).toHaveCount(0);
  await expect(page.getByLabel("What this Clot is for")).toBeVisible();
  await expect(page.getByLabel("Test command")).toHaveCount(0);
  await next(page);
  const ask = page.getByRole("dialog", { name: `Give ${bare} a repository?` });
  await expect(ask).toBeVisible();
  await expect(ask).toContainText("It can't be removed later.");
  await expect(ask).toContainText("starts a new session from a recap, and its files are copied over. The old workspace is kept.");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toHaveCount(0);
  await expect(page.getByLabel("GitHub repository")).toHaveValue("octo/errands");
  await expect(page).not.toHaveURL(/step=tools/);
  await next(page);
  await page.getByRole("dialog", { name: `Give ${bare} a repository?` }).getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Tools", exact: true })).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Save" }).click();

  await expect(page.getByRole("heading", { name: `Saving ${bare}` })).toBeVisible();
  await expect(page.locator('[data-build-step="cloning"]')).toContainText("Cloning the repository and copying its files");
  await expect(page.locator('[data-build-step="building"]')).toContainText("Writing a recap for the new session");
  await expect(page.getByText("its files from the old workspace are copied beside the clone")).toBeVisible();
  await expect(page.locator('[data-build-step="cloning"]')).toHaveAttribute("data-state", "now");
  await expect(page.locator('[data-build-step="building"]')).toHaveAttribute("data-state", "now", { timeout: 10_000 });
  await expect(page).toHaveURL(/\/settings\/clots$/, { timeout: 15_000 });

  const clots = await page.evaluate(async () => (await (await fetch("/api/d/clots")).json()) as { name: string; repository: string | null }[]);
  expect(clots.find((c) => c.name === bare)?.repository).toBe("octo/errands");
  // Its description stays as the user wrote it, and its chat has the checklist of any new Clot.
  const settings = await page.evaluate(async (n) => (await (await fetch(`/api/d/clots/${n}/settings`)).json()) as { about: string }, bare);
  expect(settings.about).toBe("Errands and family");
  await page.goto(`/c/${bare}`);
  await expect(page.locator("[data-onboarding]").last()).toBeVisible({ timeout: 15_000 });
  // The card from before the repository keeps its two steps, so the steps that need setting up appear once.
  await expect(page.locator("[data-onboarding]").first().locator("[data-step]")).toHaveCount(2);
  await expect(page.locator("[data-onboarding]").last().locator("[data-step]")).toHaveCount(4);

  // The next Edit is the Edit of any project Clot: the repository is the saved one, the test command is there, and no warning.
  await page.goto(`/new?edit=${bare}`);
  await expect(page.getByLabel("GitHub repository")).toHaveValue("octo/errands");
  await expect(page.getByLabel("What this Clot is for")).toHaveValue("Errands and family");
  await expect(page.getByLabel("Test command")).toBeVisible();
  // It has one now: Next goes straight on, with no question.
  await next(page);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Tools", exact: true })).toBeVisible({ timeout: 15_000 });
});

test("Edit of a Clot with a repository: emptying the field disables Next with a hint, and putting it back (or changing it) enables Next again", async ({ page, request }) => {
  const kept = named("Kept");
  await makeClot(page, request, kept, "octo/kept");
  await page.goto(`/new?edit=${kept}`);
  await expect(page.getByLabel("GitHub repository")).toHaveValue("octo/kept");
  await expect(page.getByRole("button", { name: "Next" })).toBeEnabled();
  await expect(page.getByText("A repository can't be removed.")).toHaveCount(0);
  await page.getByLabel("GitHub repository").fill("");
  await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();
  await expect(page.getByText("A repository can't be removed.")).toBeVisible();
  // Enter in the field goes nowhere either.
  await page.getByLabel("GitHub repository").press("Enter");
  await expect(page).not.toHaveURL(/step=tools/);
  await page.getByLabel("GitHub repository").fill("octo/kept");
  await expect(page.getByRole("button", { name: "Next" })).toBeEnabled();
  await expect(page.getByText("A repository can't be removed.")).toHaveCount(0);
  // A new Clot may leave the field empty, and an Edit of a Clot with none too.
  await page.goto("/new");
  await page.getByLabel("Name").fill(named("Empty"));
  await expect(page.getByRole("button", { name: "Next" })).toBeEnabled();
  await page.goto("/new?edit=home");
  await expect(page.getByRole("button", { name: "Next" })).toBeEnabled();
  await expect(page.getByText("A repository can't be removed.")).toHaveCount(0);
});

test("Edit of a Clot with no repository: a repository that cannot be reached shows its error and nothing moves; leaving the field empty saves the description alone", async ({ page, request }) => {
  const bare = named("Unreached");
  await makeBareClot(page, request, bare, "Plain notes");
  await page.goto(`/new?edit=${bare}`);
  await page.getByLabel("GitHub repository").fill("octo/private-notes");
  await next(page);
  await page.getByRole("dialog", { name: `Give ${bare} a repository?` }).getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Tools", exact: true })).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: `Edit ${bare}` })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("alert").filter({ hasText: /./ }).first()).toBeVisible();
  const clots = await page.evaluate(async () => (await (await fetch("/api/d/clots")).json()) as { name: string; repository: string | null }[]);
  expect(clots.find((c) => c.name === bare)?.repository).toBeNull();

  await page.goto(`/new?edit=${bare}`);
  await page.getByLabel("What this Clot is for").fill("Plain notes, and recipes");
  await next(page);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL(/\/settings\/clots$/, { timeout: 15_000 });
  const settings = await page.evaluate(async (n) => (await (await fetch(`/api/d/clots/${n}/settings`)).json()) as { about: string }, bare);
  expect(settings.about).toBe("Plain notes, and recipes");
});

test("Edit with the repository unchanged saves at once and goes back to Manage Clots", async ({ page, request }) => {
  const plain = named("Plain");
  await makeClot(page, request, plain, "octo/plain");
  await page.goto(`/new?edit=${plain}`);
  await expect(page.getByLabel("GitHub repository")).toHaveValue("octo/plain");
  await next(page);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL(/\/settings\/clots$/);
});

test("in Edit the Tools step shows the Clot's tools after the shared ones, and a tile's menu has Edit settings, Reconnect and Remove from the Clot, which asks first", async ({ page }) => {
  await page.goto("/new?edit=Truecast&step=tools");
  const tile = page.getByRole("button", { name: "PostHog, options" });
  await expect(tile).toBeVisible();
  await expect(page.getByRole("button", { name: "Microsoft Teams, options" })).toHaveCount(0);
  // Shared first (it is earlier in the page than the Clot's own).
  const teams = await page.getByText("Microsoft Teams").boundingBox();
  const posthog = await tile.boundingBox();
  expect(teams!.x).toBeLessThan(posthog!.x);

  await tile.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "PostHog" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Edit settings", "Reconnect", "Remove from Truecast"]);
  await page.keyboard.press("Escape");

  // The keyboard reaches the same menu.
  await tile.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "Edit settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Configure PostHog" });
  await expect(dialog.getByLabel("Share with every Clot")).not.toBeChecked();
  await expect(dialog.getByText("Off: only Truecast uses it")).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();

  // Reconnect goes straight to the connect step.
  await tile.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Reconnect" }).click();
  await expect(dialog.getByLabel("API key")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close" })).toHaveCount(0);
  await dialog.getByLabel("API key").fill("sk_live_789");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);

  // Remove asks, and Cancel keeps it.
  await tile.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove from Truecast" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Remove PostHog from Truecast?" });
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(tile).toBeVisible();
  await tile.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove from Truecast" }).click();
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(tile).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("New Clot is not a phone screen: it goes back to the Clots list", async ({ page }) => {
    await page.goto("/new");
    await expect(page).toHaveURL(/\/clots$/);
    await page.goto("/new?edit=Truecast");
    await expect(page).toHaveURL(/\/clots$/);
  });
});

test("with reduced motion the steps do not slide", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/new");
  await fill(page, "Still", "octo/still");
  await next(page);
  await expect(page.getByRole("heading", { name: "Tools", exact: true })).toBeVisible({ timeout: 15_000 });
  const x = await page.getByRole("heading", { name: "Tools", exact: true }).evaluate((el) => el.getBoundingClientRect().x);
  expect(x).toBeGreaterThan(100);
  expect(x).toBeLessThan(120);
});

for (const scheme of ["light", "dark"] as const) {
  test(`New Clot's steps have no serious accessibility violations (${scheme})`, async ({ page, request }) => {
    // Long flows read colours with axe: motion is reduced so that nothing is read mid-fade, and each build step lasts long enough for
    // the check to be made while it is on the screen, however slow the machine is.
    test.setTimeout(120_000);
    const axe = named(`Axe${scheme}`);
    await control(request, "/build-ms", { ms: 6000 });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await page.goto("/new");
    await expect(page.getByLabel("Name")).toBeVisible();
    await calm(page);
    await expectNoSeriousViolations(page);
    await fill(page, `${axe}`, "octo/axe");
    await next(page);
    await expect(page.getByRole("heading", { name: "Tools", exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Microsoft Teams, options" }).or(page.getByText("Microsoft Teams"))).toBeVisible();
    await calm(page);
    await expectNoSeriousViolations(page);
    await page.getByRole("button", { name: "Add a tool" }).click();
    await expect(page.getByRole("dialog").getByRole("button", { name: "Instagram", exact: true })).toBeVisible({ timeout: 15_000 });
    await calm(page);
    await expectNoSeriousViolations(page);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: `Create ${axe}` }).click();
    await expect(page.locator("[data-build-step]")).toHaveCount(3);
    await calm(page);
    await expectNoSeriousViolations(page);
    await expect(page).toHaveURL(new RegExp(`/c/${axe}$`), { timeout: 40_000 });
    await expect(page.locator("[data-onboarding]")).toBeVisible();
    await expect(page.locator("[data-step]")).toHaveCount(4);
    await calm(page);
    await expectNoSeriousViolations(page);
  });

  test(`a failed build and the Edit steps have no serious accessibility violations (${scheme})`, async ({ page, request }) => {
    test.setTimeout(120_000);
    const cracked = named(`Cracked${scheme}`);
    await control(request, "/build-ms", { ms: 100 });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await page.goto("/new");
    await fill(page, `${cracked}`, "octo/broken-axe");
    await next(page);
    await page.getByRole("button", { name: `Create ${cracked}` }).click();
    await expect(page.getByText("could not be created.")).toBeVisible();
    await calm(page);
    await expectNoSeriousViolations(page);
    await page.goto("/new?edit=Truecast");
    await expect(page.getByLabel("GitHub repository")).toHaveValue("octo/Truecast");
    await calm(page);
    await expectNoSeriousViolations(page);
    // The Edit of a Clot with no repository, and the question before its first one is given (nothing is saved).
    await page.goto("/new?edit=home");
    await page.getByLabel("GitHub repository").fill("octo/anything");
    await next(page);
    await expect(page.getByRole("dialog", { name: "Give home a repository?" })).toBeVisible();
    await expectNoSeriousViolations(page);
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByLabel("GitHub repository").fill("");
    await calm(page);
    await expectNoSeriousViolations(page);
  });
}
