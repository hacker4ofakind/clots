import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { SetupCard } from "@clots/ui-api-schemas";
import { Clot } from "../src/clot.js";
import type { AgentRunner } from "../src/agent/runner.js";
import { Sweeper } from "../src/sweep.js";
import { onboardingHarness, type OnboardingHarness } from "./helpers/onboarding.js";

let h: OnboardingHarness;
beforeEach(() => {
  h = onboardingHarness();
});
afterEach(() => h.close());

const SKIP_LINE = "Setup skipped. Everything is in Settings when you want it.";
const texts = (clot = "home") => h.messages(clot).map((m) => m.text);
const states = () => h.messages().filter((m) => m.data !== null && "state" in m.data).map((m) => [m.id, m.data!.state]);

describe("when it runs", () => {
  it("posts the welcome card on a fresh install", async () => {
    h.chat().decide();
    expect(h.chat().status()).toMatchObject({ running: true, clot: "home", step: "sign-in", card: "onboarding:sign-in:1", composio: false });
    expect(h.messages()).toEqual([]);
    await h.chat().start();
    expect(h.messages()).toMatchObject([{ id: "onboarding:sign-in:1", kind: "setup", data: { card: "sign-in", clot: "home", state: "live" } }]);
    expect(h.chat().running()).toBe(true);
    expect(h.chat().running("home")).toBe(true);
    expect(h.chat().running("Test")).toBe(false);
    expect(h.events.some((e) => e.type === "onboarding.changed" && e.data.running)).toBe(true);
  });

  it.each(["home", "Test"])("never runs once %s's chat holds a message", async (clot) => {
    h.close();
    h = onboardingHarness({ clots: [{ name: "home" }, { name: "Test" }] });
    await h.conv.post(clot, "hello");
    h.chat().decide();
    await h.chat().start();
    expect(h.chat().status().running).toBe(false);
    expect(h.store.getState("onboarding:done")).toBeDefined();
    expect(h.messages("home").length + h.messages("Test").length).toBe(1);
  });

  it("is decided before anything is posted, so a message in the meantime ends nothing", async () => {
    h.chat().decide();
    await h.conv.post("home", "something the daemon said while starting");
    h.fresh().decide();
    expect(h.chat().running("home")).toBe(true);
  });

  it("ends on a snapshot of a version it does not know, or of a Clot that is gone", () => {
    h.store.setState("onboarding:chat", JSON.stringify({ v: 2, clot: "home", step: "sign-in" }));
    h.chat().decide();
    expect(h.chat().running()).toBe(false);
    expect(h.store.getState("onboarding:done")).toBeDefined();
    expect(h.store.getState("onboarding:chat")).toBeUndefined();

    h.store.deleteState("onboarding:done");
    h.store.setState("onboarding:chat", JSON.stringify({ v: 1, clot: "gone", step: "sign-in", gen: 1, card: "x", answers: {}, heldNotes: [] }));
    h.fresh().decide();
    expect(h.chat().running()).toBe(false);
  });

  it("leaves the checklist's own state keys alone", async () => {
    h.store.setState("onboarding:webhook:o/chess", "1");
    h.chat().decide();
    await h.chat().start();
    await h.chat().skip();
    expect(h.store.getState("onboarding:webhook:o/chess")).toBe("1");
  });
});

describe("a widget answer that could not be taken", () => {
  it("stores nothing, so the same answer can be sent again", async () => {
    await h.walk("what-for");
    const card = h.chat().status().card!;
    const before = h.messages().length;
    vi.spyOn(h.conv, "put").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(h.widgetAnswer({ use: "personal" })).rejects.toThrow("disk full");
    expect(h.messages()).toHaveLength(before);
    expect(h.store.conversation.hasSubmission(card, 0)).toBe(false);
    expect(h.cardData(card)).toEqual({ setup: true, state: "live" });
    expect(await h.widgetAnswer({ use: "personal" })).toMatchObject({ ok: true });
    expect(h.chat().status().step).toBe("composio");
  });
});

