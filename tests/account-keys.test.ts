import type net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { KeyRow } from "@clots/ui-api-schemas";
import { registerSettingsRoutes } from "../src/ui-api/routes/settings.js";
import { UiApi } from "../src/ui-api/server.js";
import { onboardingHarness, type OnboardingHarness } from "./helpers/onboarding.js";

// The account keys (`CLOT_GITHUB_TOKEN`, `COMPOSIO_API_KEY`) as Settings, Integrations, Keys sets them.

let h: OnboardingHarness;
let api: UiApi;
let base: string;

const call = async (path: string, method = "GET", body?: unknown) => {
  const res = await fetch(`${base}${path}`, { method, headers: { "x-clots-ui-secret": "s", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json()) as any };
};
const rows = async () => (await call("/keys")).body as KeyRow[];
const row = async (name: string) => (await rows()).find((r) => r.name === name)!;
const put = (name: string, value: string) => call(`/keys/${name}`, "PUT", { value });

async function open(o: Parameters<typeof onboardingHarness>[0] = {}) {
  h = onboardingHarness(o);
  api = new UiApi({ secret: () => "s", bus: h.bus });
  registerSettingsRoutes(api, {
    config: h.config,
    announce: () => undefined,
    reorder: () => undefined,
    removeClot: async () => undefined,
    accountKeys: { save: (name, value) => h.chat().saveKey(name, value), restart: () => h.chat().keyRestart() },
  });
  const server = await api.listen(0);
  base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/api/v1`;
}

const close = async () => {
  await api.close();
  h.close();
};

beforeEach(() => open({ env: { CLOT_GITHUB_TOKEN: "" } }));
afterEach(close);

describe("the list", () => {
  it("shows both account keys first, set or not", async () => {
    expect((await rows()).slice(0, 2)).toEqual([
      { name: "CLOT_GITHUB_TOKEN", last4: "", protected: false, account: true },
      { name: "COMPOSIO_API_KEY", last4: "", protected: false, account: true },
    ]);
    // Listed once each, whatever `.env` holds.
    expect((await rows()).filter((r) => r.name === "CLOT_GITHUB_TOKEN")).toHaveLength(1);
  });
});

describe("the GitHub token", () => {
  it("is checked, written and in force at once, and its value never comes back", async () => {
    const saved = await put("CLOT_GITHUB_TOKEN", " ghp_good_secret\n");
    expect(saved).toEqual({ status: 200, body: { name: "CLOT_GITHUB_TOKEN", last4: "cret", protected: false, account: true } });
    expect(h.envText()).toContain("CLOT_GITHUB_TOKEN=ghp_good_secret");
    expect(h.liveEnv.get("CLOT_GITHUB_TOKEN")).toBe("ghp_good_secret");
    expect(h.tokens).toEqual(["ghp_good_secret"]);
    expect(h.logins).toEqual(["clots-dot-dev"]);
    expect(JSON.stringify([await rows(), h.events])).not.toContain("ghp_good_secret");
  });

  it("is replaced when one is there", async () => {
    await put("CLOT_GITHUB_TOKEN", "ghp_good_one");
    expect(await put("CLOT_GITHUB_TOKEN", "ghp_good_two")).toMatchObject({ status: 200, body: { last4: "_two" } });
    expect(h.envText()).not.toContain("ghp_good_one");
  });

  it("writes nothing when it is refused, with the setup chat's words", async () => {
    expect(await put("CLOT_GITHUB_TOKEN", "ghp_bad")).toEqual({ status: 400, body: { error: "GitHub didn't accept this token." } });
    h.github.scopes = "public_repo, workflow";
    expect(await put("CLOT_GITHUB_TOKEN", "ghp_good")).toEqual({ status: 400, body: { error: "The token needs the repo and workflow scopes." } });
    h.github.down = true;
    expect(await put("CLOT_GITHUB_TOKEN", "ghp_good")).toEqual({ status: 400, body: { error: "GitHub could not be reached. Check the internet connection." } });
    expect(await put("CLOT_GITHUB_TOKEN", "ghp_good\nOTHER=1")).toMatchObject({ status: 400 });
    expect(h.envText()).not.toContain("ghp_");
    expect(h.tokens).toEqual([]);
  });

  it("cannot be removed, and no other way of writing a key takes it", async () => {
    await put("CLOT_GITHUB_TOKEN", "ghp_good");
    expect((await call("/keys/CLOT_GITHUB_TOKEN", "DELETE")).status).toBe(409);
    expect(h.config.setKey("CLOT_GITHUB_TOKEN", "ghp_good2")).toMatchObject({ ok: false });
    expect(h.config.removeKey("CLOT_GITHUB_TOKEN")).toMatchObject({ ok: false });
    expect(h.envText()).toContain("CLOT_GITHUB_TOKEN=ghp_good\n");
  });

  it("answers the setup chat's key card when that is what the chat waits for", async () => {
    await h.walk("project", "projects");
    expect(h.chat().status().step).toBe("github-key");
    const card = h.chat().status().card!;
    expect((await put("CLOT_GITHUB_TOKEN", "ghp_good")).status).toBe(200);
    expect(h.chat().status().step).toBe("project");
    expect(h.cardData(card)).toMatchObject({ state: "answered", outcome: "Connected as clots-dot-dev" });
  });
});

describe("the Composio key", () => {
  it("writes nothing when Composio refuses it", async () => {
    h.composio.check = async () => "Composio didn't accept this key.";
    expect(await put("COMPOSIO_API_KEY", "not-a-key")).toEqual({ status: 400, body: { error: "Composio didn't accept this key." } });
    expect(h.envText()).not.toContain("not-a-key");
    expect(await row("COMPOSIO_API_KEY")).not.toHaveProperty("restart");
  });

  it("says to restart by hand when nothing would start the daemon again", async () => {
    const saved = await put("COMPOSIO_API_KEY", "ak_good");
    expect(saved).toMatchObject({ status: 200, body: { last4: "good", restart: "gave-up" } });
    expect(h.envText()).toContain("COMPOSIO_API_KEY=ak_good");
  });

  it("restarts for a replaced key too, once, and says what the restart waits for", async () => {
    await close();
    let restarts = 0;
    await open({ env: { COMPOSIO_API_KEY: "ak_old" }, composio: { key: "ak_old", automatic: true, restart: () => (restarts++, new Promise(() => undefined)) } });
    expect(await row("COMPOSIO_API_KEY")).not.toHaveProperty("restart");
    // The key it started with, saved again: nothing to restart for.
    expect((await put("COMPOSIO_API_KEY", "ak_old")).body).not.toHaveProperty("restart");
    expect(restarts).toBe(0);

    expect((await put("COMPOSIO_API_KEY", "ak_new")).body).toMatchObject({ restart: "pending" });
    expect((await put("COMPOSIO_API_KEY", "ak_newer")).body).toMatchObject({ restart: "pending" });
    expect(restarts).toBe(1);

    await h.creator.create({ name: "Test", repo: "o/chess" });
    expect(await row("COMPOSIO_API_KEY")).toMatchObject({ restart: "waiting-build", waitingFor: "Test" });
    await h.finishBuilds();
    expect(await row("COMPOSIO_API_KEY")).toMatchObject({ restart: "pending" });
  });

  it("tells the setup chat, whose import card then waits with it", async () => {
    await h.walk("what-for");
    await h.widgetAnswer({ use: "personal" });
    const before = h.events.length;
    await put("COMPOSIO_API_KEY", "ak_good");
    expect(h.events.slice(before).some((e) => e.type === "onboarding.changed" && e.data.restart === "gave-up")).toBe(true);
  });
});
