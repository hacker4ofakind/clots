import { expect, test, type APIRequestContext } from "@playwright/test";
import { clearAsks, control, gotoLive } from "./helpers";

const CLOT = "Truecast";
let counter = 0;
/** A slug no other test (or earlier run against the same fake daemon) has used. */
const newSlug = (name: string) => `${name}-${Date.now().toString(36)}${counter++}`;

const board = (title: string, extra = "") => `Title { ${title} }\ncount = reactful(0);\ndone = stored(false);\nText { Count: [count] }\nButton click=count++ { Add one }\nCheckbox name=done checked=[done] change=done=value { Remember me }\n${extra}`;

/** Writes a Clapboard's file into the Clot's fake container and publishes it, as the Clot's tool does; returns the tool's answer. */
async function publish(request: APIRequestContext, slug: string, source: string): Promise<string> {
  await control(request, "/clap-write", { clot: CLOT, slug, source });
  return (await control(request, "/clap-publish", { clot: CLOT, slug })).text;
}
/** A reply of the Clot with a link to the Clapboard in it. */
const linkReply = (request: APIRequestContext, slug: string, clot?: string) =>
  control(request, "/widget", { clot: CLOT, text: `Here it is ${slug}:\n\n\`\`\`claritee\nClapboardLink to=${slug}${clot ? ` clot=${clot}` : ""}\n\`\`\`` });

test.beforeEach(async ({ page }) => {
  await clearAsks(page);
});

test("a ClapboardLink opens the side pane at 1280 px and a page with a back button at 390 px", async ({ page, request }) => {
  const slug = newSlug("link");
  expect(await publish(request, slug, board("Link board"))).toContain("Published");
  await page.setViewportSize({ width: 1280, height: 800 });
  await gotoLive(page, `/c/${CLOT}`);
  await linkReply(request, slug);
  const card = page.locator("[data-cl=ClapboardLink]").filter({ hasText: "Link board" }).last();
  await expect(card).toBeVisible();
  await card.click();
  const pane = page.getByRole("complementary", { name: "Link board" });
  await expect(pane.getByText("Count: 0")).toBeVisible();
  // The Title is drawn once, as the heading above the page; the page itself draws nothing for it.
  await expect(pane.locator("[data-clapboard-title]")).toHaveText("Link board");
  await expect(pane.getByText("Link board")).toHaveCount(1);
  expect(new URL(page.url()).pathname).toBe(`/c/${CLOT}`);

  // The same on a phone: a page of its own, and back returns to the chat.
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoLive(page, `/c/${CLOT}`);
  await page.locator("[data-cl=ClapboardLink]").filter({ hasText: "Link board" }).last().click();
  await expect(page).toHaveURL(new RegExp(`/c/${CLOT}/${slug}$`));
  await expect(page.getByText("Count: 0")).toBeVisible();
  await expect(page.locator("[data-clapboard-title]")).toHaveText("Link board");
  await page.getByRole("button", { name: CLOT }).click();
  await expect(page).toHaveURL(new RegExp(`/c/${CLOT}$`));
});

test("the chat's Clapboards button lists them and a row opens one", async ({ page, request }) => {
  const slug = newSlug("list");
  await publish(request, slug, board("Listed board"));
  await page.setViewportSize({ width: 1280, height: 800 });
  await gotoLive(page, `/c/${CLOT}`);
  await page.getByRole("button", { name: "Clapboards" }).click();
  await page.getByRole("button", { name: "Listed board" }).click();
  await expect(page.getByRole("complementary", { name: "Listed board" }).getByText("Count: 0")).toBeVisible();
});

test("a new version arrives while the Clapboard is open: the content changes without a reload and a reactful counter keeps its value", async ({ page, request }) => {
  const slug = newSlug("live");
  await publish(request, slug, board("Live board"));
  await gotoLive(page, `/c/${CLOT}/${slug}`);
  await page.getByRole("button", { name: "Add one" }).click();
  await page.getByRole("button", { name: "Add one" }).click();
  await expect(page.getByText("Count: 2")).toBeVisible();
  await control(request, "/clap-write", { clot: CLOT, slug, source: board("Live board", "Text { A line that was added }") });
  const saved = await control(request, "/clap-save", { clot: CLOT, slug });
  expect(saved.ok).toBe(true);
  await expect(page.getByText("A line that was added")).toBeVisible();
  await expect(page.getByText("Count: 2")).toBeVisible();
});

test("a broken save is never shown: the last good version stays", async ({ page, request }) => {
  const slug = newSlug("broken");
  await publish(request, slug, board("Broken board"));
  await gotoLive(page, `/c/${CLOT}/${slug}`);
  await expect(page.getByText("Count: 0")).toBeVisible();
  await control(request, "/clap-write", { clot: CLOT, slug, source: board("Broken board", "Button primary ghost { Nope }") });
  const saved = await control(request, "/clap-save", { clot: CLOT, slug });
  expect(saved.ok).toBe(false);
  await page.reload();
  await expect(page.getByText("Count: 0")).toBeVisible();
  await expect(page.getByRole("button", { name: "Nope" })).toHaveCount(0);
});