describe("a restart", () => {
  it("withdraws the live card and posts it again, and the old one is refused", async () => {
    await h.walk("what-for");
    const before = h.chat().status().card!;
    const restarted = h.fresh();
    restarted.decide();
    await restarted.start();
    const after = restarted.status().card!;
    expect(after).not.toBe(before);
    expect(h.cardData(before)).toEqual({ setup: true, state: "withdrawn" });
    expect(h.store.conversation.blocksOf(before)[0]!.submitted).toBeUndefined();
    expect(h.cardData(after)).toEqual({ setup: true, state: "live" });
    expect(await h.widgetAnswer({ use: "personal" }, { messageId: before })).toMatchObject({ ok: false, status: 409, error: "That step is done." });
    expect(await h.widgetAnswer({ use: "personal" })).toMatchObject({ ok: true });
    expect(restarted.status().step).toBe("composio");
  });

  it("withdraws an app-native card the same way", async () => {
    await h.walk("import");
    const before = h.chat().status().card!;
    await h.fresh().start();
    expect(h.cardData(before)).toMatchObject({ card: "import", state: "withdrawn" });
    expect(await h.answer({ step: "import", services: [], skipped: true }, before)).toMatchObject({ ok: false, status: 409 });
  });

  it("posts the same card once when the daemon stopped between the snapshot and the post", async () => {
    h.chat().decide();
    const restarted = h.fresh();
    restarted.decide();
    await restarted.start();
    expect(h.messages().map((m) => m.id)).toEqual(["onboarding:sign-in:1"]);
    expect(states()).toEqual([["onboarding:sign-in:1", "live"]]);
  });
});

describe("answers", () => {
  it("stores a widget's answer above the next card, in the user's words", async () => {
    await h.walk("time-zone");
    const asked = h.chat().status().card!;
    const first = await h.widgetAnswer({ choice: "right" }, { id: "bubble-right" });
    expect(first).toMatchObject({ ok: true, message: { id: "bubble-right", kind: "user", text: "That's right" } });
    expect(h.messages().slice(-3).map((m) => m.kind)).toEqual(["clot", "user", "clot"]);
    expect(h.store.conversation.blocksOf(asked)[0]!.submitted).toEqual({ choice: "right" });
    expect(h.cardData(asked)).toEqual({ setup: true, state: "answered" });
    expect(await h.widgetAnswer({ choice: "right" }, { id: "bubble-right", messageId: asked })).toMatchObject({ ok: true, duplicate: true });
    expect(await h.widgetAnswer({ choice: "right" }, { messageId: asked })).toMatchObject({ ok: false, status: 409, error: "That step is done." });
  });

  it("refuses an empty choice before anything is stored", async () => {
    await h.walk("what-for");
    const count = h.messages().length;
    expect(await h.widgetAnswer({ use: "" })).toEqual({ ok: false, status: 400, error: "Pick one or both." });
    expect(h.messages()).toHaveLength(count);
    expect(h.store.conversation.blocksOf(h.chat().status().card!)[0]!.submitted).toBeUndefined();
  });

  it("stores every scripted Claritee card as checked, with no lint pool", async () => {
    await h.walk("time-zone");
    await h.widgetAnswer({ choice: "change" });
    await h.widgetAnswer({ zone: "America/New_York" });
    await h.widgetAnswer({ use: "personal" });
    const widgets = h.messages().filter((m) => m.kind === "clot" && m.text.includes("```claritee"));
    expect(widgets).toHaveLength(3);
    for (const m of widgets) expect(h.store.conversation.blocksOf(m.id).map((b) => b.status)).toEqual(["ok"]);
    expect(h.configJson().timeZone).toBe("America/New_York");
  });

  it("keeps the browser's zone when it is one, and the configured zone when it is not", async () => {
    await h.walk("time-zone");
    expect(h.snapshot().answers.zone).toBe("Europe/Zurich");
    expect(h.configJson().timeZone).toBe("UTC");
    await h.widgetAnswer({ choice: "right" });
    expect(h.configJson().timeZone).toBe("Europe/Zurich");

    h.close();
    h = onboardingHarness();
    h.chat().decide();
    await h.chat().start();
    await h.answer({ step: "sign-in", signedIn: false, zone: "Mars/Base" });
    expect(h.snapshot().answers.zone).toBe("UTC");
  });

  it("takes a sign-in only when the Clot is signed in", async () => {
    h.chat().decide();
    await h.chat().start();
    const welcome = h.chat().status().card!;
    expect(await h.answer({ step: "sign-in", signedIn: true })).toEqual({ ok: false, status: 400, error: "Sign-in didn't finish. Try again." });
    h.signedIn.add("home");
    expect(await h.answer({ step: "sign-in", signedIn: true })).toEqual({ ok: true });
    expect(h.cardData(welcome)).toMatchObject({ state: "answered", outcome: "Signed in as me@tady.ch" });
  });

  it("takes an inbox as connected only when the configuration holds one", async () => {
    await h.walk("inbox");
    expect(await h.answer({ step: "inbox", connected: true })).toMatchObject({ ok: false, status: 400 });
    expect(h.chat().status().step).toBe("inbox");
    expect(await h.answer({ step: "inbox", connected: false })).toEqual({ ok: true });
    expect(h.chat().status().running).toBe(false);
    expect(texts().at(-1)).toBe("That's it. Ask me for anything, like replying to an email or filling in a form in my browser.");
  });

  it("accepts an import it does not know, and takes what was imported from the import itself", async () => {
    await h.walk("import");
    h.chat().imported("import-1", "- Skills: tidy (All Clots)");
    expect(h.snapshot().answers.imported).toEqual({ importId: "import-1", summary: "- Skills: tidy (All Clots)" });
    expect(await h.answer({ step: "import", importId: "unknown", services: ["supabase"] })).toEqual({ ok: true });
    expect(h.chat().status().step).toBe("inbox");
    await h.answer({ step: "inbox", connected: false });
    const note = h.store.notes("home").at(-1)!.text;
    expect(note).toContain("Skills: tidy (All Clots)");
    expect(note).toContain("supabase");
    // After the end it is only the import's own note in chat.
    h.chat().imported("import-2", "- Skills: later");
    expect(h.store.getState("onboarding:chat")).toBeUndefined();
  });
});

