import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runArgs } from "../src/agent/container.js";
import { connectCdp } from "../src/browser/cdp.js";
import { containerExec, dockerBrowserHost } from "../src/browser/docker-host.js";
import { BrowserManager } from "../src/browser/manager.js";
import { BrowserStore } from "../src/browser/store.js";
import { BrowserTools, type BrowserToolSet } from "../src/browser/tools.js";
import { TeachRecorder } from "../src/browser/teach/recorder.js";
import { mergeEvents } from "../src/browser/teach/recording.js";
import { FIXTURE_SERVER } from "./browser-fixture.js";

const enabled = process.env.CLOTS_DOCKER_TESTS === "1";
const image = process.env.CLOTS_TEST_IMAGE ?? "clots-clot:dev";
const CLOT = "itteach";
const NAME = `clot-${CLOT}`;
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let manager: BrowserManager;
let main: BrowserToolSet;
let worker: BrowserToolSet;
const mainPage = () => manager.pages(CLOT).find((p) => p.owner === "main")!.page;

describe.runIf(enabled)("the Teach recorder in a real browser", () => {
  beforeAll(async () => {
    try { docker("rm", "-f", NAME); } catch {}
    try { docker("network", "create", `${NAME}-net`); } catch {}
    const args = runArgs({ name: NAME, image, workspace: `${NAME}-work` });
    docker(...args.slice(0, 2), "--add-host", "fixture.test:127.0.0.1", ...args.slice(2));
    await containerExec(CLOT, ["sh", "-c", "cat > /tmp/fixture.mjs"], Buffer.from(FIXTURE_SERVER));
    await containerExec(CLOT, ["sh", "-c", "nohup node /tmp/fixture.mjs >/tmp/fixture.log 2>&1 &"]);
    manager = new BrowserManager({ host: dockerBrowserHost(), connect: connectCdp, store: new BrowserStore(new Database(":memory:")), maxBrowsers: () => 3, log: () => undefined });
    const tools = new BrowserTools({ manager, exec: containerExec, say: () => undefined });
    main = tools.for(CLOT, { kind: "main" });
    worker = tools.for(CLOT, { kind: "worker", id: "w1", title: "Teach worker" });
  }, 120_000);

  afterAll(async () => {
    await manager?.stop(CLOT).catch(() => undefined);
    try { docker("rm", "-f", NAME); docker("network", "rm", `${NAME}-net`); docker("volume", "rm", `${NAME}-home`, `${NAME}-work`, `${NAME}-memory`); } catch {}
  }, 60_000);

  it("records what the user does in their tab, redacts a password in the page, hides itself from page scripts and ignores a worker's tab", async () => {
    await main.open({ url: "http://fixture.test:8000/" });
    const recorder = new TeachRecorder({ manager, clot: CLOT });
    await recorder.start();
    const page = mainPage();

    // The recorder lives in an isolated world: the page sees neither its binding nor its marker.
    expect(await page.evaluate(() => [typeof (window as never as Record<string, unknown>).clotsTeach, typeof (window as never as Record<string, unknown>).__clotsTeachOn])).toEqual(["undefined", "undefined"]);

    await page.getByLabel("Search").click();
    await page.getByLabel("Search").pressSequentially("cat");
    await page.getByRole("button", { name: "Add note" }).click();
    // A real user's choice: Playwright's own selectOption dispatches untrusted events, which the recorder rightly ignores.
    await page.getByLabel("Country").focus();
    await page.keyboard.press("ArrowDown");
    await page.getByRole("link", { name: "Other page" }).click();
    await page.waitForURL("**/other");
    await sleep(500);
    await page.goto("http://fixture.test:8000/login");
    await page.getByLabel("Password").click();
    await page.getByLabel("Password").pressSequentially("hunter2");
    await sleep(500);

    // A worker's tab, driven while recording, is never recorded.
    await worker.open({ url: "http://fixture.test:8000/" });
    const workerPage = manager.pages(CLOT).find((p) => p.owner === "w1")!.page;
    await workerPage.getByLabel("Search").click();
    await workerPage.getByLabel("Search").pressSequentially("worker-typing");
    await sleep(500);

    const { events, crops } = await recorder.stop();
    const all = JSON.stringify(events);
    expect(all).not.toContain("hunter2");
    expect(all).not.toContain("worker-typing");
    const steps = mergeEvents(events);
    const text = JSON.stringify(steps);
    expect(steps).toContainEqual(expect.objectContaining({ kind: "type", name: "Search", value: "cat" }));
    expect(steps).toContainEqual(expect.objectContaining({ kind: "click", role: "button", name: "Add note" }));
    expect(steps).toContainEqual(expect.objectContaining({ kind: "select", name: "Country", value: "Norway" }));
    expect(steps).toContainEqual(expect.objectContaining({ kind: "click", role: "link", name: "Other page", navigatedTo: expect.objectContaining({ url: "http://fixture.test:8000/other" }) }));
    expect(steps).toContainEqual(expect.objectContaining({ kind: "type", name: "Password", value: "<secret>" }));
    // The click that only focused a field was dropped, and one step per kind of thing is left.
    expect(steps.filter((s) => s.kind === "click" && s.name === "Search")).toHaveLength(0);
    expect(text).not.toContain("worker-typing");
    expect([...crops.values()].some((c) => c.subarray(1, 4).toString() === "PNG")).toBe(true);
  }, 120_000);

  it("stops cleanly: after stop the page reports nothing more", async () => {
    const recorder = new TeachRecorder({ manager, clot: CLOT });
    await recorder.start();
    const before = recorder.count();
    const result = await recorder.stop();
    const page = mainPage();
    await page.goto("http://fixture.test:8000/");
    await page.getByRole("button", { name: "Postpone" }).click();
    await sleep(400);
    expect(result.events.length).toBe(before);
    expect(recorder.count()).toBe(before);
  }, 60_000);
});
