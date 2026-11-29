import type net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../../src/ui-api/events.js";
import { registerBrowserRoutes, type BrowserRouteDeps } from "../../src/ui-api/routes/browser.js";
import { UiApi } from "../../src/ui-api/server.js";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

let api: UiApi;
let call: (path: string) => Promise<Response>;
let asked: Array<[string, string]>;
let frames: Map<string, Buffer>;

async function start(withFrame: boolean): Promise<void> {
  asked = [];
  frames = new Map([["t1", JPEG]]);
  api = new UiApi({ secret: () => "s", bus: new EventBus("b") });
  const deps = {
    manager: {},
    control: {},
    asks: {},
    names: () => ["Truecast"],
    ...(withFrame ? { frame: async (clot: string, tabId: string) => (asked.push([clot, tabId]), frames.get(tabId)) } : {}),
  } as unknown as BrowserRouteDeps;
  registerBrowserRoutes(api, deps);
  const server = await api.listen(0);
  const port = (server.address() as net.AddressInfo).port;
  call = (path) => fetch(`http://127.0.0.1:${port}/api/v1${path}`, { headers: { "x-clots-ui-secret": "s" } });
}

afterEach(() => api.close());

describe("the browser frame route", () => {
  beforeEach(() => start(true));

  it("serves the asked tab's picture as a JPEG that is never cached", async () => {
    const res = await call("/clots/truecast/browser/frame/t1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(JPEG);
    expect(asked).toEqual([["Truecast", "t1"]]);
  });

  it("answers 404 when the tab has no picture, and for an unknown Clot", async () => {
    expect((await call("/clots/truecast/browser/frame/gone")).status).toBe(404);
    expect((await call("/clots/nobody/browser/frame/t1")).status).toBe(404);
  });

  it("serves the right tab when several have pictures", async () => {
    const other = Buffer.from([0xff, 0xd8, 9, 9]);
    frames.set("t2", other);
    expect(Buffer.from(await (await call("/clots/truecast/browser/frame/t2")).arrayBuffer())).toEqual(other);
    expect(asked.at(-1)).toEqual(["Truecast", "t2"]);
  });
});

describe("the browser frame route without a capture", () => {
  it("answers 404", async () => {
    await start(false);
    expect((await call("/clots/truecast/browser/frame/t1")).status).toBe(404);
  });
});
