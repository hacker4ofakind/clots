import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { checkComposioKey } from "../src/onboarding/keys.js";
import { restartWhenIdle } from "../src/restart.js";
import { onboardingHarness, type OnboardingHarness } from "./helpers/onboarding.js";

let h: OnboardingHarness;
beforeEach(() => {
  h = onboardingHarness({ env: { CLOT_GITHUB_TOKEN: "" } });
});
afterEach(() => h.close());

const key = (name: "CLOT_GITHUB_TOKEN" | "COMPOSIO_API_KEY", value: string) => h.chat().setKey(name, value);
const everything = () => JSON.stringify([h.messages(), h.events, h.store.notes("home"), h.snapshot()]);

describe("the GitHub token", () => {
  it("is taken only while its card is live", async () => {
    await h.walk("what-for");
    expect(await key("CLOT_GITHUB_TOKEN", "ghp_good")).toEqual({ ok: false, status: 409, error: "That step is done." });
    await h.widgetAnswer({ use: "projects" });
    expect(h.chat().status().step).toBe("github-key");
    expect(await key("COMPOSIO_API_KEY", "ak")).toMatchObject({ status: 409 });
    await h.chat().skip();
    expect(await key("CLOT_GITHUB_TOKEN", "ghp_good")).toMatchObject({ status: 409 });
    expect(h.envText()).not.toContain("ghp_good");
  });

  it("is written when it works, in force at once, and in no message or event", async () => {
    await h.walk("project", "projects");
    const card = h.chat().status().card!;
    expect(await key("CLOT_GITHUB_TOKEN", " ghp_good_secret\n")).toEqual({ ok: true, login: "clots-dot-dev" });
    expect(h.envText()).toContain("CLOT_GITHUB_TOKEN=ghp_good_secret");
    expect(h.liveEnv.get("CLOT_GITHUB_TOKEN")).toBe("ghp_good_secret");
    expect(h.tokens).toEqual(["ghp_good_secret"]);
    expect(h.cardData(card)).toMatchObject({ card: "github-key", state: "answered", outcome: "Connected as clots-dot-dev" });
    expect(h.chat().status().step).toBe("project");
    expect(h.card().data).toMatchObject({ card: "project", account: "clots-dot-dev" });
    expect(everything()).not.toContain("ghp_good_secret");
  });

  it("is not written when GitHub refuses it, and a value with a line break is refused", async () => {
    await h.walk("project", "projects");
    expect(await key("CLOT_GITHUB_TOKEN", "ghp_bad")).toEqual({ ok: false, status: 400, error: "GitHub didn't accept this token." });
    expect(await key("CLOT_GITHUB_TOKEN", "ghp_good\nOTHER=1")).toMatchObject({ ok: false, status: 400 });
    expect(h.config.setOnboardingKey("CLOT_GITHUB_TOKEN", "a\nb")).toEqual({ ok: false, error: "A value cannot contain a line break." });
    expect(h.config.setOnboardingKey("CLOT_GITHUB_TOKEN", "x".repeat(513))).toMatchObject({ ok: false });
    expect(h.config.setOnboardingKey("CLOTS_UI_SECRET", "x")).toMatchObject({ ok: false });
    expect(h.config.setKey("CLOT_GITHUB_TOKEN", "x")).toMatchObject({ ok: false });
    expect(h.envText()).not.toContain("ghp_");
    expect(h.tokens).toEqual([]);
  });

  it("is checked when what-for is answered: an unreachable GitHub shows the network copy, and Check again finds out more", async () => {
    h.close();
    h = onboardingHarness();
    h.github.down = true;
    await h.walk("project", "projects");
    expect(h.card()).toMatchObject({ text: "GitHub could not be reached. Check the internet connection.", data: { card: "github-key", unreachable: true } });
    expect(await h.answer({ step: "github-key", check: true })).toMatchObject({ ok: false, status: 400 });
    h.github.down = false;
    h.github.scopes = "public_repo, workflow";
    const unreachable = h.chat().status().card!;
    expect(await h.answer({ step: "github-key", check: true })).toEqual({ ok: true });
    expect(h.cardData(unreachable)).toMatchObject({ state: "withdrawn" });
    expect(h.card().data).toMatchObject({ card: "github-key" });
    expect(h.card().data).not.toHaveProperty("unreachable");
    h.github.scopes = "repo, workflow";
    expect(await h.answer({ step: "github-key", check: true })).toEqual({ ok: true });
    expect(h.chat().status().step).toBe("project");
  });

  it("goes straight to the project card when the token there works", async () => {
    h.close();
    h = onboardingHarness();
    await h.walk("project", "projects");
    expect(h.chat().status().step).toBe("project");
  });
});

