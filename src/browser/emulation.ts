import type { CDPSession, Page } from "playwright-core";

/** The Clot's screen, and the viewport a tab has until a Clot resizes it (the same size as the stream's `SCREEN`). */
export const SCREEN = { width: 1280, height: 800 } as const;
export const MIN_VIEWPORT = 200;
export const MAX_VIEWPORT = 3000;
/** A phone's pixel density; high enough to look like one in a screenshot without making the image huge. */
const PHONE_SCALE = 2;

export interface Emulation {
  width: number;
  height: number;
  mobile: boolean;
}

/**
 * Chromium keeps an emulation override only as long as the CDP session that set it, so each emulated page keeps one session open until it is
 * reset or the page closes. (Playwright's own `setViewportSize` cannot make a page mobile once its context exists.)
 */
const sessions = new WeakMap<Page, { session: CDPSession; state: Emulation; ua: string }>();

/** The current emulation of a page, or undefined for the full screen. */
export const emulationOf = (page: Page): Emulation | undefined => sessions.get(page)?.state;

/** A phone's user agent made from the browser's own, so its Chrome version stays true. */
export function phoneUserAgent(ua: string): string {
  return ua.replace(/\([^)]*\)/, "(Linux; Android 14; Pixel 8)").replace(/ Safari\//, " Mobile Safari/");
}

/**
 * Lays the page out at `width`×`height`. A mobile page is also a phone to the site: a mobile viewport (the page's viewport meta applies),
 * touch events, a phone user agent with its client hints, and no hover: `hover: none` and `pointer: coarse` hold, so a
 * `@media (hover: hover)` rule does not apply. (The mouse is not turned into touches: that makes Playwright's clicks hang.) With no size the page goes back to the full screen as it was.
 */
export async function emulate(page: Page, size: { width: number; height: number; mobile: boolean } | undefined): Promise<Emulation | undefined> {
  const held = sessions.get(page);
  if (!size) {
    if (held) {
      sessions.delete(page);
      // Detaching alone leaves the viewport override in place, so each is cleared first.
      await held.session.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
      await held.session.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => undefined);
      await held.session.send("Emulation.setUserAgentOverride", { userAgent: held.ua }).catch(() => undefined);
      await held.session.detach().catch(() => undefined);
    }
    return undefined;
  }
  const entry = held ?? { session: await page.context().newCDPSession(page), state: { ...size }, ua: await page.evaluate(() => navigator.userAgent) };
  try {
    const { session } = entry;
    const { width, height, mobile } = size;
    await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? PHONE_SCALE : 1, mobile, screenWidth: width, screenHeight: height });
    await session.send("Emulation.setTouchEmulationEnabled", { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 });
    await session.send("Emulation.setUserAgentOverride", {
      userAgent: mobile ? phoneUserAgent(entry.ua) : entry.ua,
      ...(mobile ? { userAgentMetadata: { platform: "Android", platformVersion: "14.0.0", architecture: "", model: "Pixel 8", mobile: true } } : {}),
    });
    entry.state = { ...size };
    if (!held) {
      sessions.set(page, entry);
      page.once("close", () => sessions.delete(page));
    }
    return entry.state;
  } catch (error) {
    if (!held) await entry.session.detach().catch(() => undefined);
    throw error;
  }
}