describe("the project Clot", () => {
  it("is created from the card, recorded before the next post, and its errors are New Clot's", async () => {
    await h.walk("project", "projects");
    const card = h.chat().status().card!;
    expect(await h.answer({ step: "project", name: "home", repo: "o/chess" })).toEqual({ ok: false, status: 400, errors: { name: "There is a Clot named home already." } });
    expect(await h.answer({ step: "project", name: "Test", repo: "https://github.com/O/Chess.git" })).toEqual({ ok: true });
    expect(h.created).toEqual(["Test"]);
    expect(h.configJson().clots).toContainEqual(expect.objectContaining({ name: "Test", repoUrl: "https://github.com/O/Chess.git" }));
    expect(h.snapshot().answers.project).toEqual({ name: "Test", repo: "O/Chess" });
    expect(h.cardData(card)).toMatchObject({ state: "answered", outcome: "Created Test" });
    expect(h.messages().slice(-2).map((m) => (m.data as { card: string }).card)).toEqual(["project-build", "composio"]);
    // The same answer again is the same Create, sent twice.
    expect(await h.answer({ step: "project", name: "Test", repo: "O/Chess" }, card)).toEqual({ ok: true });
    expect(h.created).toEqual(["Test"]);
  });

  it("starts one build for two answers at once", async () => {
    await h.walk("project", "projects");
    const card = h.chat().status().card!;
    const both = await Promise.all([h.answer({ step: "project", name: "Test", repo: "o/chess" }, card), h.answer({ step: "project", name: "Test", repo: "o/chess" }, card)]);
    expect(both).toEqual([{ ok: true }, { ok: true }]);
    expect(h.created).toEqual(["Test"]);
  });

  it("leaves no live card when setup is skipped while an answer is on its way", async () => {
    await h.walk("project", "projects");
    const answered = h.answer({ step: "project", name: "Test", repo: "o/chess" });
    const skipped = h.chat().skip();
    await Promise.all([answered, skipped]);
    expect(texts().at(-1)).toBe(SKIP_LINE);
    const live = h.messages().filter((m) => m.data?.state === "live").map((m) => (m.data as { card: string }).card);
    // The build card is no step: it stays, to show how the build goes.
    expect(live).toEqual(["project-build"]);
  });

  it("gets its own sign-in card once it runs, only while onboarding does", async () => {
    await h.walk("project", "projects");
    await h.answer({ step: "project", name: "Test", repo: "o/chess" });
    await h.finishBuilds();
    const secondary = h.messages().filter((m) => (m.data as { secondary?: true } | null)?.secondary === true);
    expect(secondary).toMatchObject([{ text: "Test has to be signed in to Claude as well. Each Clot signs in on its own.", data: { card: "sign-in", clot: "Test", state: "live" } }]);
    expect(h.messages().find((m) => (m.data as { card?: string } | null)?.card === "project-build")!.data).toMatchObject({ state: "answered" });
    await h.chat().onClotReady("Test");
    expect(h.messages().filter((m) => (m.data as { secondary?: true } | null)?.secondary === true)).toHaveLength(1);

    h.close();
    h = onboardingHarness();
    await h.walk("project", "projects");
    await h.answer({ step: "project", name: "Test", repo: "o/chess" });
    await h.chat().skip();
    await h.finishBuilds();
    expect(h.messages().some((m) => (m.data as { secondary?: true } | null)?.secondary === true)).toBe(false);
  });

  it("takes the secondary sign-in card's answer after the end", async () => {
    await h.walk("project", "projects");
    await h.answer({ step: "project", name: "Test", repo: "o/chess" });
    await h.finishBuilds();
    const secondary = h.projectSignIn()!.id;
    await h.chat().skip();
    expect(h.chat().running()).toBe(false);
    expect(await h.answer({ step: "sign-in", signedIn: true }, secondary)).toMatchObject({ ok: false, status: 400 });
    h.signedIn.add("Test");
    expect(await h.answer({ step: "sign-in", signedIn: true }, secondary)).toEqual({ ok: true });
    expect(h.cardData(secondary)).toMatchObject({ state: "answered", outcome: "Signed in as me@tady.ch" });
    expect(await h.answer({ step: "sign-in", signedIn: false }, secondary)).toMatchObject({ ok: false, status: 409 });
  });

  it("says in the done copy that it is still building", async () => {
    // A build tried again after it failed is the one way to the end while the Clot is not up.
    await h.walk("composio", "projects");
    await h.answer({ step: "composio", skip: true });
    await h.finishBuilds(new Error("fatal: clone failed"));
    h.creator.building.clear();
    expect(await h.chat().retryProject("Test")).toBe(true);
    await h.answer({ step: "import", services: [], skipped: true });
    expect(texts().at(-1)).toBe("Test is still being set up. It will be ready in a few minutes. You can delete me in Manage Clots.");
  });

  it("is not called ready after a failed build and a restart, and can be tried again", async () => {
    await h.walk("composio", "projects");
    await h.answer({ step: "composio", skip: true });
    await h.finishBuilds(new Error("fatal: clone failed"));
    expect(h.config.current.clots.map((c) => c.name)).toEqual(["home"]);
    // The failed build lived in memory: a new creator knows nothing of it.
    h.creator.building.clear();
    const restarted = h.fresh();
    restarted.decide();
    await restarted.start();
    expect(await restarted.retryProject("Other")).toBe(false);
    await h.answer({ step: "import", services: [], skipped: true });
    expect(texts().at(-1)).toContain("Test couldn't be set up. Try again from its card above.");
    expect(await h.chat().retryProject("Test")).toBe(true);
    expect(h.created).toEqual(["Test", "Test"]);
    expect(await h.chat().retryProject("Test")).toBe(false);
  });
});

