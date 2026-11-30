import { type Page, chromium } from "playwright-core";
import type { Conn, Tab } from "./manager.js";

type Handlers = Parameters<Conn["on"]>[0];

const originAndPath = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
};

/** Chromium's own address for downloads: the folder the policy names, with events on, which `connectOverCDP` would otherwise override. */
/** The largest favicon, in bytes, that is sent to the web app inline. */
const FAVICON_LIMIT = 24 * 1024;

export const DOWNLOAD_DIR = "/home/clot/Downloads";

/**
 * One Playwright connection over CDP to a Clot's Chromium. Tabs are identified by Chromium's target ids; `url`, `title` and the favicon
 * of each are kept current from the page's own events, so the manager can build state without asking the page.
 */
export async function connectCdp(port: number): Promise<Conn> {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 15_000 });
  const ctx = browser.contexts()[0];
  if (!ctx) {
    await browser.close().catch(() => undefined);
    throw new Error("the browser has no default context");
  }
  // connectOverCDP sets its own download behaviour: ours goes back on after every connect, and its session stays open for the connection's life.
  const browserSession = await browser.newBrowserCDPSession();
  await browserSession.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DOWNLOAD_DIR, eventsEnabled: true });
  browserSession.on("Browser.downloadWillBegin", (e) => handlers?.download?.({ guid: e.guid, state: "begin", name: e.suggestedFilename }));
  browserSession.on("Browser.downloadProgress", (e) => {
    if (e.state === "completed" || e.state === "canceled") handlers?.download?.({ guid: e.guid, state: e.state });
  });

  let handlers: Handlers | undefined;
  const tabs = new Map<Page, Promise<Tab>>();
  const live = new Map<string, Tab>();

  const wrap = (page: Page): Promise<Tab> => {
    let tab = tabs.get(page);
    if (!tab) {
      tab = (async () => {
        const session = await ctx.newCDPSession(page);
        const info = (await session.send("Target.getTargetInfo")) as { targetInfo: { targetId: string } };
        await session.detach().catch(() => undefined);
        const t: Tab = {
          id: info.targetInfo.targetId,
          page,
          url: page.url(),
          title: "",
          front: () => page.bringToFront(),
          close: () => page.close({ runBeforeUnload: false }),
        };
        live.set(t.id, t);
        let lastPath = originAndPath(t.url);
        const refresh = async () => {
          t.url = page.url();
          t.title = await page.title().catch(() => t.title);
          // The web app may only draw an inline image (its policy allows no other image hosts), so the icon is read inside the page, which
          // is allowed to load its own, and sent as a data URL. A page that blocks it, or an icon over the limit, shows the globe.
          t.favicon = await page
            .evaluate(async (limit) => {
              const link = document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
              const href = link?.href || new URL("/favicon.ico", location.href).href;
              if (href.startsWith("data:")) return href.length <= limit ? href : undefined;
              const res = await fetch(href, { credentials: "same-origin" });
              if (!res.ok || !(res.headers.get("content-type") ?? "").startsWith("image/")) return undefined;
              const blob = await res.blob();
              if (blob.size > limit) return undefined;
              return await new Promise<string | undefined>((resolve) => {
                const reader = new FileReader();
                reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : undefined);
                reader.onerror = () => resolve(undefined);
                reader.readAsDataURL(blob);
              });
            }, FAVICON_LIMIT)
            .catch(() => undefined);
          handlers?.changed(t);
        };
        page.on("framenavigated", (frame) => {
          if (frame !== page.mainFrame()) return;
          t.url = page.url();
          const now = originAndPath(t.url);
          if (now !== lastPath) {
            lastPath = now;
            handlers?.navigated(t, t.url);
          }
          handlers?.changed(t);
        });
        page.on("domcontentloaded", () => void refresh());
        page.on("load", () => void refresh());
        page.on("close", () => {
          live.delete(t.id);
          handlers?.closed(t.id);
        });
        void refresh();
        return t;
      })();
      tabs.set(page, tab);
    }
    return tab;
  };

  for (const page of ctx.pages()) await wrap(page);

  ctx.on("page", (page) => {
    void (async () => {
      const tab = await wrap(page);
      const opener = await page.opener().catch(() => null);
      const openerTab = opener ? await wrap(opener) : undefined;
      handlers?.page(tab, openerTab?.id);
    })().catch(() => undefined);
  });
  browser.on("disconnected", () => handlers?.disconnected());

  return {
    tabs: () => [...live.values()],
    async newTab() {
      return wrap(await ctx.newPage());
    },
    on(h) {
      handlers = h;
    },
    async disconnect() {
      // Over CDP this only drops the connection: Chromium is stopped by `clot-browser stop`.
      await browser.close().catch(() => undefined);
    },
  };
}
