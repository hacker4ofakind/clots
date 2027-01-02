import AxeBuilder from "@axe-core/playwright";
import { expect, type APIRequestContext, type Page } from "@playwright/test";

const CONTROL = `http://127.0.0.1:${Number(process.env.E2E_DAEMON_PORT ?? 8791) + 1}`;

/** Opens an ask through the fake daemon's own controls. */
export async function openAsk(request: APIRequest, body: { kind: "email" | "choice" | "intervention" | "config" | "permission" | "tool"; clot?: string; text?: string; several?: boolean }): Promise<void> {
  await request.post(`${CONTROL}/ask`, { data: body });
}
type APIRequest = APIRequestContext;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function control(request: APIRequest, path: string, body: unknown = {}): Promise<any> {
  return (await request.post(`${CONTROL}${path}`, { data: body })).json();
}

/** Makes a GET route of the fake daemon answer 500 (`error`) or `ms` late (`slow`), or puts it right (`null`). The route is its pattern, as registered. */
export async function failRoute(request: APIRequest, route: string, mode: "error" | "slow" | null, ms?: number): Promise<void> {
  await control(request, "/fail", { route, mode, ms });
}

/** Puts every route right. */
export async function clearFailures(request: APIRequest): Promise<void> {
  await control(request, "/fail", { clear: true });
}

/**
 * Opens a page and waits until its event stream is connected. Whatever the daemon does after this reaches the page as an event; before
 * it, the page only learns of it when it fetches again, which is slower and not what the test means to look at.
 *
 * A chat is waited for too: it hydrates apart from the shell that opens the stream, often later, and then jumps to its end. A click
 * before that lands where its target was, or is undone by React.
 */
export async function gotoLive(page: Page, path: string): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __streamOpen?: boolean; __wrapped?: boolean; __sources?: EventSource[]; EventSource: typeof EventSource };
    if (w.__wrapped) return;
    w.__wrapped = true;
    const Real = w.EventSource;
    w.EventSource = class extends Real {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        (w.__sources ??= []).push(this);
        this.addEventListener("open", () => (w.__streamOpen = true));
      }
    };
  });
  await page.goto(path);
  await page.waitForFunction(() => (window as unknown as { __streamOpen?: boolean }).__streamOpen === true);
  await page.waitForFunction(() => {
    const chat = document.querySelector("[data-chat-scroller]");
    return !chat || Object.keys(chat).some((key) => key.startsWith("__reactProps"));
  });
}

/** Blocks every ask that is open, so a test starts with nothing waiting. */
export async function clearAsks(page: Page): Promise<void> {
  await page.goto("/waiting");
  await page.evaluate(async () => {
    const asks: { id: number; view: { questions?: { picks: number[] }[]; proposal?: { revision: number } } }[] = await (await fetch("/api/d/asks")).json();
    for (const ask of asks) {
      const answer = ask.view.proposal ? { action: "deny", revision: ask.view.proposal.revision } : ask.view.questions ? { action: "pick", picks: ask.view.questions.map((q) => q.picks) } : { action: "block" };
      await fetch(`/api/d/asks/${ask.id}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer }) });
    }
  });
}

/** Fails on any serious or critical accessibility violation on the page as it is. */
export async function expectNoSeriousViolations(page: Page): Promise<void> {
  // A toast or dialog still fading in has the contrast of neither its start nor its end. What never ends (a pulse) is not waited for.
  // Three still frames in a row, since a toast is drawn a moment before its fade begins.
  await page.evaluate(async () => {
    const moving = () => document.getAnimations().some((a) => a.playState === "running" && a.effect?.getComputedTiming().endTime !== Infinity);
    const until = performance.now() + 2_000;
    for (let still = 0; still < 3 && performance.now() < until; ) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      still = moving() ? 0 : still + 1;
    }
  });
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target.join(" ")} ${n.html.slice(0, 120)} ${n.any[0]?.message ?? ""}`).join(", ")}`)).toEqual([]);
}

/** The y of the page's headings and of its first field label, as [text, y]. */
async function headingPositions(page: Page): Promise<[string, number][]> {
  return page.evaluate(() => {
    const at = (el: Element) => Math.round((el.getBoundingClientRect().top + window.scrollY) * 100) / 100;
    const marks = [...document.querySelectorAll("h1, h2")].map((el): [string, number] => [el.textContent?.trim() ?? "", at(el)]);
    const label = document.querySelector("label");
    return label ? [...marks, [`label: ${label.textContent?.trim() ?? ""}`, at(label)]] : marks;
  });
}

/**
 * A page's skeleton and its loaded page put each section heading (and the first field label) at the same y, within 1 px. The route is
 * held back so the skeleton can be measured, then the page's own control is waited for: the skeleton's disabled Save would satisfy a
 * wait for "Save". `hydrated` waits for what only shows once the page has hydrated. With `only`, just those headings are compared (a list page, whose lists differ in length from the skeleton's rows).
 */
export async function expectSameLayout(page: Page, request: APIRequestContext, o: { path: string; route: string | string[]; label: string; ready: (page: Page) => Promise<void>; only?: string[]; hydrated?: (page: Page) => Promise<void> }): Promise<void> {
  const routes = Array.isArray(o.route) ? o.route : [o.route];
  for (const route of routes) await failRoute(request, route, "slow", 2500);
  await page.goto(o.path);
  const status = page.getByRole("status", { name: `Loading ${o.label}` });
  await expect(status).toBeVisible();
  // Something on the page may draw differently before the browser has hydrated it (the Import picker): measure after.
  await o.hydrated?.(page);
  const loading = await headingPositions(page);
  // A list page's skeleton has rows in every list it stands for.
  if (o.only) expect(await status.locator("li").count()).toBeGreaterThanOrEqual(o.only.length);
  await expect(status).toHaveCount(0, { timeout: 15_000 });
  await o.ready(page);
  const loaded = await headingPositions(page);
  const compare = (list: [string, number][]) => (o.only ? o.only.map((text): [string, number | undefined] => [text, list.find(([t]) => t === text)?.[1]]) : list);
  const before = compare(loading);
  const after = compare(loaded);
  expect(before.map(([text]) => text)).toEqual(after.map(([text]) => text));
  before.forEach(([text, y], i) => {
    expect(y, `${text} exists while loading`).toBeDefined();
    expect(Math.abs(y! - after[i]![1]!), `${text}: ${y} while loading, ${after[i]![1]} loaded`).toBeLessThanOrEqual(1);
  });
  for (const route of routes) await failRoute(request, route, null);
}

/** The fake daemon's memory state: proposals, cards, folders, waiting updates and what each Clot's sessions were given. */
export interface MemoryState {
  proposals: { id: number; revision: number; clot: string; topic: string; decision: string; effect: string; chosen: string | null }[];
  cards: { id: number; clot: string; state: string }[];
  shared: Record<string, string>;
  folders: Record<string, { files: Record<string, string>; index: string | null }>;
  writes: { clot: string; files: string[] }[];
  updates: Record<string, string[]>;
  inputs: Record<string, string[]>;
  pending: Record<string, string[]>;
  suppressions: Record<string, string[]>;
}

/** One of the memory controls of the fake daemon (see e2e/fake-memory.mts). */
export async function improve(request: APIRequestContext, path: string, body: Record<string, unknown> = {}): Promise<void> {
  await control(request, `/improve/${path}`, body);
}

export async function memoryState(request: APIRequestContext): Promise<MemoryState> {
  return control(request, "/improve/state");
}