describe("what waits while it runs", () => {
  const noTurns: AgentRunner & { turns: number } = {
    turns: 0,
    startTurn() {
      this.turns += 1;
      return { push: () => false, stop: () => undefined, done: Promise.resolve({ sessionId: "s", contextPercent: 1, ok: true, responded: true }) };
    },
  };
  const clotOf = () => new Clot({ name: "home", store: h.store, conv: h.conv, router: { decide: async () => ({ effort: "low" as const }) }, runner: noTurns, timeZone: "UTC", rolloverPercent: 65, now: () => new Date(), newId: randomUUID, schedule: () => undefined, held: () => h.chat().running("home") });

  it("starts no turn for the Clot until onboarding ends, also after a restart", async () => {
    noTurns.turns = 0;
    h.chat().decide();
    h.store.enqueue({ id: "event:home:e1", clot: "home", text: "An event", receivedAt: Date.now(), kind: "event", eventId: "e1" });
    const clot = clotOf();
    await clot.init();
    expect(noTurns.turns).toBe(0);
    await h.chat().start();
    const restarted = clotOf();
    await restarted.init();
    expect(noTurns.turns).toBe(0);
    await h.chat().skip();
    restarted.kick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(noTurns.turns).toBe(1);
  });

  it("holds the event notices and nothing else, then posts them after the end with a note for the Clot", async () => {
    await h.walk("what-for");
    await h.conv.post("home", "PR opened", { kind: "note", holdDuringSetup: true });
    await h.conv.post("home", "Sign in to linear: https://example.com", { kind: "note" });
    await h.conv.post("home", "Imported from your Claude Code setup:", { kind: "note" });
    await h.conv.post("Test", "another Clot's notice", { kind: "note", holdDuringSetup: true });
    expect(texts()).toContain("Sign in to linear: https://example.com");
    expect(texts()).toContain("Imported from your Claude Code setup:");
    expect(texts()).not.toContain("PR opened");
    expect(texts("Test")).toEqual(["another Clot's notice"]);
    await h.chat().skip();
    expect(texts().slice(-2)).toEqual([SKIP_LINE, "PR opened"]);
    expect(h.store.notes("home").at(-1)!.text).toContain("skipped");
    expect(h.kicked).toContain("home");
    await h.conv.post("home", "after the end", { kind: "note", holdDuringSetup: true });
    expect(texts().at(-1)).toBe("after the end");
  });

  it("keeps at most 50 held notices and says how many were dropped", async () => {
    await h.walk("what-for");
    for (let i = 1; i <= 53; i++) await h.conv.post("home", `notice ${i}`, { kind: "note", holdDuringSetup: true });
    await h.chat().skip();
    const held = texts().filter((t) => t.startsWith("notice "));
    expect(held).toHaveLength(50);
    expect(held[0]).toBe("notice 4");
    expect(texts().at(-1)).toBe("3 earlier notices from during setup are not shown.");
  });

  it("holds the connector sweep", async () => {
    h.chat().decide();
    let ran = 0;
    const sweeper = new Sweeper({ store: h.store, now: () => Date.now(), enabled: true, everyMinutes: 180, run: async () => ((ran += 1), { ok: false, error: "no" }), hasAccount: () => true, clots: () => [], skip: () => [], held: () => h.chat().running(), deliver: async () => undefined, tell: async () => undefined, book: async () => undefined, onLimit: () => undefined, log: () => undefined });
    await sweeper.tick();
    expect(ran).toBe(0);
    await h.chat().skip();
    await sweeper.tick();
    expect(ran).toBe(1);
  });
});

