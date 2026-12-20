import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { clearFailures, control, expectNoSeriousViolations, gotoLive, memoryState } from "./helpers";

// A session that is closing, against the fake daemon's real handoff, decision window and proposal code (e2e/fake-audit.mts).
// The cases are the stage's manual checklist: `playwright test audit.spec.ts --debug --workers=1 -g "MV-1 "` pauses each at
// its indicated action. What a real container enforces is the daemon's own `audit-integration` test's business.
test.beforeEach(async ({ request }) => {
  await clearFailures(request);
  await control(request, "/improve/reset");
});

test.afterAll(async ({ request }) => {
  await control(request, "/improve/reset");
});

test.describe.configure({ timeout: 120_000 });

const WIDTHS = [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 800 },
];

const CLOSE_NOTE = "Before we close, I'm going to see what we can improve in your setup. I'll ask you before changing anything.";
const FROM_SCRATCH = "New session, started from scratch at your request. Nothing was carried over.";
const GH_FILE = "global-clot-github-cli.md";

/** Stops here under `--debug`, for the step to be done or looked at by hand. */
const pause = async (page: Page) => {
  if (process.env.PWDEBUG) await page.pause();
};
const scenario = (request: APIRequestContext, name: string) => control(request, "/audit/scenario", { name });
const advance = (request: APIRequestContext, ms: number) => control(request, "/audit/advance", { ms });
const sessionOf = async (request: APIRequestContext, clot = "home"): Promise<string> => (await control(request, "/audit/state")).clots[clot].session;

const card = (page: Page) => page.locator("[data-ask-id]");
const cardAbout = (page: Page, title: string) => page.getByRole("region", { name: new RegExp(`“${title}”`) });
const outcome = (page: Page, text: string | RegExp) => page.locator("[data-ask-outcome]").filter({ hasText: text });
const recapButton = (page: Page) => page.getByRole("button", { name: "New session. Recap of the previous one" });
const closingNote = (page: Page) => page.locator("[data-closing-note]");
const box = (page: Page, clot = "Home") => page.getByLabel(`Message ${clot}`);

async function send(page: Page, text: string, clot = "Home"): Promise<void> {
  await box(page, clot).fill(text);
  await box(page, clot).press("Enter");
}

const fits = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