describe("the Composio key", () => {
  const atImport = async () => {
    await h.walk("what-for");
    await h.widgetAnswer({ use: "personal" });
    expect(h.chat().status().step).toBe("composio");
  };

  it("writes nothing when Composio refuses it", async () => {
    h.composio.check = async () => "Composio did not accept this key.";
    await atImport();
    expect(await key("COMPOSIO_API_KEY", "not-a-key")).toEqual({ ok: false, status: 400, error: "Composio did not accept this key." });
    expect(h.envText()).not.toContain("not-a-key");
    expect(h.chat().status()).not.toHaveProperty("restart");
  });

  it("is saved once, says to restart by hand when nothing would start the daemon again, and Composio stays unwired until it is", async () => {
    await atImport();
    expect(await key("COMPOSIO_API_KEY", " ak_good ")).toEqual({ ok: true, restart: "manual" });
    expect(h.envText()).toContain("COMPOSIO_API_KEY=ak_good");
    expect(h.chat().status()).toMatchObject({ composio: false, restart: "gave-up" });
    expect(await key("COMPOSIO_API_KEY", "ak_other")).toMatchObject({ status: 409 });
    expect(everything()).not.toContain("ak_good");
  });

  it("reports a build that holds the restart, then the wait, then that it gave up", async () => {
    let give!: (restarted: boolean) => void;
    h.composio.automatic = true;
    h.composio.restart = () => new Promise((resolve) => (give = resolve));
    await h.walk("project", "projects");
    await key("CLOT_GITHUB_TOKEN", "ghp_good");
    await h.answer({ step: "project", name: "Test", repo: "o/chess" });
    expect(await key("COMPOSIO_API_KEY", "ak_good")).toEqual({ ok: true, restart: "auto" });
    expect(h.chat().status().restart).toBe("waiting-build");
    await h.finishBuilds();
    expect(h.chat().status().restart).toBe("pending");
    give(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.chat().status().restart).toBe("gave-up");
  });

  it("is wired only after a restart", async () => {
    h.composio.key = "ak_wired";
    await h.walk("what-for");
    await h.widgetAnswer({ use: "personal" });
    expect(h.chat().status()).toMatchObject({ step: "import", composio: true });
    expect(await key("COMPOSIO_API_KEY", "ak")).toMatchObject({ status: 409 });
  });
});

describe("checkComposioKey", () => {
  const api = (error?: Error) => () => ({
    toolkitInfo: async () => {
      if (error) throw error;
      return {} as never;
    },
  });

  it("takes a key Composio reads with, and tells a refused one from no answer", async () => {
    expect(await checkComposioKey("ak", api())).toBeUndefined();
    // As the SDK throws it: the status is in the cause's message.
    expect(await checkComposioKey("x", api(new Error("Couldn't fetch Toolkit with slug: github", { cause: new Error('401 {"error":{"message":"Invalid API key format."}}') })))).toBe("Composio didn't accept this key.");
    expect(await checkComposioKey("x", api(new Error("fetch failed")))).toBe("Composio could not be reached. Check the internet connection.");
  });
});