describe("the public address", () => {
  const NONE = { problem: "funnel-off" as const };
  const atWhatFor = async () => {
    await h.walk("what-for");
    h.tailscale.found = NONE;
  };

  it("is not asked for when Tailscale gives it: it is saved and the project card comes", async () => {
    await atWhatFor();
    h.tailscale.found = { url: "https://box.tail.ts.net" };
    await h.widgetAnswer({ use: "projects" });
    expect(h.chat().status().step).toBe("project");
    expect(h.configJson().publicUrl).toBe("https://box.tail.ts.net");
  });

  it("is never asked of someone who only organizes their life", async () => {
    await atWhatFor();
    await h.widgetAnswer({ use: "personal" });
    expect(h.chat().status().step).toBe("composio");
    expect(h.configJson()).not.toHaveProperty("publicUrl");
  });

  it("is asked for before the project card, in plain words with how to get one", async () => {
    await atWhatFor();
    await h.widgetAnswer({ use: "projects" });
    expect(h.chat().status().step).toBe("address");
    const card = h.card();
    expect(card.data).toMatchObject({ card: "address", state: "live" });
    expect(card.text).toContain("I need this server's public address");
    expect(card.text).toContain("`sudo tailscale funnel --bg 8787`");
    // Nothing new: the card stays.
    expect(await h.answer({ step: "address", check: true })).toEqual({ ok: false, status: 400, error: "Tailscale still gives no address." });
    // Funnel turned on.
    h.tailscale.found = { url: "https://box.tail.ts.net" };
    expect(await h.answer({ step: "address", check: true })).toEqual({ ok: true });
    expect(h.cardData(card.id)).toMatchObject({ state: "answered", outcome: "Using https://box.tail.ts.net" });
    expect(h.chat().status().step).toBe("project");
  });

  it("takes one typed in, refusing what cannot be one", async () => {
    await atWhatFor();
    await h.widgetAnswer({ use: "projects" });
    expect(await h.answer({ step: "address", url: "https://100.1.2.3" })).toMatchObject({ ok: false, status: 400 });
    expect(await h.answer({ step: "address", url: "https://mine.example.org" })).toEqual({ ok: true });
    expect(h.configJson().publicUrl).toBe("https://mine.example.org");
    expect(h.chat().status().step).toBe("project");
  });

  it("can be skipped, and the Clot is told there is none", async () => {
    await atWhatFor();
    await h.widgetAnswer({ use: "projects" });
    const card = h.chat().status().card!;
    expect(await h.answer({ step: "address", skip: true })).toEqual({ ok: true });
    expect(h.cardData(card)).toMatchObject({ outcome: "Skipped" });
    expect(h.chat().status().step).toBe("project");
    await h.chat().skip();
    expect(h.store.notes("home").at(-1)!.text).toContain("Public address: none yet");
  });

  it("comes after the GitHub token, and a restart with Funnel on goes past it", async () => {
    h.close();
    h = onboardingHarness({ env: { CLOT_GITHUB_TOKEN: "" } });
    h.tailscale.found = NONE;
    await h.walk("project", "projects");
    expect(h.chat().status().step).toBe("github-key");
    await h.chat().setKey("CLOT_GITHUB_TOKEN", "ghp_good");
    expect(h.chat().status().step).toBe("address");
    h.tailscale.found = { url: "https://box.tail.ts.net" };
    const restarted = h.fresh();
    restarted.decide();
    await restarted.start();
    expect(restarted.status().step).toBe("project");
  });
});