for (const size of WIDTHS) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test(`MV-1 Requested close (${size.name}): one card, nothing saved on preview, then the recap`, async ({ page, request }) => {
      await scenario(request, "MV-1");
      await gotoLive(page, "/c/home");
      const before = await sessionOf(request);
      await pause(page);
      await send(page, "/close");
      await expect(page.getByText(CLOSE_NOTE)).toBeVisible();
      await expect(card(page)).toHaveCount(1);
      await expect(closingNote(page)).toHaveText("Waiting up to five minutes. Messages queue for the next session. You can still answer cards later.");
      await expect(card(page).locator("[data-timer]")).toHaveCount(0);
      await fits(page);
      await expectNoSeriousViolations(page);

      await card(page).getByRole("radio", { name: "Only this Clot" }).check({ force: true });
      await expect(card(page).locator('[data-proposal-consequence="clot"]')).toContainText("Saved to Home's own memory");
      expect((await memoryState(request)).folders.home?.files["github-cli.md"]).toBeUndefined();
      await pause(page);
      await card(page).getByRole("button", { name: "Confirm" }).click();

      await expect(outcome(page, "Saved “Use gh for GitHub” for Home only.")).toBeVisible();
      await expect(recapButton(page)).toBeVisible();
      await expect(closingNote(page)).toHaveCount(0);
      await recapButton(page).click();
      // Saved and accessible, so the recap does not repeat it.
      await expect(page.getByText("Nothing is waiting.")).toBeVisible();
      expect(await sessionOf(request)).not.toBe(before);
      const state = await memoryState(request);
      expect(state.folders.home!.files["github-cli.md"]).toContain("authenticated `gh` CLI");
      expect(state.folders.Truecast?.files["github-cli.md"]).toBeUndefined();
      expect(state.shared).toEqual({});
      expect(state.updates.Truecast).toEqual([]);
    });

    test(`MV-2 Discussion (${size.name}): a replacement voids the old yes, and the deadline does not move`, async ({ page, request }) => {
      await scenario(request, "MV-2");
      await gotoLive(page, "/c/home");
      const before = await sessionOf(request);
      await send(page, "/close");
      await expect(card(page)).toHaveCount(2);
      const oldId = await cardAbout(page, "tabs").getAttribute("data-ask-id");
      await advance(request, 285_000); // the clock also runs in real time, so some seconds are left for the steps that follow
      await pause(page);
      await page.getByRole("button", { name: "Discuss “tabs”" }).click();
      await expect(page.locator("[data-discussing]")).toContainText("Discussing “tabs”");
      await send(page, "Make it shorter, please.");
      await expect(page.locator('[data-discussion="revised"]')).toHaveText("Revised “tabs”");
      await expect(cardAbout(page, "tabs")).toContainText("Use tabs.");
      // The box is the chat's own again once its card has moved on.
      await expect(page.locator("[data-discussing]")).toHaveCount(0);

      await pause(page);
      const old = await page.evaluate(async (id) => (await fetch(`/api/d/asks/${id}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer: { action: "apply", scope: "clot", revision: 1 } }) })).status, oldId);
      expect(old).toBe(409);
      await cardAbout(page, "tabs").getByRole("radio", { name: "Deny" }).check({ force: true });
      await cardAbout(page, "tabs").getByRole("button", { name: "Confirm" }).click();
      await expect(outcome(page, "Declined “tabs”. Nothing changed.")).toHaveCount(1);
      expect(await sessionOf(request)).toBe(before);

      await advance(request, 30_000);
      await expect(recapButton(page)).toBeVisible();
      await expect(card(page)).toHaveCount(1);
      await expect(card(page).getByRole("radio", { name: "Deny" })).toBeEnabled();
      await expect(page.getByRole("button", { name: /^Discuss/ })).toHaveCount(0);
      const state = await memoryState(request);
      expect(state.proposals.filter((p) => p.decision === "denied")).toHaveLength(1);
      expect(state.folders.home?.files["tabs.md"]).toBeUndefined();
    });

    for (const spelling of ["/close nosummary", "/close without summary"]) {
      test(`MV-3 Late answer (${size.name}, ${spelling}): no recap, one save, and both Clots learn with their next input`, async ({ page, request }) => {
        await scenario(request, "MV-3");
        await gotoLive(page, "/c/home");
        await send(page, spelling);
        await expect(card(page)).toHaveCount(1);
        await advance(request, 240_000);
        await control(request, "/audit/restart", { clot: "home" });
        await expect(closingNote(page)).toBeVisible();
        await pause(page);
        await advance(request, 60_000);
        await expect(page.getByText(FROM_SCRATCH)).toBeVisible();
        await expect(recapButton(page)).toHaveCount(0);

        const peerTurns = ((await memoryState(request)).inputs.Truecast ?? []).length;
        await card(page).getByRole("radio", { name: "All Clots" }).check({ force: true });
        await card(page).getByRole("button", { name: "Confirm" }).dblclick();
        await expect(outcome(page, "Saved “Use gh for GitHub” for every Clot.")).toBeVisible();
        const saved = await memoryState(request);
        expect(Object.keys(saved.shared)).toEqual([GH_FILE]);
        // Saving it woke no one.
        expect((saved.inputs.Truecast ?? []).length).toBe(peerTurns);

        await pause(page);
        await gotoLive(page, "/c/Truecast");
        await send(page, "What changed?", "Truecast");
        await expect.poll(async () => ((await memoryState(request)).inputs.Truecast ?? []).join("\n")).toContain("A global memory was added");
        const inputs = (await memoryState(request)).inputs.Truecast!;
        expect(inputs.join("\n").match(/A global memory was added/g)).toHaveLength(1);

        await gotoLive(page, "/c/home");
        await send(page, "Anything new?");
        await expect.poll(async () => ((await memoryState(request)).inputs.home ?? []).join("\n")).toContain("was approved and is in place");
      });
    }

    test(`MV-4 Nothing to decide (${size.name}): a carried card holds nothing up`, async ({ page, request }) => {
      await scenario(request, "MV-4");
      await gotoLive(page, "/c/home");
      await expect(card(page)).toHaveCount(1);
      await pause(page);
      await send(page, "/close");
      await expect(page.getByText(CLOSE_NOTE)).toBeVisible();
      await expect(recapButton(page)).toBeVisible();
      await expect(closingNote(page)).toHaveCount(0);
      await send(page, "/close");
      await expect(page.getByText("This session is already fresh; there is nothing to close.")).toBeVisible();
      await send(page, "/close nosummary");
      await expect(page.getByText("Recap discarded. This session now starts from scratch.")).toBeVisible();
      await expect(card(page).getByRole("radio", { name: "Deny" })).toBeEnabled();
    });

    test(`MV-5 Interrupted audit (${size.name}): one audit, the card kept, the recap retried and the work in order`, async ({ page, request }) => {
      await scenario(request, "MV-5");
      await gotoLive(page, "/c/home");
      const before = await sessionOf(request);
      await send(page, "/close");
      await expect(card(page)).toHaveCount(1);
      await send(page, "next task");
      // In the queue before the event is, so the order they are taken in is theirs.
      await expect.poll(async () => (await control(request, "/audit/state")).clots.home.pending).toContain("next task");
      await control(request, "/event", { clot: "home", title: "A later event." });
      await pause(page);
      await page.getByRole("button", { name: "Stop" }).click();
      await expect(page.getByText("Stopped.")).toBeVisible();
      await expect(closingNote(page)).toBeVisible();
      await card(page).getByRole("radio", { name: "Deny" }).check({ force: true });
      await card(page).getByRole("button", { name: "Confirm" }).click();
      await expect(page.getByText(/The recap could not be written, so this session stays open/)).toBeVisible();
      // The work that waited runs now, the message first, on the session that stayed.
      await expect.poll(async () => (await control(request, "/audit/state")).clots.home.pending.length).toBe(0);
      expect(await sessionOf(request)).toBe(before);
      const given = (await memoryState(request)).inputs.home!.join("\n");
      expect(given.indexOf("next task")).toBeLessThan(given.indexOf("A later event"));

      await pause(page);
      await send(page, "/close");
      await expect(recapButton(page)).toHaveCount(1);
      expect(await sessionOf(request)).not.toBe(before);
      await expect(page.getByText(CLOSE_NOTE)).toHaveCount(1);
      await expect(card(page)).toHaveCount(0);
    });

    test(`MV-11 Return to a pending close (${size.name}): drafts kept apart, and a late send waits with its card unchanged`, async ({ page, request }) => {
      await scenario(request, "MV-11");
      await gotoLive(page, "/c/home");
      await send(page, "/close");
      await expect(card(page)).toHaveCount(2);
      await control(request, "/kill");
      await control(request, "/start");
      await expect(closingNote(page)).toBeVisible();

      await box(page).fill("my ordinary draft");
      const chooser = page.waitForEvent("filechooser");
      // The attach button is the desktop's; a phone pastes or uses the same hidden input.
      if (size.width > 700) await page.getByRole("button", { name: "Attach an image" }).click();
      else await page.locator('input[type="file"]').dispatchEvent("click");
      await (await chooser).setFiles({ name: "dot.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64") });
      const picture = page.getByRole("button", { name: "Remove image" });
      await expect(picture).toHaveCount(1);
      // The chat is scrolled away from the cards and the note that began the wait; the wait stays said by the box.
      await page.locator("[data-chat-scroller]").evaluate((el) => el.scrollTo(0, 0));
      await expect(closingNote(page)).toBeInViewport();
      await pause(page);

      const discuss = async (title: string) => {
        const button = page.getByRole("button", { name: `Discuss “${title}”` });
        // Off while the page is still reconnecting.
        await expect(button).toBeEnabled();
        await button.focus();
        await page.keyboard.press("Enter");
        await expect(page.locator("[data-discussing]")).toContainText(`Discussing “${title}”`);
      };
      await discuss("tabs");
      await expect(box(page)).toHaveText("");
      await expect(picture).toHaveCount(0);
      await box(page).fill("about tabs");
      await discuss("Use gh for GitHub");
      await expect(box(page)).toHaveText("");
      await page.getByRole("button", { name: "Exit discussion" }).focus();
      await page.keyboard.press("Enter");
      await expect(box(page)).toHaveText("my ordinary draft");
      await expect(picture).toHaveCount(1);
      // Leaving by the button or with Escape gives the focus back to that card's Discuss button, not to the page.
      await expect(page.getByRole("button", { name: "Discuss “Use gh for GitHub”" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.locator("[data-discussing]")).toContainText("Discussing “Use gh for GitHub”");
      await box(page).press("Escape");
      await expect(page.locator("[data-discussing]")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Discuss “Use gh for GitHub”" })).toBeFocused();
      await discuss("tabs");
      await expect(box(page)).toHaveText("about tabs");
      await fits(page);
      await expectNoSeriousViolations(page);

      await control(request, "/audit/fail-send", { count: 1 });
      await box(page).press("Enter");
      await expect(page.getByText("Not sent.")).toBeVisible();
      await box(page).fill("one more thing");
      await pause(page);
      await advance(request, 300_000);
      await expect(closingNote(page)).toHaveCount(0);
      await expect(page.locator("[data-discussing]")).toHaveCount(0);
      await expect(box(page)).toHaveText("my ordinary draft");
      await expect(picture).toHaveCount(1);
      await expect(page.locator("[data-unsent-comment]")).toContainText("Your unsent comment on “tabs” was kept: one more thing");

      await page.getByRole("button", { name: "Retry" }).click();
      await expect(page.locator('[data-discussion="queued"]')).toHaveText("Queued for next session — card unchanged");
      await expect(page.locator('[data-message-kind="user"]').filter({ hasText: "about tabs" })).toHaveCount(1);
      await expect(card(page)).toHaveCount(2);
      await page.getByRole("button", { name: "Add to message" }).click();
      await expect(box(page)).toContainText("my ordinary draft");
      await expect(box(page)).toContainText("one more thing");
      await expect(page.locator("[data-unsent-comment]")).toHaveCount(0);
      const state = await memoryState(request);
      expect(state.proposals.map((p) => p.decision)).toEqual(["pending", "pending"]);
      expect(state.writes).toEqual([]);
    });
  });
}
