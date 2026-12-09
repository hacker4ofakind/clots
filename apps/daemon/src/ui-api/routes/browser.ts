import { z } from "zod";
import type { Asks } from "../../asks.js";
import { slugOf } from "../../clot-name.js";
import type { BrowserControl } from "../../browser/control.js";
import type { BrowserManager } from "../../browser/manager.js";
import { normalizeUrl } from "../../browser/tools.js";
import { ApiError, parseBody, RawResult, type UiApi } from "../server.js";

const empty = z.object({});
const showSchema = z.object({ tabId: z.string().min(1) });
const closeTabSchema = z.object({ tabId: z.string().min(1), confirm: z.boolean().optional() });
const navigateSchema = z.object({ url: z.string().min(1).max(2000) });
const openSchema = z.object({ askId: z.number().int() });

export interface BrowserRouteDeps {
  manager: BrowserManager;
  control: BrowserControl;
  asks: Pick<Asks, "answer" | "list">;
  names: () => string[];
  /** Whether a worker is in the middle of a turn: closing its tab then needs the user's confirmation. */
  workerRunning?: (clot: string, workerId: string) => boolean;
  /** The phone thumbnail's capture (`BrowserTools.frame`): a JPEG of the tab, or nothing when it is closed. */
  frame?: (clot: string, tabId: string) => Promise<Buffer | undefined>;
}

/**
 * The live view's control endpoints. Bodies are JSON (`{}` when empty, as the web app sends them). `navigate`, `back`, `forward`, `reload`,
 * `new-tab` and `close-tab` are the user's own and unchecked, so they are refused unless the user has control; `show` needs none.
 */