describe("the Composio key ahead of the import", () => {
  const importCard = () => h.messages().filter((m) => m.data !== null && "card" in m.data && m.data.card === "import");

  it("is asked for on a card of its own, and Skip goes on to the import", async () => {
    await h.walk("composio");
    expect(h.chat().status().step).toBe("composio");
    expect(h.card()).toMatchObject({ text: "A Composio API key lets me connect the services your plugins use.", data: { card: "composio", state: "live" } });
    const composio = h.card().id;
    expect(await h.answer({ step: "composio", skip: true })).toEqual({ ok: true });
    expect(h.cardData(composio)).toMatchObject({ state: "answered", outcome: "Skipped" });
    expect(h.card()).toMatchObject({ data: { card: "import", state: "live" } });
  });

  it("is passed over when Composio is wired", async () => {
    h.close();
    h = onboardingHarness({ composio: { key: "ak_wired" } });
    await h.walk("import");
    expect(h.chat().status().step).toBe("import");
  });

  it("calls the coming restart off on Skip restart, and keeps the key", async () => {
    let called: (() => boolean) | undefined;
    h.close();
    h = onboardingHarness({ composio: { automatic: true, restart: (cancelled) => ((called = cancelled), new Promise<boolean>(() => undefined)) } });
    await h.walk("composio");
    expect(await h.chat().setKey("COMPOSIO_API_KEY", "ak_new")).toEqual({ ok: true, restart: "auto" });
    expect(h.chat().status().restart).toBe("pending");
    expect(called!()).toBe(false);
    await h.answer({ step: "composio", skip: true });
    expect(called!()).toBe(true);
    expect(h.chat().keyRestart()).toEqual({ restart: "gave-up" });
    expect(h.envText()).toContain("COMPOSIO_API_KEY=ak_new");
    expect(h.chat().status().step).toBe("import");
  });

  it("is answered by the start that has the key", async () => {
    await h.walk("composio");
    const composio = h.card().id;
    h.composio.key = "ak_wired";
    h.fresh().decide();
    await h.chat().start();
    expect(h.cardData(composio)).toMatchObject({ state: "answered", outcome: "Composio added" });
    expect(h.chat().status().step).toBe("import");
    expect(importCard()).toHaveLength(1);
  });

  it("stays above the project Clot's sign-in card over a restart, and the import comes below both", async () => {
    await h.walk("composio", "projects");
    await h.finishBuilds();
    h.fresh().decide();
    await h.chat().start();
    const live = h.messages().filter((m) => m.data !== null && "card" in m.data && (m.data as { state: string }).state === "live");
    expect(live.map((m) => (m.data as SetupCard).card)).toEqual(["composio", "sign-in"]);
    await h.answer({ step: "composio", skip: true });
    expect(importCard()).toHaveLength(0);
    await h.answer({ step: "sign-in", signedIn: false }, live[1]!.id);
    expect(h.messages().at(-1)).toMatchObject({ data: { card: "import", state: "live" } });
  });
});

