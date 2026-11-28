import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { clearAsks, control, gotoLive } from "./helpers";

test.beforeEach(async ({ page }) => {
  await clearAsks(page);
});

const widget = (request: APIRequestContext, body: Record<string, unknown>) => control(request, "/widget", { clot: "Truecast", ...body });
const reply = (page: Page, text: string) => page.locator('[data-message-kind="clot"]').filter({ hasText: text });

test("until a widget's closing fence arrives the chat shows a skeleton, never its source", async ({ page, request }) => {
  await gotoLive(page, "/c/Truecast");
  const marker = `stream-${Date.now()}`;
  // The reply streams slowly and the fence is open for a while.
  const posted = widget(request, { text: `${marker} here:\n\n\`\`\`claritee\nCard { Text { Streamed widget } }\n\`\`\``, chunks: [`${marker} here:\n\n`, "```claritee\nCard {", " Text { Streamed", " widget } }\n", "```"], gapMs: 400 });
  const message = reply(page, marker);
  await expect(message.locator("[data-widget-skeleton]")).toBeVisible();
  await expect(message).not.toContainText("Card {");
  await expect(message).not.toContainText("claritee");
  await posted;
  await expect(message.locator("[data-claritee]")).toContainText("Streamed widget");
  await expect(message.locator("[data-widget-skeleton]")).toHaveCount(0);
});

test("a widget the checker sent back is a skeleton, then appears in place when the corrected one arrives, without a reload", async ({ page, request }) => {
  await gotoLive(page, "/c/Truecast");
  const marker = `fix-${Date.now()}`;
  const broken = `${marker} plan:\n\n\`\`\`claritee\nButton primary ghost { Go }\n\`\`\`\n\nTell me what to change.`;
  const { id } = await widget(request, { text: broken });
  const message = reply(page, marker);
  await expect(message.locator("[data-widget-skeleton]")).toBeVisible();
  await expect(message).not.toContainText("primary ghost");
  const fixed = broken.replace("primary ghost", "primary");
  await control(request, "/widget-rewrite", { clot: "Truecast", id, text: fixed, blocks: [{ index: 0, status: "ok" }] });
  await expect(message.getByRole("button", { name: "Go" })).toBeVisible();
  await expect(message).toContainText("Tell me what to change.");
  await expect(message.locator("[data-widget-skeleton]")).toHaveCount(0);
  // Still one message, and the same after a reload.
  await expect(reply(page, marker)).toHaveCount(1);
  await page.reload();
  await expect(reply(page, marker).getByRole("button", { name: "Go" })).toBeVisible();
});

test("a widget that could not be fixed shows the placeholder with its source folded", async ({ page, request }) => {
  await gotoLive(page, "/c/Truecast");
  const marker = `fail-${Date.now()}`;
  const { id } = await widget(request, { text: `${marker}\n\n\`\`\`claritee\nButton primary ghost { Go }\n\`\`\`` });
  await control(request, "/widget-blocks", { clot: "Truecast", id, blocks: [{ index: 0, status: "failed" }] });
  const message = reply(page, marker);
  await expect(message.getByText("This widget couldn't be shown.")).toBeVisible();
  await expect(message.locator("pre")).toBeHidden();
  await message.getByText("Show what was written").click();
  await expect(message.locator("pre")).toContainText("Button primary ghost");
});

test("a fence in a note is shown as written, and no widget is drawn from it", async ({ page, request }) => {
  await gotoLive(page, "/c/Truecast");
  const marker = `note-${Date.now()}`;
  await widget(request, { text: `${marker}\n\n\`\`\`claritee\nText { in a note }\n\`\`\``, note: true });
  // A note is the daemon's own text: the fence is shown as written, and nothing is drawn.
  await expect(page.getByText(marker)).toContainText("Text { in a note }");
  await expect(page.locator("[data-claritee]").filter({ hasText: "in a note" })).toHaveCount(0);
});

test("a submit sends the inputs to the Clot, freezes the widget, and stays frozen after a reload and on another device", async ({ page, request, browser }) => {
  await gotoLive(page, "/c/Truecast");
  const marker = `form-${Date.now()}`;
  await widget(request, { text: `${marker}\n\n\`\`\`claritee\nCard px=4 {\n  Label { Budget }\n  Input type=number name=Budget\n  Button submit { Send }\n}\n\`\`\`` });
  const message = reply(page, marker);
  const amount = String(Date.now() % 1_000_000);
  await message.getByLabel("Budget").fill(amount);
  await message.getByRole("button", { name: "Send" }).click();
  const sent = page.locator('[data-message-kind="user"]').filter({ hasText: `Budget: ${amount}` });
  await expect(sent).toContainText("From the widget:");
  await expect(message.getByLabel("Budget")).toBeDisabled();
  await expect(message.getByLabel("Budget")).toHaveValue(amount);
  await expect(message.getByRole("button", { name: "Send" })).toBeDisabled();
  // The Clot answers with what it was sent.
  await expect(page.locator('[data-message-kind="clot"]').filter({ hasText: `You said: Budget: ${amount}` })).toBeVisible({ timeout: 10_000 });
  await page.reload();
  await expect(reply(page, marker).getByLabel("Budget")).toHaveValue(amount);
  await expect(reply(page, marker).getByLabel("Budget")).toBeDisabled();
  // Another browser sees the same: frozen, with the values that were sent.
  const other = await browser.newContext({ extraHTTPHeaders: { "tailscale-user-login": "owner@example.com" } });
  const second = await other.newPage();
  await second.goto("/c/Truecast");
  await expect(reply(second, marker).getByLabel("Budget")).toHaveValue(amount);
  await expect(reply(second, marker).getByLabel("Budget")).toBeDisabled();
  await other.close();
});

test("a second submit of the same widget is refused", async ({ page, request }) => {
  await gotoLive(page, "/c/Truecast");
  const marker = `twice-${Date.now()}`;
  const { id } = await widget(request, { text: `${marker}\n\n\`\`\`claritee\nInput name=Note\nButton submit { Send }\n\`\`\`` });
  const post = (messageId: string) => page.evaluate(async ({ id, messageId }) => (await fetch("/api/d/clots/Truecast/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: messageId, text: "From the widget:\nNote: x", widget: { messageId: id, block: 0 } }) })).status, { id, messageId });
  expect(await post(`first-submit-${Date.now()}`)).toBe(201);
  expect(await post(`second-submit-${Date.now()}`)).toBe(409);
});
