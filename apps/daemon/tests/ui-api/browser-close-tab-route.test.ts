import type net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../../src/ui-api/events.js";
import { registerBrowserRoutes, type BrowserRouteDeps } from "../../src/ui-api/routes/browser.js";
import { UiApi } from "../../src/ui-api/server.js";

let api: UiApi;
let post: (body: object) => Promise<Response>;
let closeTab: ReturnType<typeof vi.fn>;
let running: Set<string>;
let user: boolean;
const owners: Record<string, string> = { t1: "main", t2: "w1", t3: "w2" };

beforeEach(async () => {
  closeTab = vi.fn(async () => true);
  running = new Set(["w2"]);
  user = true;
  api = new UiApi({ secret: () => "s", bus: new EventBus("b") });
  const deps = {
    manager: {
      tabOwner: (_clot: string, id: string) => owners[id],
      state: () => ({ tabs: [{ id: "t3", ownerLabel: "Billing check" }] }),
      closeTab,
    },
    control: { isUser: () => user, input: () => undefined },
    asks: {},
    names: () => ["Truecast"],
    workerRunning: (_clot: string, id: string) => running.has(id),
  } as unknown as BrowserRouteDeps;
  registerBrowserRoutes(api, deps);
  const server = await api.listen(0);
  const port = (server.address() as net.AddressInfo).port;
  post = (body) => fetch(`http://127.0.0.1:${port}/api/v1/clots/truecast/browser/close-tab`, { method: "POST", headers: { "x-clots-ui-secret": "s", "content-type": "application/json" }, body: JSON.stringify(body) });
});

afterEach(() => api.close());

describe("closing a tab from the live view", () => {
  it("closes the main session's tab and an idle worker's tab at once", async () => {
    expect((await post({ tabId: "t1" })).status).toBe(200);
    expect((await post({ tabId: "t2" })).status).toBe(200);
    expect(closeTab.mock.calls.map((c) => [c[1], c[2]])).toEqual([["t1", "user"], ["t2", "user"]]);
  });

  it("asks first for the tab of a running worker, naming it, and closes nothing", async () => {
    const res = await post({ tabId: "t3" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ details: { confirm: "worker-running", worker: "Billing check" } });
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("closes the tab of a running worker once the user has confirmed", async () => {
    expect((await post({ tabId: "t3", confirm: true })).status).toBe(200);
    expect(closeTab).toHaveBeenCalledWith("Truecast", "t3", "user");
  });

  it("is refused without control, and answers 409 for a tab that is already closed", async () => {
    user = false;
    expect((await post({ tabId: "t1" })).status).toBe(409);
    user = true;
    closeTab.mockResolvedValueOnce(false);
    expect((await post({ tabId: "gone" })).status).toBe(409);
  });
});