describe("the import waiting for the project Clot's sign-in", () => {
  const cards = () => h.messages().flatMap((m) => (m.data !== null && "card" in m.data ? [m.data.card] : []));
  const signIn = () => h.messages().find((m) => m.data !== null && "card" in m.data && m.data.card === "sign-in" && "secondary" in m.data)!;
  beforeEach(() => {
    h.close();
    h = onboardingHarness({ composio: { key: "ak_wired" } });
  });

  it("posts the import only once that card is answered, and says there is no card meanwhile", async () => {
    await h.walk("composio", "projects");
    expect(h.chat().status()).toMatchObject({ step: "import" });
    expect(h.chat().status().card).toBeUndefined();
    await h.finishBuilds();
    expect(cards()).not.toContain("import");
    // A restart while it waits posts nothing either.
    h.fresh().decide();
    await h.chat().start();
    expect(cards()).not.toContain("import");
    await h.answer({ step: "sign-in", signedIn: false }, signIn().id);
    expect(h.chat().status().card).toBe(h.messages().at(-1)!.id);
    expect(h.card()).toMatchObject({ data: { card: "import", state: "live" } });
  });

  it("waits for no sign-in after a failed build", async () => {
    await h.walk("composio", "projects");
    await h.finishBuilds(new Error("clone failed"));
    expect(h.card()).toMatchObject({ data: { card: "import", state: "live" } });
  });

  it("waits for none after a restart that lost the build", async () => {
    await h.walk("composio", "projects");
    await h.config.save({ clots: [{ name: "home" }] });
    h.creator.building.clear();
    h.fresh().decide();
    await h.chat().start();
    expect(h.card()).toMatchObject({ data: { card: "import", state: "live" } });
  });
});

describe("a scripted answer's bubble", () => {
  it("is marked as setup's", async () => {
    await h.walk("what-for");
    expect(h.messages().find((m) => m.kind === "user")!.data).toEqual({ setup: true });
  });
});

describe("skip", () => {
  it("withdraws the live card, ends onboarding at once and says so", async () => {
    await h.walk("time-zone");
    const live = h.chat().status().card!;
    h.events.length = 0;
    await h.chat().skip();
    // Marked as skipped: nothing replaces it, so it must not say that something does.
    expect(h.cardData(live)).toEqual({ setup: true, state: "withdrawn", skipped: true });
    expect(h.store.getState("onboarding:done")).toBeDefined();
    expect(h.store.getState("onboarding:chat")).toBeUndefined();
    expect(texts().at(-1)).toBe(SKIP_LINE);
    expect(h.events.filter((e) => e.type === "onboarding.changed").at(-1)!.data).toMatchObject({ running: false });
    expect(h.events.map((e) => e.type)).toContain("message.updated");
    await h.chat().skip();
    expect(texts().filter((t) => t === SKIP_LINE)).toHaveLength(1);
    h.fresh().decide();
    expect(h.chat().running()).toBe(false);
  });
});
