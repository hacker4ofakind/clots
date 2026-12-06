import { expect, test } from "@playwright/test";
import { clearAsks, control, gotoLive } from "./helpers";

test.beforeEach(async ({ page }) => {
  await clearAsks(page);
});

test("a hand-over shows a note with the other Clot's icon in both chats, folded until the caret opens it, and the note opens the other chat", async ({ page, request }) => {
  const marker = `launch-${Date.now()}`;
  await gotoLive(page, "/c/Truecast");
  const task = `Write the ${marker} announcement.\n\nMention the new logo.`;
  const { text } = await control(request, "/hand-over", { from: "Truecast", to: "Encryptify", task });
  expect(text).toContain("Handed to Encryptify");

  // The giver's chat: the receiver's icon, "Handed work off to", and what was sent folded under the caret.
  const given = page.locator('[data-handoff="to"]').filter({ hasText: "Handed work off to Encryptify" });
  await expect(given).toBeVisible();
  await expect(given.locator("svg").first()).toBeVisible();
  await expect(given).not.toContainText(marker);
  await given.getByRole("button", { name: "Show what was sent" }).click();
  await expect(given).toContainText(`Write the ${marker} announcement.`);
  await expect(given).toContainText("Mention the new logo.");
  await given.getByRole("button", { name: "Hide what was sent" }).click();
  await expect(given).not.toContainText(marker);

  // The note opens the other Clot's chat, where the same note reads the other way round.
  await given.getByRole("link", { name: "Handed work off to Encryptify" }).click();
  await expect(page).toHaveURL(/\/c\/Encryptify/);
  const got = page.locator('[data-handoff="from"]').filter({ hasText: "Truecast gave a task" });
  await expect(got).toBeVisible();
  await got.getByRole("button", { name: "Show what was sent" }).click();
  await expect(got).toContainText(`Write the ${marker} announcement.`);
  await got.getByRole("link", { name: "Truecast gave a task" }).click();
  await expect(page).toHaveURL(/\/c\/Truecast/);
});

test("the report that comes back is a note of the same kind in both chats, once for each report", async ({ page, request }) => {
  const marker = `report-${Date.now()}`;
  await gotoLive(page, "/c/Truecast");
  await control(request, "/hand-over", { from: "Truecast", to: "Encryptify", task: `Check ${marker}.`, reports: [`A worker is on ${marker}.`, `Done: ${marker} is merged.`] });

  // The giver's chat: what it handed off, then "Encryptify replied" for each report.
  const replied = page.locator('[data-handoff="from"]').filter({ hasText: "Encryptify replied" });
  await expect(replied).toHaveCount(2);
  await replied.last().getByRole("button", { name: "Show what was sent" }).click();
  await expect(replied.last()).toContainText(`Done: ${marker} is merged.`);
  await expect(replied.first()).not.toContainText(marker);

  // The reporter's chat: "Forwarded the report to Truecast" for each, linking back.
  await replied.first().getByRole("link", { name: "Encryptify replied" }).click();
  await expect(page).toHaveURL(/\/c\/Encryptify/);
  const forwarded = page.locator('[data-handoff="to"]').filter({ hasText: "Forwarded the report to Truecast" });
  await expect(forwarded).toHaveCount(2);
  // The reporter has the report in its own chat, just above: its note has no caret.
  await expect(forwarded.first().getByRole("button")).toHaveCount(0);
  await forwarded.first().getByRole("link", { name: "Forwarded the report to Truecast" }).click();
  await expect(page).toHaveURL(/\/c\/Truecast/);
});
