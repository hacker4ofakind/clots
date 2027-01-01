import { expect, test } from "@playwright/test";
import { control } from "./helpers";

/** A Clot says so when its engine is away or could not be changed; the page of one that is fine says nothing. */
test.describe("the engine's banner", () => {
  test.afterEach(({ request }) => control(request, "/engine", { clot: "Truecast" }));

  for (const width of [1280, 390]) {
    test(`shows a restart, why it cannot start, and goes again, at ${width}px`, async ({ page, request }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/c/Truecast");
      const banner = page.getByRole("status").filter({ hasText: "engine" });
      const box = page.getByRole("textbox", { name: /message/i });
      await expect(box).toBeVisible();
      await expect(banner).toHaveCount(0);

      await control(request, "/engine", { clot: "Truecast", engine: { state: "restarting" } });
      await expect(banner).toHaveText("Restarting the engine. Messages will wait.");
      await expect(box).toBeEnabled();

      await control(request, "/engine", { clot: "Truecast", engine: { state: "failed", reason: "the image clots-engine:dev is missing" } });
      await expect(banner).toHaveText("The engine can't start: the image clots-engine:dev is missing. Check the server log.");
      // Told again to a page that is opened now.
      await page.reload();
      await expect(banner).toHaveText(/can't start/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      await control(request, "/engine", { clot: "Truecast", engine: { state: "switch-failed", reason: "the new one can't start. The image clots-engine:dev is missing: run `pnpm run image`. Restart the daemon to try again" } });
      await expect(banner).toHaveText("Still on the old engine: the new one can't start. The image clots-engine:dev is missing: run pnpm run image. Restart the daemon to try again.");
      await expect(banner.locator("code")).toHaveText("pnpm run image");
      await expect(box).toBeEnabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      await control(request, "/engine", { clot: "Truecast", engine: { state: "signed-out" } });
      const signedOut = page.getByRole("status").filter({ hasText: "Not signed in to ChatGPT. Messages will wait." });
      await expect(signedOut).toBeVisible();
      // A phone has no settings to be sent to.
      const phone = page.viewportSize()!.width < 768;
      await expect(signedOut.getByRole("link", { name: "Sign in" })).toBeVisible({ visible: !phone });
      await expect(signedOut.getByText("Sign in on a computer")).toBeVisible({ visible: phone });
      await control(request, "/engine", { clot: "Truecast", engine: { state: "ready" } });
      await expect(signedOut).toHaveCount(0);
      await expect(banner).toHaveCount(0);
    });
  }

  test("is not on another Clot's page", async ({ page, request }) => {
    await control(request, "/engine", { clot: "Truecast", engine: { state: "restarting" } });
    await page.goto("/c/home");
    await expect(page.getByRole("textbox", { name: /message/i })).toBeVisible();
    await expect(page.getByText("Restarting the engine")).toHaveCount(0);
  });
});
