import { expect, test, type Locator, type Page } from "@playwright/test";
import { clearFailures, control, expectNoSeriousViolations, gotoLive, improve, memoryState } from "./helpers";

// Memory proposals, against the fake daemon's real proposal code over in-memory folders (e2e/fake-memory.mts). What the real
// containers do is the daemon's own tests' business, not this one's.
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

// Several turns and reloads in each: more than the default on a busy machine.
test.describe.configure({ timeout: 120_000 });

const GH = "global-clot-github-cli.md";
const card = (page: Page) => page.locator("[data-ask-id]");
const reply = (page: Page, text: string | RegExp) => page.locator('[data-message-kind="clot"]').filter({ hasText: text });

/** Types a message in the open chat and waits for the reply to it. */
async function say(page: Page, clot: string, text: string): Promise<void> {
  const box = page.getByLabel(`Message ${clot}`);
  const before = await page.locator('[data-message-kind="clot"]').count();
  await box.fill(text);
  await box.press("Enter");
  await expect.poll(() => page.locator('[data-message-kind="clot"]').count(), { timeout: 15_000 }).toBeGreaterThan(before);
  await expect(page.locator('[data-message-kind="clot"][data-streaming="true"]')).toHaveCount(0, { timeout: 15_000 });
}

/** The two corrections that lead to the GitHub preference. */
async function correctTwice(page: Page, clot = "Home"): Promise<void> {
  await say(page, clot, "Use gh for GitHub.");
  await say(page, clot, "Again, use the gh CLI, not the web.");
}

async function choose(page: Page, label: "Only this Clot" | "All Clots"): Promise<void> {
  await card(page).getByRole("button", { name: label }).click();
  await card(page).getByRole("button", { name: "Confirm" }).click();
}

/** Refuses a card: Deny is picked like a scope and carried out by Confirm. */
async function deny(card: Locator): Promise<void> {
  await card.getByRole("button", { name: "Deny" }).click();
  await card.getByRole("button", { name: "Confirm" }).click();
}

const outcome = (page: Page, text: string | RegExp) => page.locator("[data-ask-outcome]").filter({ hasText: text });
/** The line an answered card about the GitHub preference folds into. */
const SAVED_ALL = "Saved “Use gh for GitHub” for every Clot.";