describe("restartWhenIdle", () => {
  it("waits until nothing runs and nothing is being built, then exits", async () => {
    let turns = 1;
    let builds = 1;
    const order: string[] = [];
    const restarted = restartWhenIdle(
      {
        busy: () => turns-- > 0 || builds-- > 0,
        now: () => 0,
        sleep: async () => void order.push("slept"),
        exit: () => void order.push("exit"),
      },
      async () => void order.push("before"),
    );
    expect(await restarted).toBe(true);
    expect(order).toEqual(["slept", "slept", "before", "slept", "exit"]);
  });

  it("waits for what started while it was saying so, past the half hour too", async () => {
    let at = 0;
    let busy = false;
    let looks = 0;
    const order: string[] = [];
    const restarted = await restartWhenIdle(
      {
        busy: () => busy,
        now: () => at,
        sleep: async (ms) => {
          at += 20 * 60_000;
          busy = ms === 1000 || ++looks < 3;
        },
        exit: () => void order.push("exit"),
      },
      async () => void order.push("before"),
    );
    expect(restarted).toBe(true);
    expect(looks).toBe(3);
    expect(order).toEqual(["before", "exit"]);
  });

  it("still gives up on work that started in that second when nothing was announced", async () => {
    let at = 0;
    let busy = false;
    let exited = false;
    const sleep = async (ms: number) => {
      busy ||= ms === 1000;
      at += 60_000;
      // These sleeps resolve at once, so a lost deadline would spin past the test's own timeout.
      if (at > 40 * 60_000) throw new Error("still waiting after the half hour");
    };
    expect(await restartWhenIdle({ busy: () => busy, now: () => at, sleep, exit: () => void (exited = true) })).toBe(false);
    expect(exited).toBe(false);
  });

  it("exits nothing once called off, also in the moment before the exit", async () => {
    let exited = false;
    let off = false;
    let busy = 3;
    const exit = () => void (exited = true);
    expect(await restartWhenIdle({ busy: () => busy-- > 0, cancelled: () => off, now: () => 0, sleep: async () => void (off = true), exit })).toBe(false);
    off = false;
    expect(await restartWhenIdle({ busy: () => false, cancelled: () => off, now: () => 0, sleep: async () => void (off = true), exit })).toBe(false);
    expect(exited).toBe(false);
  });

  it("gives up after half an hour", async () => {
    let at = 0;
    let exited = false;
    expect(await restartWhenIdle({ busy: () => true, now: () => at, sleep: async () => void (at += 60_000), exit: () => void (exited = true) })).toBe(false);
    expect(at).toBeGreaterThan(30 * 60_000);
    expect(exited).toBe(false);
  });
});

describe("a configuration without CLOT_GITHUB_TOKEN", () => {
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "c", GITHUB_WEBHOOK_SECRET: "w" };
  const file = (clots: object[]) => ({ timeZone: "UTC", image: "i", clots });

  it("loads while no Clot has a repository, and names the key once one does", () => {
    expect(() => loadConfig(file([{ name: "home" }]), env)).not.toThrow();
    expect(() => loadConfig(file([{ name: "home" }, { name: "Test", repoUrl: "https://github.com/o/chess.git" }]), env)).toThrow("CLOT_GITHUB_TOKEN is not set in .env");
    expect(() => loadConfig(file([{ name: "Test", repoUrl: "https://github.com/o/chess.git" }]), { ...env, CLOT_GITHUB_TOKEN: "g" })).not.toThrow();
  });
});

describe("a repository owned by the token's account", () => {
  it("is warned about and can still be used", async () => {
    h.close();
    h = onboardingHarness();
    const own = await h.creator.validate({ name: "Test", repo: "Clots-Dot-Dev/chess" });
    expect(own).toMatchObject({ ok: true, warning: "This token is for clots-dot-dev, who owns this repository. Use a separate account, or Clots will ignore your own pushes and comments." });
    expect(await h.creator.validate({ name: "Test", repo: "o/chess" })).not.toHaveProperty("warning");
    expect(await h.creator.create({ name: "Test", repo: "clots-dot-dev/chess" })).toEqual({ ok: true });
  });
});
