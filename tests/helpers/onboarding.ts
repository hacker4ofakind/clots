import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ClaudeAccountState, OnboardingStatus, SetupCard } from "@clots/ui-api-schemas";
import { ConfigStore } from "../../src/config-store.js";
import { ConversationService } from "../../src/conversation/conversation.js";
import type { MessageRow } from "../../src/conversation/store.js";
import { LiveEnv } from "../../src/live-env.js";
import { OnboardingChat, type OnboardingDeps } from "../../src/onboarding/chat.js";
import { ClotCreator } from "../../src/onboarding/create.js";
import { holdNote } from "../../src/onboarding/holds.js";
import type { ComposioSetup } from "../../src/onboarding/keys.js";
import { PublicAddress, type Detection } from "../../src/public-address.js";
import { Store } from "../../src/store.js";
import { EventBus } from "../../src/ui-api/events.js";

/**
 * An onboarding chat over a real store, conversation, config store and Clot creator, with a fake GitHub and a fake Docker. A build
 * ends when `finishBuilds` is called, so a test can look while it runs.
 */
export function onboardingHarness(o: { clots?: { name: string; repoUrl?: string }[]; env?: Record<string, string>; composio?: Partial<ComposioSetup> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-onboarding-"));
  const configFile = path.join(dir, "clots.config.json");
  const envFile = path.join(dir, ".env");
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "c", GITHUB_WEBHOOK_SECRET: "w", CLOT_GITHUB_TOKEN: "ghp_good", ...o.env };
  fs.writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  fs.writeFileSync(configFile, JSON.stringify({ timeZone: "UTC", image: "clots-clot:dev", clots: o.clots ?? [{ name: "home" }] }, null, 2));
  const store = new Store(":memory:");
  const bus = new EventBus("b");
  const events: { type: string; data: any }[] = [];
  bus.subscribe((e) => events.push({ type: e.type, data: e.data }));
  const conv = new ConversationService({ store, bus, now: () => Date.now(), newId: randomUUID, holdNote: (clot, text) => holdNote(store, clot, text) });
  const liveEnv = new LiveEnv(envFile, {});
  const config = new ConfigStore({ file: configFile, envFile, env: liveEnv });

  /** What GitHub says of a token: the scopes header of a good one, or a status. */
  const github = { down: false, login: "clots-dot-dev", scopes: "repo, workflow" as string | null, calls: [] as string[] };
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const token = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace("Bearer ", "");
    github.calls.push(url);
    if (github.down) throw new Error("getaddrinfo ENOTFOUND api.github.com");
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
    if (!token.startsWith("ghp_good") && !token.startsWith("github_pat_good")) return json(401, { message: "Bad credentials" });
    if (url.endsWith("/user")) return json(200, { login: github.login }, github.scopes === null ? {} : { "x-oauth-scopes": github.scopes });
    if (url.endsWith("/user/repository_invitations")) return json(200, []);
    if (url.includes("/repos/")) return url.includes("private") ? json(404, {}) : json(200, {});
    return json(404, {});
  }) as typeof fetch;

  const builds: { name: string; finish: (error?: Error) => void }[] = [];
  const up = new Set<string>((o.clots ?? [{ name: "home" }]).map((c) => c.name));
  const created: string[] = [];
  let chat: OnboardingChat;
  const creator = new ClotCreator({
    config,
    token: () => liveEnv.get("CLOT_GITHUB_TOKEN") ?? "",
    fetchFn,
    start: (def) =>
      new Promise<void>((resolve, reject) => {
        created.push(def.name);
        builds.push({
          name: def.name,
          finish: (error) => {
            if (error) return reject(error);
            up.add(def.name);
            resolve();
          },
        });
      }),
    emit: (e) => {
      if (e.step === "failed") chat.onClotsChanged();
    },
    onReady: (name) => chat.onClotReady(name),
  });
  /** Ends every build under way, and waits for what follows. */
  const finishBuilds = async (error?: Error) => {
    for (const build of builds.splice(0)) build.finish(error);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  const signedIn = new Set<string>();
  const accounts = { account: async (clot: string): Promise<ClaudeAccountState> => (signedIn.has(clot) ? { state: "signed-in", email: "me@tady.ch" } : { state: "signed-out" }) };
  const kicked: string[] = [];
  const tokens: string[] = [];
  const logins: string[] = [];
  const composio: ComposioSetup = { key: undefined, automatic: false, check: async () => undefined, restart: async () => true, ...o.composio };

  /** What Tailscale gives: an address, or what is missing. */
  const tailscale: { found: Detection } = { found: { url: "https://box.tail.ts.net" } };
  const address = new PublicAddress({ config, detect: async () => tailscale.found, log: () => undefined });

  const deps: OnboardingDeps = {
    store,
    conv,
    config,
    address,
    liveEnv,
    creator,
    accounts,
    clots: () => config.current.clots.map((c) => c.name),
    isUp: (name) => up.has(name),
    kick: (name) => void kicked.push(name),
    emit: (status: OnboardingStatus) => void bus.emit("onboarding.changed", status),
    composio,
    onGithubToken: (login) => {
      tokens.push(liveEnv.get("CLOT_GITHUB_TOKEN") ?? "");
      logins.push(login);
    },
    fetchFn,
    log: () => undefined,
  };
  /** A chat over the same state: the first one, or the one after a restart. */
  const fresh = () => (chat = new OnboardingChat(deps));
  fresh();
  // As the daemon wires it: every change of the Clots, also the one an answer's own save makes.
  config.onChange(["clots"], async () => void (await chat.onClotsChanged()));

  const messages = (clot = "home"): MessageRow[] => store.conversation.list(clot, undefined, 500).reverse();
  const snapshot = () => JSON.parse(store.getState("onboarding:chat") ?? "null");
  /** The message that holds the live card. */
  const card = () => store.conversation.get(chat.status().card!)!;
  const cardData = (id: string) => store.conversation.get(id)!.data as SetupCard | { setup: true; state: string };
  let sent = 0;
  const widgetAnswer = (values: Record<string, string>, over: Partial<{ id: string; messageId: string }> = {}) =>
    chat.answerWidget({ clot: "home", id: over.id ?? `bubble-${(sent += 1)}`, messageId: over.messageId ?? chat.status().card!, block: 0, values, at: Date.now() });
  const answer = (a: Parameters<OnboardingChat["answer"]>[1], messageId = chat.status().card!) => chat.answer(messageId, a);

  /** The project Clot's own sign-in card. */
  const projectSignIn = () => messages().find((m) => (m.data as { secondary?: true } | null)?.secondary === true && m.data!.state === "live");

  /**
   * Through the steps up to a named one, for a Clot signed in on the server's token. Past "composio" the key is skipped; for a
   * project, reaching the import's card also ends the build and answers the project Clot's sign-in, which the card waits for.
   */
  const walk = async (to: "time-zone" | "what-for" | "project" | "composio" | "import" | "inbox", use = "personal") => {
    chat.decide();
    await chat.start();
    await answer({ step: "sign-in", signedIn: false, zone: "Europe/Zurich" });
    if (to === "time-zone") return;
    await widgetAnswer({ choice: "right" });
    if (to === "what-for") return;
    await widgetAnswer({ use });
    if (to === "project") return;
    if (use.includes("projects")) await answer({ step: "project", name: "Test", repo: "o/chess" });
    if (to === "composio") return;
    if (chat.status().step === "composio") await answer({ step: "composio", skip: true });
    if (use.includes("projects")) {
      await finishBuilds();
      await answer({ step: "sign-in", signedIn: false }, projectSignIn()!.id);
    }
    if (to === "import") return;
    await answer({ step: "import", services: [], skipped: true });
  };

  return {
    dir,
    store,
    bus,
    events,
    conv,
    config,
    liveEnv,
    creator,
    github,
    signedIn,
    kicked,
    tokens,
    logins,
    created,
    up,
    composio,
    tailscale,
    deps,
    fresh,
    chat: () => chat,
    messages,
    snapshot,
    card,
    cardData,
    widgetAnswer,
    answer,
    walk,
    projectSignIn,
    finishBuilds,
    envText: () => fs.readFileSync(envFile, "utf8"),
    configJson: () => JSON.parse(fs.readFileSync(configFile, "utf8")),
    close: () => {
      config.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
export type OnboardingHarness = ReturnType<typeof onboardingHarness>;
