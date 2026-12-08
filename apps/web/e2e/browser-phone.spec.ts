import { expect, test } from "@playwright/test";
import { control, gotoLive } from "./helpers";

// Runs in the "phone" project (the name matches /phone\.spec/): a 412 by 915 touch device.

test("the thumbnail appears under the browser activity after a frame event, updates on the next, and opens full screen", async ({ page, request }) => {
  await gotoLive(page, "/c/home");
  await expect(page.locator("[data-browser-thumbnail]")).toHaveCount(0);

  await control(request, "/browser-activity", { clot: "home", icon: "Globe", text: "Opened example.com" });
  await control(request, "/browser-frame", { clot: "home", tabId: "t1", at: 1001 });
  const thumbnail = page.locator("[data-browser-thumbnail]");
  await expect(thumbnail).toBeVisible();
  const image = thumbnail.getByRole("img");
  await expect(image).toHaveAttribute("src", /browser\/frame\/t1\?at=1001/);
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);

  // It sits right under the activity row, and the next frame (of another tab) replaces the picture.
  await expect(page.getByText("Opened example.com")).toBeVisible();
  await control(request, "/browser-frame", { clot: "home", tabId: "t2", at: 1002 });
  await expect(image).toHaveAttribute("src", /browser\/frame\/t2\?at=1002/);

  // The header has no Browser button on a phone.
  await expect(page.getByRole("button", { name: "Browser", exact: true })).toHaveCount(0);

  // Tapping shows the picture full screen, to look at only.
  await thumbnail.getByRole("button", { name: "Show the browser full screen" }).click();
  const full = page.locator("[data-browser-fullscreen]");
  await expect(full).toBeVisible();
  await expect(full.getByAltText("The browser's latest picture, full screen")).toHaveAttribute("src", /at=1002/);
  await expect(full.locator("input, textarea")).toHaveCount(0);
  await full.getByRole("button", { name: "Close" }).click();
  await expect(full).toBeHidden();
});