test("a stored checkbox stays ticked after a reload and shows on a second browser context", async ({ page, request, browser }) => {
  const slug = newSlug("stored");
  await publish(request, slug, board("Stored board"));
  await gotoLive(page, `/c/${CLOT}/${slug}`);
  const box = page.getByRole("checkbox", { name: "Remember me" });
  await expect(box).not.toBeChecked();
  const saved = page.waitForResponse((r) => r.url().includes("/state") && r.request().method() === "PUT");
  await box.click();
  await expect(box).toBeChecked();
  await saved;
  await page.reload();
  await expect(page.getByRole("checkbox", { name: "Remember me" })).toBeChecked();

  const other = await browser.newContext({ baseURL: new URL(page.url()).origin, extraHTTPHeaders: { "tailscale-user-login": "owner@example.com" } });
  const second = await other.newPage();
  await second.goto(`/c/${CLOT}/${slug}`);
  await expect(second.getByRole("checkbox", { name: "Remember me" })).toBeChecked();
  await other.close();
});

test("a tick or an untick survives a reload made at once, even when the daemon answers the save only after the new page has read the state", async ({ page, request }) => {
  const slug = newSlug("fast");
  await publish(request, slug, board("Fast board"));
  await gotoLive(page, `/c/${CLOT}/${slug}`);
  // The save is held back for a while, so the reloaded page's own read of the state comes first.
  await page.route(/\/state$/, async (route) => {
    if (route.request().method() === "PUT") await new Promise((r) => setTimeout(r, 1500));
    await route.continue().catch(() => undefined);
  });
  const state = async () => ((await (await request.get(`/api/d/clapboards/${CLOT}/${slug}/state`)).json()) as { values: { done?: boolean } }).values.done;
  for (const want of [true, false, true, false]) {
    const box = page.getByRole("checkbox", { name: "Remember me" });
    await expect(box).toBeVisible();
    await box.click();
    await page.reload();
    const after = page.getByRole("checkbox", { name: "Remember me" });
    if (want) await expect(after).toBeChecked();
    else await expect(after).not.toBeChecked();
    await expect.poll(state, { timeout: 8000 }).toBe(want);
  }
});

test("a Clapboard without a Title is refused and never served",async ({ page, request }) => {
  const slug = newSlug("untitled");
  const answer = await publish(request, slug, "Text { No title here }");
  expect(answer).toContain("Not published");
  const res = await page.request.get(`/api/d/clapboards/${CLOT}/${slug}`);
  expect(res.status()).toBe(404);
  await page.goto(`/c/${CLOT}/${slug}`);
  await expect(page.getByText("We can't find that page")).toBeVisible();
  await expect(page.getByText("No title here")).toHaveCount(0);
});

test("a link to a Clapboard that is not there, or to a Clot that is not the user's, shows as unavailable and opens nothing", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await gotoLive(page, `/c/${CLOT}`);
  const missing = newSlug("missing");
  await linkReply(request, missing);
  const gone = page.locator("[data-cl=ClapboardLink][data-unavailable]").filter({ hasText: missing });
  await expect(gone).toBeVisible();
  await gone.click({ force: true });
  await expect(page.getByRole("complementary")).toHaveCount(0);

  const stranger = newSlug("stranger");
  await linkReply(request, stranger, "NotMyClot");
  await expect(page.locator("[data-cl=ClapboardLink][data-unavailable]").filter({ hasText: stranger })).toBeVisible();
});

test("a submit from a Clapboard goes to its Clot naming the Clapboard", async ({ page, request }) => {
  const slug = newSlug("submit");
  await publish(request, slug, "Title { Submit board }\nLabel { Budget }\nInput name=budget\nButton submit { Send }");
  await gotoLive(page, `/c/${CLOT}/${slug}`);
  await page.getByRole("textbox").fill("500");
  await page.getByRole("button", { name: "Send" }).click();
  await page.goto(`/c/${CLOT}`);
  await expect(page.getByText('From the widget in the Clapboard "Submit board"').first()).toBeVisible();
});

test("a File in a Clapboard downloads the copy made when it was published, and the image proxy answers", async ({ page, request }) => {
  const slug = newSlug("file");
  const name = `export-${slug}.csv`;
  await control(request, "/file-put", { clot: CLOT, name, text: "a,b\n1,2\n" });
  expect(await publish(request, slug, `Title { File board }\nFile path=~/${name}\nImage src=https://example.com/a.png w=40 { A pixel }`)).toContain("Published");
  await gotoLive(page, `/c/${CLOT}/${slug}`);
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: `Download ${name}` }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(name);
  // The file changes in the container afterwards: the card still holds the first copy.
  await control(request, "/file-put", { clot: CLOT, name, text: "changed\n" });
  const again = await page.request.get(await page.getByRole("link", { name: `Download ${name}` }).getAttribute("href") as string);
  expect(await again.text()).toBe("a,b\n1,2\n");
  expect(again.headers()["content-disposition"]).toContain("attachment");
  const img = await page.request.get("/api/d/img?url=https://example.com/a.png");
  expect(img.headers()["content-type"]).toBe("image/png");
});
