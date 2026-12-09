import { expect, test } from "@playwright/test";
import { clearFailures, failRoute } from "./helpers";

test.beforeEach(async ({ request }) => clearFailures(request));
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