for (const size of WIDTHS) {
  test(`Local preference (${size.name}): one card, plain prose, keyboard reachable, saved for this Clot only`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await gotoLive(page, "/c/home");
    await correctTwice(page);

    await expect(card(page)).toHaveCount(1);
    await expect(card(page).getByRole("heading", { name: "Remember “Use gh for GitHub”?" })).toBeVisible();
    await expect(card(page).locator("[data-proposal-recommended]")).toContainText("All Clots");
    // The values of the labelled fields share a left edge.
    expect(new Set(await card(page).locator("dl dd").evaluateAll((all) => all.map((d) => Math.round(d.getBoundingClientRect().x)))).size).toBe(1);
    // Only `gh` is set as code, in body text.
    await expect(card(page).locator("code").filter({ hasText: /^gh$/ })).toHaveCount(1);
    await expect(card(page).getByText(/Use the authenticated/)).toHaveCSS("font-family", /Rethink Sans/);
    // Nothing is chosen for the user, and nothing has a deadline.
    await expect(card(page).locator('[aria-pressed="true"]')).toHaveCount(0);
    // Confirm is there from the start, off and not filled until something is picked.
    await expect(card(page).getByRole("button", { name: "Confirm" })).toBeDisabled();
    await expect(card(page).getByRole("button", { name: "Confirm" })).toHaveAttribute("data-variant", "outline");
    await expect(card(page).locator("[data-timer]")).toHaveCount(0);
    // Picking anything, Deny too, moves no button and changes neither the card's height nor any button's width.
    const boxes = () => card(page).getByRole("group", { name: "Your choice" }).getByRole("button").evaluateAll((all) => all.map((b) => [Math.round(b.getBoundingClientRect().x), Math.round(b.getBoundingClientRect().y), Math.round(b.getBoundingClientRect().width)]));
    const height = async () => Math.round((await card(page).boundingBox())!.height);
    const before = await boxes();
    const tall = await height();
    for (const label of ["Deny", "Only this Clot", "All Clots"]) {
      await card(page).getByRole("button", { name: label }).click();
      await expect(card(page).getByRole("button", { name: label })).toHaveAttribute("data-variant", "default");
      expect(await boxes()).toEqual(before);
      expect(await height()).toBe(tall);
    }
    // The picked one is the filled option, and Confirm is ready.
    await expect(card(page).getByRole("button", { name: "All Clots" })).toHaveAttribute("aria-pressed", "true");
    await expect(card(page).getByRole("button", { name: "Confirm" })).toBeEnabled();
    await page.reload();
    // No sideways scroll at this width.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await expectNoSeriousViolations(page);

    await expect(card(page).getByRole("button", { name: "Confirm" })).toBeDisabled();
    await card(page).getByRole("button", { name: "Deny" }).focus();
    await page.keyboard.press("Tab");
    await expect(card(page).getByRole("button", { name: "Only this Clot" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(card(page).getByRole("button", { name: "All Clots" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await expect(card(page).locator('[data-proposal-consequence="clot"]')).toContainText("Saved to Home's own memory");
    await expect(card(page).locator('[data-proposal-file="clot"]')).toHaveText("github-cli.md");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(card(page).getByRole("button", { name: "Confirm" })).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(outcome(page, "Saved “Use gh for GitHub” for Home only.")).toBeVisible();
    // The line the card folded into has the focus the card had, not the page's body.
    await expect(outcome(page, "Saved “Use gh for GitHub” for Home only.")).toBeFocused();
    const state = await memoryState(request);
    expect(state.folders.home!.files["github-cli.md"]).toContain("Use the authenticated `gh` CLI");
    expect(state.folders.Truecast?.files["github-cli.md"]).toBeUndefined();
    expect(state.shared).toEqual({});
    expect(state.updates.Truecast).toEqual([]);
  });
}

test("Global delivery: no idle turn, and one note on each Clot's next message, event and hand-over", async ({ page, request }) => {
  await gotoLive(page, "/c/home");
  await correctTwice(page);
  await choose(page, "All Clots");
  await expect(outcome(page, SAVED_ALL)).toBeVisible();
  let state = await memoryState(request);
  expect(state.inputs.Truecast ?? []).toEqual([]);
  expect(state.inputs.Encryptify ?? []).toEqual([]);
  expect(state.folders.Truecast!.files[GH]).toContain("Use the authenticated");
  expect(state.updates.Truecast).toHaveLength(1);

  const given = async (clot: string) => (await memoryState(request)).inputs[clot] ?? [];
  const carrying = async (clot: string) => (await given(clot)).filter((input) => input.includes('A global memory was added: "Use gh for GitHub"'));
  const next = async (clot: string, send: () => Promise<unknown>) => {
    const count = (await given(clot)).length;
    await send();
    await expect.poll(async () => (await given(clot)).length, { timeout: 15_000 }).toBe(count + 1);
    await expect.poll(async () => (await memoryState(request)).pending[clot]).toEqual([]);
  };
  // A message for one Clot, an event for another, a hand-over to the first run again: each on a fresh change.
  await next("Truecast", () => improve(request, "type", { clot: "Truecast", text: "hello" }));
  expect(await carrying("Truecast")).toHaveLength(1);
  await next("Truecast", () => improve(request, "type", { clot: "Truecast", text: "again" }));
  expect(await carrying("Truecast")).toHaveLength(1);
  await next("Encryptify", () => control(request, "/event", { clot: "Encryptify", title: "Issue #7 opened" }));
  expect(await carrying("Encryptify")).toHaveLength(1);
  await next("Encryptify", () => control(request, "/event", { clot: "Encryptify", title: "Issue #8 opened" }));
  expect(await carrying("Encryptify")).toHaveLength(1);

  await improve(request, "shared", { file: GH, text: "---\nname: Use gh for GitHub\ndescription: how to reach GitHub\ntype: feedback\n---\n\nUse `gh`.\n" });
  await next("Truecast", () => control(request, "/hand-over", { from: "home", to: "Truecast", task: "Look at the release." }));
  expect((await given("Truecast")).filter((input) => input.includes("was changed"))).toHaveLength(1);
  await next("Truecast", () => control(request, "/hand-over", { from: "home", to: "Truecast", task: "And the notes." }));
  expect((await given("Truecast")).filter((input) => input.includes("was changed"))).toHaveLength(1);

  // Nothing of the evidence reaches another Clot.
  state = await memoryState(request);
  for (const input of [...state.inputs.Truecast!, ...state.inputs.Encryptify!]) expect(input).not.toContain("corrected me twice");
});

for (const size of WIDTHS) {
  test(`Pending and denied (${size.name}): the card outlives timeouts, a restart and a close; a no holds until something new`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await control(request, "/timeout", { minutes: 0.02 });
    await gotoLive(page, "/c/home");
    await correctTwice(page);
    const id = await card(page).getAttribute("data-ask-id");
    await page.waitForTimeout(2000);
    await improve(request, "restart");
    await page.getByLabel("Message Home").fill("/close nosummary");
    await page.getByLabel("Message Home").press("Enter");
    // The card was made in this session, so the close waits its five minutes for an answer.
    await expect(page.locator("[data-closing-note]")).toBeVisible();
    await control(request, "/audit/advance", { ms: 300_000 });
    await expect(page.getByText("New session, started from scratch at your request.")).toBeVisible({ timeout: 15_000 });
    await gotoLive(page, "/c/home");
    await expect(card(page)).toHaveAttribute("data-ask-id", id!);

    // Deny is not carried out by the click that picks it.
    await card(page).getByRole("button", { name: "Deny" }).click();
    await expect(card(page)).toHaveCount(1);
    await expect(outcome(page, "Declined “Use gh for GitHub”. Nothing changed.")).toHaveCount(0);
    await card(page).getByRole("button", { name: "Confirm" }).click();
    await expect(outcome(page, "Declined “Use gh for GitHub”. Nothing changed.")).toBeVisible();
    // The same correction again, word for word.
    await say(page, "Home", "Use gh for GitHub.");
    await expect(reply(page, "turned this down")).toBeVisible();
    await expect(card(page)).toHaveCount(0);
    // Something new said about it.
    await say(page, "Home", "The web UI broke my review, use gh from now on.");
    await expect(card(page)).toHaveCount(1);
    await deny(card(page));
    await say(page, "Home", "Stop suggesting that.");
    await expect(reply(page, "nothing more about github-cli from me")).toBeVisible();
    await say(page, "Home", "Please use gh for every pull request too.");
    await expect(reply(page, "stop suggesting")).toBeVisible();
    await expect(card(page)).toHaveCount(0);
    const state = await memoryState(request);
    expect(state.writes).toEqual([]);
    expect(state.shared).toEqual({});
    expect(state.suppressions.home).toEqual(["github-cli"]);
    await control(request, "/timeout", { minutes: 10 });
  });
}

test("Stale change and recovery: a changed target is shown again, and a failed write is never a success", async ({ page, request }) => {
  await gotoLive(page, "/c/home");
  await correctTwice(page);
  await choose(page, "All Clots");
  await expect(outcome(page, SAVED_ALL)).toBeVisible();
  await say(page, "Home", "remember github-cli: Use `gh` with --json.");
  await expect(card(page)).toHaveCount(1);
  await improve(request, "shared", { file: GH, text: "---\nname: Use gh for GitHub\ndescription: how to reach GitHub\ntype: feedback\n---\n\nUse `gh`, never hub.\n" });
  await choose(page, "All Clots");
  // The words the card was made against are gone: nothing was written, and the next card shows them as they are.
  await expect(outcome(page, /changed since you saw this/)).toBeVisible();
  expect((await memoryState(request)).shared[GH]).toContain("never hub");
  await expect(card(page)).toHaveCount(1);
  await card(page).getByRole("button", { name: "All Clots" }).click();
  await expect(card(page).locator('[data-diff-line="removed"]').filter({ hasText: "never hub" })).toBeVisible();
  await expectNoSeriousViolations(page);
  await card(page).getByRole("button", { name: "Confirm" }).click();
  await expect(outcome(page, SAVED_ALL)).toHaveCount(2);
  expect((await memoryState(request)).shared[GH]).toContain("--json");

  // A write that fails: said as a failure, only the same choice again, and one write once the folder is back.
  await say(page, "Home", "remember tabs: Use tabs.");
  await improve(request, "down", { clot: "home" });
  await choose(page, "Only this Clot");
  await expect(card(page).getByRole("alert")).toContainText("could not be written");
  await expect(card(page).getByRole("button", { name: "All Clots" })).toHaveCount(0);
  await expect(outcome(page, "Saved “tabs” for Home only.")).toHaveCount(0);
  await improve(request, "down", { clot: "home", on: false });
  await choose(page, "Only this Clot");
  await expect(outcome(page, "Saved “tabs” for Home only.")).toBeVisible();
  await page.reload();
  await expect(card(page)).toHaveCount(0);
  await expect(outcome(page, "Saved “tabs” for Home only.")).toHaveCount(1);
  const state = await memoryState(request);
  expect(state.writes.filter((w) => w.files.includes("tabs.md"))).toHaveLength(1);
});

test("History and reversal: what changed is listed, undone by a reviewed inverse, and /memory undo still works", async ({ page, request }) => {
  await improve(request, "folder", { clot: "home", put: { "own.md": "Mine.\n" }, index: "- [Own](own.md) — keep\n" });
  await gotoLive(page, "/c/home");
  await correctTwice(page);
  await choose(page, "All Clots");
  await expect(outcome(page, SAVED_ALL)).toBeVisible();

  await say(page, "Home", "What did you improve recently?");
  await expect(reply(page, "saved for every Clot")).toBeVisible();
  await say(page, "Home", "undo that");
  await expect(card(page).getByRole("heading", { name: "Undo “Use gh for GitHub”?" })).toBeVisible();
  await expect(card(page).getByRole("button", { name: "Only this Clot" })).toHaveCount(0);
  await choose(page, "All Clots");
  await expect(outcome(page, SAVED_ALL)).toHaveCount(1);
  await expect(outcome(page, "Removed “Use gh for GitHub” for every Clot.")).toBeVisible();
  let state = await memoryState(request);
  expect(state.shared).toEqual({});
  expect(state.folders.home!.files["own.md"]).toBe("Mine.\n");
  expect(state.folders.home!.index).toContain("- [Own](own.md) — keep");
  expect(state.updates.Truecast).toEqual([expect.stringContaining("was removed")]);
  await say(page, "Home", "What did you improve recently?");
  await expect(reply(page, "undone since")).toBeVisible();

  // The commands, on a shared memory of their own.
  await improve(request, "shared", { file: "global-clot-pet.md", text: "---\nname: Pet\ndescription: the user's pet\ntype: user\n---\n\nA ferret.\n" });
  await page.getByLabel("Message Home").fill("/memory");
  await page.getByLabel("Message Home").press("Enter");
  await expect(page.getByText("Global memories in force:")).toBeVisible();
  await page.getByLabel("Message Home").fill("/memory undo");
  await page.getByLabel("Message Home").press("Enter");
  await expect(page.getByText(/Undid the addition of global memory Pet/)).toBeVisible();
  state = await memoryState(request);
  expect(state.shared).toEqual({});
});

test("Recovery and admission: a full queue, an index too long to read, a rewind, and a follow-up behind a memory change", async ({ page, request }) => {
  await gotoLive(page, "/c/home");
  for (let n = 1; n <= 5; n += 1) await say(page, "Home", `remember note-${n}: Note ${n}.`);
  await say(page, "Home", "remember note-6: Note 6.");
  await expect(reply(page, "Try again once one is answered")).toBeVisible();
  await expect(card(page)).toHaveCount(5);
  await deny(card(page).first());
  await expect(card(page)).toHaveCount(4);
  await say(page, "Home", "remember note-6: Note 6.");
  await expect(card(page)).toHaveCount(5);

  await improve(request, "reset");
  await improve(request, "index", { clot: "home" });
  await page.reload();
  await say(page, "Home", "remember tea: Green tea, no sugar.");
  await card(page).getByRole("button", { name: "Only this Clot" }).click();
  await expect(card(page).locator('[data-proposal-consequence="clot"]')).toContainText("falls past");

  // A rewind takes the waiting card back, and a restart brings no ghost of it.
  const message = page.locator('[data-message-kind="user"]').filter({ hasText: "remember tea" });
  await message.hover();
  await message.getByRole("button", { name: "Rewind to here" }).click();
  await expect(card(page)).toHaveCount(0);
  await improve(request, "restart");
  await page.reload();
  await expect(card(page)).toHaveCount(0);
  expect((await memoryState(request)).proposals.map((p) => p.decision)).toEqual(["withdrawn"]);
  await page.getByLabel("Message Home").fill("");
  await say(page, "Home", "remember tea: Green tea, no sugar.");
  await expect(card(page)).toHaveCount(1);

  // Approve for every Clot while a peer is busy, then send it a follow-up: it waits, and carries the note.
  await improve(request, "type", { clot: "Truecast", text: "write slowly" });
  await choose(page, "All Clots");
  await expect(outcome(page, "Saved “tea” for every Clot.")).toBeVisible();
  await improve(request, "type", { clot: "Truecast", text: "and then this" });
  let state = await memoryState(request);
  expect(state.pending.Truecast).toEqual(["and then this"]);
  await page.goto("/c/Truecast");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(async () => (await memoryState(request)).pending.Truecast, { timeout: 15_000 }).toEqual([]);
  state = await memoryState(request);
  expect(state.inputs.Truecast!.at(-1)).toContain("and then this");
  expect(state.inputs.Truecast!.at(-1)).toContain("A global memory was added");

  // A folder that stays down is said to the user, and the input waits for it.
  await improve(request, "down", { clot: "Encryptify" });
  await improve(request, "shared", { file: "global-clot-pet.md", text: "---\nname: Pet\ndescription: the user's pet\ntype: user\n---\n\nA ferret.\n" });
  await page.goto("/c/Encryptify");
  const box = page.getByLabel("Message Encryptify");
  await box.fill("are you there");
  await box.press("Enter");
  await expect(page.getByText(/I can't update my memory right now/)).toBeVisible({ timeout: 15_000 });
  expect((await memoryState(request)).pending.Encryptify).toEqual(["are you there"]);
  await improve(request, "down", { clot: "Encryptify", on: false });
  await expect(reply(page, "You said: are you there")).toBeVisible({ timeout: 45_000 });
});

// TEMPORARY, with the two designs of a card's choice (components/clots/proposal-direction.ts): the questionnaire (A) is chosen with ?card=a,
// the buttons (B) are the default. Delete with the one that loses.
test("Direction A, the questionnaire: Deny needs Confirm too, every row says what it does, and picking changes nothing in the card's size", async ({ page, request }) => {
  await gotoLive(page, "/c/home?card=a");
  await correctTwice(page);
  await expect(card(page)).toHaveCount(1);
  const rows = card(page).getByRole("radio");
  await expect(rows).toHaveCount(3);
  await expect(card(page).locator('[data-proposal-consequence="all"]')).toContainText("Saved for every Clot");
  await expect(card(page).locator('[data-proposal-consequence="deny"]')).toContainText("Nothing is saved");
  await expect(card(page).locator('[data-proposal-file="clot"]')).toHaveText("github-cli.md");
  await expect(rows.first()).not.toBeChecked();
  await expect(card(page).getByRole("button", { name: "Confirm" })).toBeDisabled();
  const height = async () => Math.round((await card(page).boundingBox())!.height);
  const tall = await height();
  for (const label of ["Deny", "Only this Clot", "All Clots"]) {
    await card(page).getByRole("radio", { name: label }).check({ force: true });
    expect(await height()).toBe(tall);
  }
  await expectNoSeriousViolations(page);
  await card(page).getByRole("radio", { name: "Deny" }).check({ force: true });
  await expect(outcome(page, /Declined/)).toHaveCount(0);
  await card(page).getByRole("button", { name: "Confirm" }).click();
  await expect(outcome(page, "Declined “Use gh for GitHub”. Nothing changed.")).toBeVisible();
  expect((await memoryState(request)).shared).toEqual({});
});

test.describe("Direction B on a touch screen", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("a tap picks the option and shows what it does, as a hover would", async ({ page }) => {
    await gotoLive(page, "/c/home");
    // Enter is a new line on a touch screen: each message goes with the Send button.
    for (const text of ["Use gh for GitHub.", "Again, use the gh CLI, not the web."]) {
      await page.getByLabel("Message Home").fill(text);
      await page.getByRole("button", { name: "Send" }).tap();
      await expect(page.locator('[data-message-kind="user"]').filter({ hasText: text })).toBeVisible();
      await expect(page.locator('[data-message-kind="clot"][data-streaming="true"]')).toHaveCount(0, { timeout: 15_000 });
    }
    await expect(card(page)).toHaveCount(1);
    await card(page).getByRole("button", { name: "Only this Clot" }).tap();
    await expect(page.getByRole("tooltip").first()).toContainText("Saved to Home's own memory");
    await expect(card(page).getByRole("button", { name: "Only this Clot" })).toHaveAttribute("aria-pressed", "true");
    await card(page).getByRole("button", { name: "Deny" }).tap();
    await expect(page.getByRole("tooltip").first()).toContainText("Nothing is saved");
  });
});
