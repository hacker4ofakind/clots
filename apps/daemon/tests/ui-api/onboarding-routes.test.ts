import type net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Asks } from "../../src/asks.js";
import type { Clot, UserMessage } from "../../src/clot.js";
import { registerClotRoutes } from "../../src/ui-api/routes/clots.js";
import { registerClotAdminRoutes } from "../../src/ui-api/routes/clots-admin.js";
import { registerOnboardingRoutes } from "../../src/ui-api/routes/onboarding.js";
import { registerSettingsRoutes } from "../../src/ui-api/routes/settings.js";
import { UiApi } from "../../src/ui-api/server.js";
import { onboardingHarness, type OnboardingHarness } from "../helpers/onboarding.js";

let h: OnboardingHarness;
let api: UiApi;
let base: string;
let received: string[];

const call = async (path: string, method = "GET", body?: unknown) => {
  const res = await fetch(`${base}${path}`, { method, headers: { "x-clots-ui-secret": "s", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json()) as any };
};

beforeEach(async () => {
  h = onboardingHarness({ clots: [{ name: "home" }, { name: "Other" }] });
  for (const name of ["home", "Other"]) {
    h.store.upsertClot(name);
    h.store.createSession({ id: `s-${name}`, clot: name, seed: null });
  }
  received = [];
  api = new UiApi({ secret: () => "s", bus: h.bus });
  const clots = new Map<string, Clot>(["home", "Other"].map((name) => [name, { onMessage: async (m: UserMessage) => void received.push(`${name}:${m.text}`), rewindPlan: async () => ({ irreversible: [] }) } as unknown as Clot]));
  const chat = () => h.chat();
  registerClotRoutes(api, { store: h.store, conv: h.conv, asks: { onUserMessage: async () => false } as unknown as Asks, config: () => h.config.current, clots: () => clots, names: () => ["home", "Other"], now: () => Date.now(), onboarding: chat() });
  registerSettingsRoutes(api, { config: h.config, announce: () => undefined, reorder: () => undefined, removeClot: async () => undefined, locked: (name) => (chat().running(name) ? "Finish setup first" : undefined) });
  registerClotAdminRoutes(api, { creator: h.creator, icons: {} as never, config: h.config, webhookSecret: () => "w", onboarding: async () => [], resetWebhook: () => undefined, retryProject: (name) => chat().retryProject(name) });
  registerOnboardingRoutes(api, chat());
  const server = await api.listen(0);
  base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/api/v1`;
  chat().decide();
});
afterEach(async () => {
  await api.close();
  h.close();
});

const message = (clot: string, id: string, extra: Record<string, unknown> = {}) => call(`/clots/${clot}/messages`, "POST", { id, text: "hi there", ...extra });

describe("the locks", () => {
  it("refuses anything to the onboarding Clot that does not answer its card, before it is stored, and delivers to the others", async () => {
    // Before the welcome card is posted, while the container is still starting.
    expect(await message("home", "message-1")).toEqual({ status: 409, body: { error: "Answer above, or skip setup" } });
    expect(h.messages("home")).toEqual([]);
    expect((await message("Other", "message-2")).status).toBe(201);
    expect(received).toEqual(["Other:hi there"]);
  });

  it("takes the answer of the live widget, never telling the Clot", async () => {
    await h.chat().start();
    await call("/onboarding/answer", "POST", { messageId: h.chat().status().card, step: "sign-in", signedIn: false, zone: "UTC" });
    const card = h.chat().status().card!;
    const submit = { widget: { messageId: card, block: 0, values: { choice: "right" } } };
    const first = await message("home", "bubble-aaaa", submit);
    expect(first).toMatchObject({ status: 201, body: { message: { id: "bubble-aaaa", text: "That's right" } } });
    expect(await message("home", "bubble-aaaa", submit)).toMatchObject({ status: 200, body: { duplicate: true } });
    expect(await message("home", "bubble-bbbb", submit)).toEqual({ status: 409, body: { error: "That step is done." } });
    expect(received).toEqual([]);
    await call("/onboarding/skip", "POST", {});
    // A scripted widget left in a tab from before the end is not handed to the Clot either.
    expect(await message("home", "bubble-cccc", submit)).toEqual({ status: 409, body: { error: "That step is done." } });
    expect((await message("home", "message-9")).status).toBe(201);
  });

  it("refuses a rewind and the Clot's deletion until it ends", async () => {
    await h.chat().start();
    expect(await call("/clots/home/messages/x1234567/rewind")).toEqual({ status: 409, body: { error: "Answer above, or skip setup" } });
    expect(await call("/clots/home/messages/x1234567/rewind", "POST", {})).toMatchObject({ status: 409 });
    expect(await call("/clots/home?confirm=home", "DELETE")).toEqual({ status: 409, body: { error: "Finish setup first" } });
    expect(await call("/onboarding/skip", "POST", {})).toEqual({ status: 200, body: { ok: true } });
    expect(await call("/clots/home?confirm=home", "DELETE")).toEqual({ status: 200, body: { ok: true } });
  });
});

describe("the onboarding routes", () => {
  it("gives the status and takes answers, refusing a card that is done", async () => {
    await h.chat().start();
    const status = await call("/onboarding");
    expect(status.body).toEqual({ running: true, clot: "home", step: "sign-in", card: "onboarding:sign-in:1", composio: false });
    expect(await call("/onboarding/answer", "POST", { messageId: "onboarding:sign-in:1", step: "sign-in" })).toMatchObject({ status: 400 });
    expect(await call("/onboarding/answer", "POST", { messageId: "onboarding:sign-in:1", step: "sign-in", signedIn: false })).toEqual({ status: 200, body: { ok: true } });
    expect(await call("/onboarding/answer", "POST", { messageId: "onboarding:sign-in:1", step: "sign-in", signedIn: false })).toEqual({ status: 409, body: { error: "That step is done." } });
  });

  it("gives a project's errors as New Clot does", async () => {
    await h.walk("project", "projects");
    const messageId = h.chat().status().card;
    expect(await call("/onboarding/answer", "POST", { messageId, step: "project", name: "Other", repo: "o/chess" })).toEqual({ status: 400, body: { errors: { name: "There is a Clot named Other already." } } });
    expect((await call("/onboarding/answer", "POST", { messageId, step: "project", name: "Test", repo: "" })).status).toBe(400);
  });

  it("tries the project Clot again when nothing else is kept of its failed build", async () => {
    await h.walk("composio", "projects");
    await h.finishBuilds(new Error("nope"));
    h.creator.building.clear();
    expect(await call("/clots/Test/retry", "POST", {})).toEqual({ status: 202, body: { ok: true } });
    expect(h.created).toEqual(["Test", "Test"]);
    expect((await call("/clots/Nope/retry", "POST", {})).status).toBe(409);
  });
});
