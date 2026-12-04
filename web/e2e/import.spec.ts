import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { control, expectNoSeriousViolations, gotoLive } from "./helpers";
import { fixtureFiles, stubPicker } from "./picker";

// Importing a Claude Code setup against the fake daemon: the folder picker is stubbed with the fixture folder, held in memory.

const FIXTURE = path.join(__dirname, "fixtures", "claude-home");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const posted = async (request: Parameters<typeof control>[0]) => (await control(request, "/import/posted")) as { path: string; body: any }[];

test.beforeEach(async ({ request }) => {
  await control(request, "/import/reset");
  await control(request, "/integrations/reset");
});

async function openChecklist(page: Page) {
  await stubPicker(page, fixtureFiles(FIXTURE));
  await gotoLive(page, "/settings/skills");
  // Where the folder is and what to expect are on the page itself; the dialog opens once one is picked.
  await expect(page.getByText("Linked files and folders don't show up here.")).toBeVisible();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Copy the folder's path" }).click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/[.]claude$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Choose folder" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "What to import" })).toBeVisible();
  return dialog;
}

test("lists what was found, and posts exactly what is checked, with where it goes", async ({ page, request }) => {
  const dialog = await openChecklist(page);
  await expect(dialog.getByRole("rowgroup", { name: "Services" })).toContainText("supabase");
  await expect(dialog.getByRole("button", { name: "Close", exact: true })).toHaveCount(1);
  await expect(dialog.getByText("Nothing to import: it only has hooks")).toBeVisible();
  await expect(dialog.getByText("Off in your Claude Code")).toBeVisible();
  await expect(dialog.getByText("Left out: .env, key.pem")).toBeVisible();
  await expect(dialog.getByText("synced")).toHaveCount(0);
  await expectNoSeriousViolations(page);

  // A category's box checks and clears all of it, and is mixed in between.
  const everySkill = dialog.getByRole("checkbox", { name: "Select all skills" });
  const skills = dialog.getByRole("rowgroup", { name: "Skills" }).getByRole("checkbox");
  await expect(everySkill).toBeChecked();
  await everySkill.click();
  for (const box of await skills.all()) await expect(box).not.toBeChecked();
  await everySkill.click();
  for (const box of await skills.all()) await expect(box).toBeChecked();
  const everyPlugin = dialog.getByRole("checkbox", { name: "Select all plugins" });
  await expect(everyPlugin).toHaveAttribute("aria-checked", "mixed");

  await dialog.getByRole("combobox", { name: "Where skill-creator goes" }).click();
  await page.getByRole("option", { name: "Truecast" }).click();
  await dialog.getByRole("combobox", { name: "Project memories for Truecast" }).click();
  await page.getByRole("combobox", { name: "Search projects" }).fill("web-app");
  await page.getByRole("option", { name: /web-app/ }).click();
  await expect(dialog.getByRole("combobox", { name: "Project memories for Truecast" })).toHaveText("web-app");
  await dialog.getByRole("button", { name: /^Import \d+$/ }).click();
  await expect(dialog.getByRole("heading", { name: "Imported" })).toBeVisible({ timeout: 15_000 });

  const all = await posted(request);
  const body = all.find((p) => p.path === "/import")!.body;
  expect(body.clot).toBe("home");
  const items = body.items as { kind: string; name?: string; path?: string; clot: string | null }[];
  // A service plugin is ticked like any other; its skills come with it. One that would run a command is ticked by hand.
  expect(items.filter((i) => i.kind === "git-plugin").map((i) => `${i.name}:${i.clot}`).sort()).toEqual(["private-notes:null", "pro-skills:null", "skill-creator:Truecast", "supabase:Truecast"]);
  expect(items.filter((i) => i.kind !== "git-plugin").map((i) => i.kind).sort()).toEqual(["agent", "command", "memory", "rule", "rule", "rule", "skill"]);
  const uploaded = all.filter((p) => p.path === "/import/files").flatMap((p) => p.body.files.map((f: { path: string }) => f.path));
  expect(uploaded).toContain("skills/tidy/.env.example");
  expect(uploaded.some((p: string) => /(^|\/)(\.env|key\.pem)$|cache\//.test(p))).toBe(false);
  // Only which plugins are on comes out of settings.json, and the credentials never leave the browser.
  expect(JSON.stringify(all)).not.toContain("never-sent");
  expect(JSON.stringify(all)).not.toContain("never\\\": \\\"read");
});

test("a plugin that could not be fetched is uploaded instead, updating only its row", async ({ page, request }) => {
  await control(request, "/import/knobs", { failRow: "private-notes" });
  const dialog = await openChecklist(page);
  await dialog.getByRole("button", { name: /^Import \d+$/ }).click();
  await expect(dialog.getByRole("heading", { name: "Imported" })).toBeVisible({ timeout: 15_000 });
  const row = dialog.getByRole("listitem").filter({ hasText: "private-notes" });
  await expect(row).toContainText("It may be private or no longer exist.");
  await row.getByRole("button", { name: "Upload it instead" }).click();
  await expect(row.getByRole("button", { name: "Upload it instead" })).toHaveCount(0, { timeout: 15_000 });
  const imports = (await posted(request)).filter((p) => p.path === "/import");
  expect(imports).toHaveLength(2);
  expect(imports[1]!.body.importId).not.toBe(imports[0]!.body.importId);
  expect(imports[1]!.body.items).toEqual([expect.objectContaining({ kind: "snapshot-plugin", name: "private-notes" })]);
  await expect(dialog.getByRole("listitem").filter({ hasText: "pro-skills" })).toBeVisible();
});

test("services: only those ticked in the table, for the Clot chosen there, with no second choosing", async ({ page, request }) => {
  const dialog = await openChecklist(page);
  const services = dialog.getByRole("rowgroup", { name: "Services" });
  // Every service row has its box, also the one with nothing but servers, and shows what ticking it connects or runs.
  await expect(services.getByRole("checkbox")).toHaveCount(3);
  await expect(services).toContainText("Connects to https://docs.example.com/mcp");
  await expect(services).toContainText("Runs in its own container on your Clots server: npx -y @modelcontextprotocol/server-everything stdio --verbose --name demo (environment: DEMO_MODE)");
  const demo = services.getByRole("checkbox", { name: "demo-services" });
  await expect(demo).not.toBeChecked();
  await expect(services.getByRole("checkbox", { name: "supabase" })).toBeChecked();
  await demo.click();
  await dialog.getByRole("combobox", { name: "Where demo-services goes" }).click();
  await page.getByRole("option", { name: "Truecast" }).click();
  await dialog.getByRole("button", { name: /^Import \d+$/ }).click();
  await dialog.getByRole("button", { name: "Next: services" }).click({ timeout: 15_000 });

  const list = dialog.getByRole("list", { name: "Services" });
  await expect(list).toContainText("Composio: Supabase");
  await expect(list.getByRole("listitem").filter({ hasText: "MCP server: https://docs.example.com/mcp" })).toContainText("For Truecast");
  // Supabase is imported already, for Truecast: its row in the table says so, and so does the service.
  await expect(list.getByRole("listitem").filter({ hasText: "Composio: Supabase" })).toContainText("For Truecast");
  await expect(list).toContainText("MCP server: npx -y @modelcontextprotocol/server-everything stdio --verbose --name demo");
  await expect(list).toContainText("It sets NODE_OPTIONS, which changes what runs.");
  await expect(dialog.getByText("MCP servers from your plugins. What each value holds is only used once and never shown.")).toBeVisible();
  // Nothing to choose here: the table did that.
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Done" })).toHaveCount(0);
  const go = dialog.getByRole("button", { name: "Set them up" });
  await expect(go).toBeDisabled();
  await dialog.getByLabel("DEMO_TOKEN").fill("abc123");
  await go.click();
  await expect(dialog.getByText("Connected", { exact: true })).toHaveCount(2, { timeout: 15_000 });
  const mcp = (await posted(request)).filter((p) => p.path === "/import/services/mcp").map((p) => p.body);
  expect(mcp.map((b) => [b.server.name, b.clot])).toEqual([["demo-docs", "Truecast"], ["demo-tool", "Truecast"]]);
  expect(mcp[0].secrets).toMatchObject({ DEMO_TOKEN: "abc123" });
  expect(mcp[0].server.headers.Authorization).toBe("Bearer {{DEMO_TOKEN}}");
  // What is left waits on its own button, so the primary one closes, after asking.
  await expect(dialog.getByRole("button", { name: "Done" })).toBeEnabled({ timeout: 15_000 });
  await dialog.getByRole("button", { name: "Done" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Keep going" }).click();
  await dialog.getByRole("button", { name: "Finish connecting" }).click({ timeout: 15_000 });
  const connect = page.getByRole("dialog").filter({ hasText: "Supabase" }).last();
  await expect(connect.getByRole("link", { name: /Sign in/ })).toBeVisible({ timeout: 15_000 });
  await connect.getByRole("button", { name: "Back" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Finish connecting" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toContainText("Some services aren't connected yet. Close anyway?");
});

test("with nothing but servers ticked, there is nothing to import and the services come next", async ({ page, request }) => {
  await stubPicker(page, {
    "plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: { "docs@m": [{ scope: "user", installPath: "/home/sam/.claude/plugins/cache/m/docs/1.0.0", version: "1.0.0" }] } }),
    "plugins/cache/m/docs/1.0.0/.claude-plugin/plugin.json": JSON.stringify({ name: "docs", description: "Docs." }),
    "plugins/cache/m/docs/1.0.0/.mcp.json": JSON.stringify({ mcpServers: { docs: { type: "http", url: "https://docs.example.com/mcp" } } }),
  });
  await gotoLive(page, "/settings/skills");
  await page.getByRole("button", { name: "Choose folder" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("checkbox", { name: "docs" })).toBeChecked();
  await dialog.getByRole("button", { name: "Import 1" }).click();
  await expect(dialog.getByRole("heading", { name: "Services" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Set them up" })).toBeEnabled();
  expect((await posted(request)).map((p) => p.path)).not.toContain("/import");
});

test("a service plugin that is not ticked is neither imported nor offered", async ({ page, request }) => {
  const dialog = await openChecklist(page);
  await dialog.getByRole("checkbox", { name: "supabase" }).click();
  await dialog.getByRole("button", { name: /^Import \d+$/ }).click();
  await expect(dialog.getByRole("button", { name: "Done" })).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByRole("button", { name: "Next: services" })).toHaveCount(0);
  const all = await posted(request);
  expect(JSON.stringify(all.find((p) => p.path === "/import")!.body.items)).not.toContain("supabase");
  expect(all.some((p) => p.path.startsWith("/import/services"))).toBe(false);
});

test("removes a plugin and a rule after saying what happens, and applies a held update", async ({ page, request }) => {
  await gotoLive(page, "/settings/skills");
  await expect(page.getByText("Update 1.1.0 is waiting: it adds hooks or MCP servers")).toBeVisible();
  await page.getByRole("button", { name: "Update", exact: true }).click();
  await expect(page.getByText("Update 1.1.0 is waiting")).toHaveCount(0);
  await expect.poll(async () => (await posted(request)).map((p) => p.path)).toContain("/plugins/supabase/update");

  await page.getByRole("button", { name: "Remove pro-skills" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("Every Clot stops seeing it at the next session. Send /close to apply now.");
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByRole("button", { name: "Remove pro-skills" })).toHaveCount(0);

  await page.getByRole("button", { name: "Remove CLAUDE.md" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("CLAUDE.md: Clots stop following it at their next session. Send /close to apply now.");
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("No rule is imported.")).toBeVisible();

  await expect(page.getByText("Imported", { exact: true })).toHaveCount(2);
  await page.getByRole("button", { name: "Delete ship" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("Truecast stops seeing it at the next session.");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("button", { name: "Delete ship" })).toHaveCount(0);
  await expectNoSeriousViolations(page);
});

test("Integrations lists MCP servers with their Clot and removes one", async ({ page, request }) => {
  await gotoLive(page, "/settings/integrations");
  const row = page.getByRole("listitem").filter({ hasText: "context7" });
  await expect(row).toContainText("https://mcp.context7.com/mcp");
  await expect(row).toContainText("Truecast · Connected");
  await row.getByRole("button", { name: "Remove context7" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect.poll(async () => (await posted(request)).map((p) => p.path)).toContain("/integrations/mcp/context7");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove context7" })).toHaveCount(0);
});

test("a browser without the folder picker says where to import", async ({ page }) => {
  await page.addInitScript(() => void delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker);
  await gotoLive(page, "/settings/skills");
  await expect(page.getByText("Open Clots on a computer in Chrome or Edge to import.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Choose folder" })).toHaveCount(0);
});

test("a folder that is not a Claude one says so on the page, with Pick again", async ({ page }) => {
  await page.addInitScript(() => {
    const empty = { kind: "directory", name: "Documents", async *entries() {} };
    (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker = async () => empty;
  });
  await gotoLive(page, "/settings/skills");
  await page.getByRole("button", { name: "Choose folder" }).click();
  await expect(page.getByText("That folder doesn't look like a Claude configuration folder.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pick again" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
