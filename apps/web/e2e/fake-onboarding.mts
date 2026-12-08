/**
 * The setup chat for the end-to-end tests: the real OnboardingChat and routes over the fake daemon's store and Clot creator, with
 * a fake GitHub and a fake Composio. A token that starts with `ghp_good` works (with the repo and workflow scopes) and any other is
 * refused; a Composio key that starts with `ak_` is taken. The fake daemon starts with setup done, so other specs see no locks;
 * the test's controls (fake-daemon.mts) begin it on emptied chats, restart it and end it: POST /onboarding/fresh {token?, composio?},
 * /onboarding/restart, /onboarding/end.
 */
import fs from "node:fs";
import type { ClaudeAccountState } from "@clots/ui-api-schemas";
import type { ConfigStore } from "@clots/daemon/config-store.js";
import type { ConversationService } from "@clots/daemon/conversation/conversation.js";
import type { LiveEnv } from "@clots/daemon/live-env.js";
import { OnboardingChat } from "@clots/daemon/onboarding/chat.js";
import type { ClotCreator } from "@clots/daemon/onboarding/create.js";
import type { ComposioSetup } from "@clots/daemon/onboarding/keys.js";
import { writeDone } from "@clots/daemon/onboarding/snapshot.js";
import { PublicAddress } from "@clots/daemon/public-address.js";
import type { Store } from "@clots/daemon/store.js";
import type { EventBus } from "@clots/daemon/ui-api/events.js";

const REFUSED = "Composio didn't accept this key.";

/** An address reaches the fake daemon unless its name says it does not. */
export const reaches = async (address: string): Promise<boolean> => !address.includes("unreachable");

const github = (async (_url: string | URL | Request, init?: RequestInit) => {
  const token = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace("Bearer ", "");
  const good = token.startsWith("ghp_good");
  return new Response(JSON.stringify(good ? { login: "clots-dot-dev" } : { message: "Bad credentials" }), { status: good ? 200 : 401, headers: good ? { "x-oauth-scopes": "repo, workflow" } : {} });
}) as typeof fetch;

export function registerFakeOnboarding(d: {
  store: Store;
  conv: ConversationService;
  bus: EventBus;
  config: ConfigStore;
  liveEnv: LiveEnv;
  /** The creator is made after this: asked only once a test runs. */
  creator: () => ClotCreator;
  account: () => ClaudeAccountState;
  clots: () => string[];
  isUp: (clot: string) => boolean;
  kick: (clot: string) => void;
  files: { config: string; env: string };
  /** Puts the fake daemon back as it started: its Clots, builds and sign-ins. */
  reset: () => void;
}) {
  // Tailscale, as a test sets it: an address Funnel serves, or Funnel off.
  const funnel: { url?: string } = {};
  const address = new PublicAddress({ config: d.config, detect: async () => (funnel.url === undefined ? { problem: "funnel-off" } : { url: funnel.url }), reaches, log: () => undefined });
  const composio: ComposioSetup = { key: undefined, automatic: false, check: async (key) => (key.startsWith("ak_") ? undefined : REFUSED), restart: async () => true };
  const chat = new OnboardingChat({
    store: d.store,
    conv: d.conv,
    config: d.config,
    address,
    liveEnv: d.liveEnv,
    creator: { create: (o) => d.creator().create(o), isBuilding: (name) => d.creator().isBuilding(name) },
    account: { state: d.account },
    clots: d.clots,
    isUp: d.isUp,
    kick: d.kick,
    emit: (status) => void d.bus.emit("onboarding.changed", status),
    composio,
    onGithubToken: () => undefined,
    fetchFn: github,
  });
  writeDone(d.store);

  const original = { config: fs.readFileSync(d.files.config, "utf8"), env: fs.readFileSync(d.files.env, "utf8") };

  /** Every chat emptied and everything the setup chat or a test left behind gone. */
  const clean = async () => {
    // Anything still under way finishes first.
    await chat.skip();
    d.reset();
    fs.writeFileSync(d.files.env, original.env);
    fs.writeFileSync(d.files.config, original.config);
    await d.config.reload();
    d.liveEnv.reload();
    // Every chat, those of Clots a test made or deleted too: one message left anywhere and setup would not begin. Straight from the
    // database, which nothing outside a test has a reason to do.
    (d.store as unknown as { db: { exec(sql: string): void } }).db.exec("DELETE FROM messages; DELETE FROM message_images; DELETE FROM widget_blocks; DELETE FROM widget_submissions");
    for (const clot of d.clots()) {
      d.store.clearNotes(clot);
      d.store.clearInbox(clot);
    }
    d.store.deleteState("onboarding:chat");
    d.store.deleteState("onboarding:done");
    composio.key = undefined;
    funnel.url = undefined;
  };

  return {
    chat,
    address,
    /** Turns the fake Funnel on, serving `url`. */
    funnel(url: string) {
      funnel.url = url;
    },
    /** A fresh install: setup begins. `token`: the GitHub token there works. `composio`: Composio is already wired. */
    async fresh(o: { token?: boolean; composio?: boolean; noAddress?: boolean } = {}) {
      await clean();
      // As on a server that has no public address yet.
      if (o.noAddress) await d.config.save({ publicUrl: undefined });
      if (o.token) d.config.setOnboardingKey("CLOT_GITHUB_TOKEN", "ghp_good");
      composio.key = o.composio === true ? "ak_wired" : undefined;
      chat.decide();
      await chat.start();
    },
    /** What a daemon restart does to the chat: the same state, the live card posted again. */
    async restart() {
      chat.decide();
      await chat.start();
    },
    /** Back to setup done, for the other specs. */
    async end() {
      await clean();
      writeDone(d.store);
    },
  };
}