export function registerBrowserRoutes(api: UiApi, d: BrowserRouteDeps): void {
  const clotOf = (param: string): string => {
    const name = d.names().find((n) => n === param || slugOf(n) === param);
    if (!name) throw new ApiError(404, "That Clot could not be found.");
    return name;
  };
  const userOnly = (clot: string): void => {
    if (!d.control.isUser(clot)) throw new ApiError(409, "You do not have control of the browser.");
  };
  /** The tab the user sees: the shown one. */
  const shownPage = (clot: string) => {
    const id = d.manager.shownTab(clot);
    const page = id === undefined ? undefined : d.manager.pageOf(clot, id);
    if (!page) throw new ApiError(409, "There is no tab to act on.");
    return page;
  };
  const state = (clot: string) => d.manager.state(clot);

  api.route("GET", "/clots/:clot/browser/state", (req) => state(clotOf(req.params.clot!)));

  // The phone thumbnail: the tab's latest picture, captured lazily (at most one per 2 s per tab) and never cached.
  api.route("GET", "/clots/:clot/browser/frame/:tabId", async (req) => {
    const clot = clotOf(req.params.clot!);
    const data = await d.frame?.(clot, req.params.tabId!);
    if (!data) throw new ApiError(404, "There is no picture of that tab.");
    return new RawResult("image/jpeg", data, 200, { "cache-control": "no-store" });
  });

  // Opening the live view starts the browser (a start counts as a touch). It waits for a free slot like any other start.
  api.route("POST", "/clots/:clot/browser/start", async (req) => {
    const clot = clotOf(req.params.clot!);
    parseBody(empty, req.body);
    await d.manager.start(clot).catch((error) => {
      throw new ApiError(502, error instanceof Error ? error.message : "The browser could not be started.");
    });
    return state(clot);
  });

  api.route("POST", "/clots/:clot/browser/takeover", (req) => {
    const clot = clotOf(req.params.clot!);
    parseBody(empty, req.body);
    const r = d.control.takeover(clot);
    if (!r.ok) throw new ApiError(409, r.reason);
    return state(clot);
  });

  api.route("POST", "/clots/:clot/browser/giveback", (req) => {
    const clot = clotOf(req.params.clot!);
    parseBody(empty, req.body);
    if (!d.control.giveBack(clot)) throw new ApiError(409, "You do not have control to give back.");
    return state(clot);
  });

  // Done ends an intervention: it answers the ask, whose close hands control back and resumes the caller.
  api.route("POST", "/clots/:clot/browser/done", async (req) => {
    const clot = clotOf(req.params.clot!);
    parseBody(empty, req.body);
    const view = d.control.view(clot);
    if (view.mode !== "user" || view.via !== "intervention" || view.askId === undefined) throw new ApiError(409, "There is no request waiting for you to finish.");
    await d.asks.answer(Number(view.askId), { action: "allow" });
    return state(clot);
  });

  // Open browser on an intervention's card: control is the user's at once, and the caller's tab is shown.
  api.route("POST", "/clots/:clot/browser/open-intervention", async (req) => {
    const clot = clotOf(req.params.clot!);
    const { askId } = parseBody(openSchema, req.body);
    const ask = d.asks.list().find((a) => a.id === askId);
    if (!ask || ask.clot !== clot || ask.kind !== "intervention") throw new ApiError(404, "That request is no longer open.");
    await d.manager.start(clot).catch((error) => {
      throw new ApiError(502, error instanceof Error ? error.message : "The browser could not be started.");
    });
    const r = await d.control.openBrowser(clot, askId);
    if (!r.ok) throw new ApiError(409, r.reason);
    return state(clot);
  });

  // Real input from the user on the stream, posted by the client at most every 10 s: it restarts the 30-minute lapse.
  api.route("POST", "/clots/:clot/browser/input", (req) => {
    const clot = clotOf(req.params.clot!);
    parseBody(empty, req.body);
    d.control.input(clot);
    d.manager.touch(clot);
    return { ok: true };
  });

  // The user closed the pane: control returns at once.
  api.route("POST", "/clots/:clot/browser/pane-closed", (req) => {
    const clot = clotOf(req.params.clot!);
    parseBody(empty, req.body);
    d.control.paneClosed(clot);
    return { ok: true };
  });

  // Showing a tab is the user's choice and the only way the shown tab changes: it needs no control.
  api.route("POST", "/clots/:clot/browser/show", async (req) => {
    const clot = clotOf(req.params.clot!);
    const { tabId } = parseBody(showSchema, req.body);
    if (!(await d.manager.show(clot, tabId))) throw new ApiError(404, "That tab is closed.");
    return state(clot);
  });

  // A blank tab by the user's hand (the main session's), shown at once; it needs control, like the navigation buttons.
  api.route("POST", "/clots/:clot/browser/new-tab", async (req) => {
    const clot = clotOf(req.params.clot!);
    parseBody(empty, req.body);
    userOnly(clot);
    try {
      if ((await d.manager.openTab(clot)) === undefined) throw new ApiError(409, "The browser is not running.");
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(409, error instanceof Error ? error.message : "The tab could not be opened.");
    }
    d.control.input(clot);
    return state(clot);
  });

  // Closing any tab, with control. A tab of a worker that is running is closed only with `confirm: true`: the answer without it is a 409
  // whose details say who is working there, and the worker is told at its next tool call. The main session's and an idle worker's close at once.
  api.route("POST", "/clots/:clot/browser/close-tab", async (req) => {
    const clot = clotOf(req.params.clot!);
    const { tabId, confirm } = parseBody(closeTabSchema, req.body);
    userOnly(clot);
    const owner = d.manager.tabOwner(clot, tabId);
    if (owner !== undefined && owner !== "main" && confirm !== true && d.workerRunning?.(clot, owner)) {
      const worker = d.manager.state(clot).tabs.find((t) => t.id === tabId)?.ownerLabel ?? "A worker";
      throw new ApiError(409, "That tab belongs to a worker that is running.", { confirm: "worker-running", worker });
    }
    if (!(await d.manager.closeTab(clot, tabId, "user"))) throw new ApiError(409, "That tab is already closed.");
    d.control.input(clot);
    return state(clot);
  });

  api.route("POST", "/clots/:clot/browser/navigate", async (req) => {
    const clot = clotOf(req.params.clot!);
    const { url } = parseBody(navigateSchema, req.body);
    userOnly(clot);
    let to: string;
    try {
      to = normalizeUrl(url);
    } catch (error) {
      throw new ApiError(400, error instanceof Error ? error.message : "That is not an address.");
    }
    await shownPage(clot).goto(to, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => undefined);
    d.control.input(clot);
    return state(clot);
  });

  for (const [path, run] of [
    ["back", (p: ReturnType<typeof shownPage>) => p.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 })],
    ["forward", (p: ReturnType<typeof shownPage>) => p.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 })],
    ["reload", (p: ReturnType<typeof shownPage>) => p.reload({ waitUntil: "domcontentloaded", timeout: 30_000 })],
  ] as const) {
    api.route("POST", `/clots/:clot/browser/${path}`, async (req) => {
      const clot = clotOf(req.params.clot!);
      parseBody(empty, req.body);
      userOnly(clot);
      await run(shownPage(clot)).catch(() => undefined);
      d.control.input(clot);
      return state(clot);
    });
  }
}
