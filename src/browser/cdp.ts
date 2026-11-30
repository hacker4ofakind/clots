import { type BrowserContext, type Page, chromium } from "playwright-core";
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

/** The mime type of a data URL or an icon's headers, lower case, without parameters. */
const mimeOf = (type: string | undefined): string => (type ?? "").split(";")[0]!.trim().toLowerCase();

/**
 * An icon as a data URL, or undefined when it cannot be had. It is loaded by the browser's own network stack with `Network.loadNetworkResource`
 * (cookies and proxy as the page has them, and no content policy of the page in the way, which a fetch made inside the page would meet).
 */
async function faviconOf(ctx: BrowserContext, page: Page, href: string): Promise<string | undefined> {
  if (href.startsWith("data:")) return href.length <= FAVICON_LIMIT * 2 ? href : undefined;
  if (!/^https?:/i.test(href)) return undefined;
  let session: Awaited<ReturnType<BrowserContext["newCDPSession"]>> | undefined;
  try {
    session = await ctx.newCDPSession(page);
    const tree = (await session.send("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
    const loaded = (await session.send("Network.loadNetworkResource", { frameId: tree.frameTree.frame.id, url: href, options: { disableCache: false, includeCredentials: true } })) as {
      resource: { success: boolean; httpStatusCode?: number; stream?: string; headers?: Record<string, string> };
    };
    const { resource } = loaded;
    if (!resource.success || !resource.stream || (resource.httpStatusCode ?? 200) >= 400) return undefined;
    const headers = Object.fromEntries(Object.entries(resource.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const type = mimeOf(headers["content-type"]);
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const part = (await session.send("IO.read", { handle: resource.stream, size: 16 * 1024 })) as { data: string; base64Encoded?: boolean; eof: boolean };
      const bytes = Buffer.from(part.data, part.base64Encoded ? "base64" : "utf8");
      size += bytes.length;
      if (size > FAVICON_LIMIT) {
        await session.send("IO.close", { handle: resource.stream }).catch(() => undefined);
        return undefined;
      }
      chunks.push(bytes);
      if (part.eof) break;
    }
    await session.send("IO.close", { handle: resource.stream }).catch(() => undefined);
    return type.startsWith("image/") && size > 0 ? `data:${type};base64,${Buffer.concat(chunks).toString("base64")}` : undefined;
  } catch {
    // The page's own policy refused the load (an icon on another host, say): the page may still be allowed to fetch it itself.
    return inPageIcon(page, href);
  } finally {
    await session?.detach().catch(() => undefined);
  }
}

/** The icon fetched by the page itself, as a data URL; undefined if its policy or the host refuses. */
function inPageIcon(page: Page, href: string): Promise<string | undefined> {
  return page
    .evaluate(
      async ({ href, limit }) => {
        const res = await fetch(href, { credentials: "same-origin" });
        if (!res.ok || !(res.headers.get("content-type") ?? "").startsWith("image/")) return undefined;
        const blob = await res.blob();
        if (blob.size === 0 || blob.size > limit) return undefined;
        return await new Promise<string | undefined>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : undefined);
          reader.onerror = () => resolve(undefined);
          reader.readAsDataURL(blob);
        });
      },
      { href, limit: FAVICON_LIMIT },
    )
    .catch(() => undefined);
}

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
          // The web app may only draw an inline image (its policy allows no other image hosts), so the icon is loaded through the
          // browser's own network stack (see faviconOf) and sent
          // as a data URL. An icon that is missing, not an image or over the limit shows the globe.
          const href = await page
            .evaluate(() => (document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.href || new URL("/favicon.ico", location.href).href))
            .catch(() => undefined);
          t.favicon = href === undefined ? undefined : await faviconOf(ctx, page, href);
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
