/**
 * Setup maintenance for the fake daemon: the real destinations, planner, journal and cards over the fake memory, a temporary
 * configuration and skill store, the shipped plugin and a scripted provider. Each checklist state is set up by one control and
 * stays until the next, so that it can be looked at in any browser.
 *
 * Controls (POST, JSON, on the fake daemon's control port):
 *   /setup/scenario {"name":"MV-01"}   empties everything and sets one case up (MV-01 to MV-05)
 *   /setup/replay {}                   gives the first card's first answer again, as a stale click would
 *   /setup/replay-evidence {}          proposes the same change again from the same words
 *   /setup/fail-activation {}          the account is connected anew while a subscription waits, and it is looked at again
 *   /setup/disconnected {}             the Clot is asked for a service that is not signed in, and one the daemon sets up
 *   /setup/state {}                    proposals, what each store holds and the provider's calls
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SkillStore } from "@clots/daemon/browser/teach/skills.js";
import { SHARED_LAYER } from "@clots/daemon/improvements/resources.js";
import type { ConfinedTools } from "@clots/daemon/audit/tools.js";
import type { Clot } from "@clots/daemon/clot.js";
import { Composio } from "@clots/daemon/composio/component.js";
import { ConfigStore } from "@clots/daemon/config-store.js";
import type { ConversationService } from "@clots/daemon/conversation/conversation.js";
import { excludedRules } from "@clots/daemon/improvements/guidance.js";
import { createSetup, type Setup } from "@clots/daemon/improvements/setup.js";
import { submissionOfSetup, type SetupArgs } from "@clots/daemon/improvements/setup-tools.js";
import { sourcesApplier } from "@clots/daemon/integrations/apply.js";
import { LiveEnv } from "@clots/daemon/live-env.js";
import { PermissionEdits } from "@clots/daemon/permissions/edits.js";
import { PermissionRules } from "@clots/daemon/permissions/rules.js";
import type { Store } from "@clots/daemon/store.js";
import { FakeComposioApi } from "../../daemon/tests/fake-composio.js";
import type { createFakeAudit } from "./fake-audit.mts";
import type { createFakeMemory } from "./fake-memory.mts";

const PLUGIN = fileURLToPath(new URL("../../daemon/plugin", import.meta.url));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const skillMd = (name: string, body: string) => `---\nname: ${name}\ndescription: how quotes are prepared\n---\n\n${body}\n`;
/** Long enough to have to wrap on a phone, with markup that must stay words. */
const LONG_PATH = "references/how-to-prepare-a-quote-for-a-client-with-a-standing-freight-exception-and-two-delivery-addresses.md";

export function createFakeSetup(d: { store: Store; conv: ConversationService; names: string[]; memory: ReturnType<typeof createFakeMemory>; audit: () => ReturnType<typeof createFakeAudit>; clots: () => Map<string, Clot> }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-fake-setup-"));
  const file = path.join(dir, "clots.config.json");
  const envFile = path.join(dir, ".env");
  const BASE = {
    timeZone: "UTC",
    image: "i",
    ui: { owner: "me" },
    publicUrl: "https://box.example.ts.net",
    clots: d.names.map((name) => ({ name, repoUrl: `https://github.com/o/${name}.git` })),
    sources: {
      composio: [
        { toolkit: "acme", account: "main", clot: "home", apiKey: "ACME_KEY", triggers: [] },
        { toolkit: "acme", account: "other", clot: "home", apiKey: "OTHER_KEY", triggers: [] },
        { toolkit: "googlecalendar", account: "work", clot: "home" },
      ],
    },
  };
  fs.writeFileSync(envFile, "CLAUDE_CODE_OAUTH_TOKEN=c\nCLOT_GITHUB_TOKEN=g\nGITHUB_WEBHOOK_SECRET=w\nCOMPOSIO_API_KEY=k\nACME_KEY=a\nOTHER_KEY=b\n");
  fs.writeFileSync(file, JSON.stringify(BASE));
  const config = new ConfigStore({ file, envFile, env: new LiveEnv(envFile, {}) });
  const rules = new PermissionRules(() => config.current.permissions, (clot) => excludedRules(d.store.setup, clot));
  const skillsDir = path.join(dir, "skills");
  const skills = new SkillStore(skillsDir);
  let api = new FakeComposioApi();
  let composio: Composio;
  let setup: Setup;
  /** The evidence of the last proposal made, to give again. */
  let last: SetupArgs | undefined;

  const scripted = () => {
    const fake = new FakeComposioApi();
    fake.meta.set("acme", { slug: "acme", name: "Acme", managed: [], schemes: [{ scheme: "API_KEY", required: ["generic_api_key"], optional: [], creationRequired: [], fields: [{ name: "generic_api_key", label: "API key", secret: true }] }] });
    fake.triggerTypes.set("acme", [{ slug: "ACME_QUOTE_REQUESTED", type: "webhook", name: "Quote requested", config: { type: "object", properties: {}, required: [] } }]);
    return fake;
  };

  function make() {
    api = scripted();
    composio = new Composio({
      api,
      store: d.store,
      accounts: config.current.sources.composio,
      publicUrl: "https://box.example.ts.net",
      tell: async () => undefined,
      tellFirst: async () => undefined,
      now: () => Date.now(),
      schedule: () => () => undefined,
      supervisor: { start: (job: { run: () => Promise<unknown> }) => (void job.run().catch(() => undefined), () => undefined) } as never,
      log: () => undefined,
    });
    setup = createSetup({
      store: d.store,
      folders: d.memory.folders,
      locks: d.memory.locks,
      memory: d.memory.memory,
      clots: d.names,
      rules,
      permissionList: () => config.current.permissions,
      edits: new PermissionEdits({ config, store: d.store }),
      push: async () => 0,
      skills,
      plugin: PLUGIN,
      imported: () => [],
      subscriptions: {
        config: () => config.current,
        configStore: config,
        composio: () => composio,
        recipes: { watches: () => [], webhooks: () => [], writer: { apply: () => ({ ok: true, file: "x", summary: "x" }) } as never },
        firstClot: () => d.names[0],
        log: () => undefined,
      },
    });
    return setup;
  }
  make();
  config.onChange(["sources"], sourcesApplier({ composio: { setAccounts: (...args) => composio.setAccounts(...args) }, skipped: () => [], restartNeeded: new Set(), emailLive: true }));

  async function reset(): Promise<void> {
    const db = (d.store as unknown as { db: { exec(sql: string): void } }).db;
    db.exec("DELETE FROM improvement_steps; DELETE FROM improvement_claims; DELETE FROM setup_guidance; DELETE FROM setup_overlays; DELETE FROM setup_extensions; DELETE FROM setup_reads; DELETE FROM setup_observations; DELETE FROM composio_accounts; DELETE FROM composio_triggers; DELETE FROM state WHERE key LIKE 'composio.%' OR key LIKE 'subscription:%' OR key LIKE 'setup:%'");
    fs.rmSync(skillsDir, { recursive: true, force: true });
    await config.save({ sources: BASE.sources });
    make();
    last = undefined;
  }

  const owner = async (text: string): Promise<string> => {
    await d.memory.control("/improve/type", { clot: "home", text }, d.clots());
    for (let i = 0; i < 100 && (d.clots().get("home")!.isBusy() || d.store.pendingRows("home").length > 0); i += 1) await wait(50);
    await wait(100);
    return d.store.conversation.fromSeq("home", 0).filter((m) => m.kind === "user" && m.text === text).at(-1)!.id;
  };

  const args = (topic: string, title: string, evidence: string[], intent: unknown, over: Partial<SetupArgs> = {}): SetupArgs => ({
    topic,
    title,
    reason: "You asked for this twice.",
    evidence,
    evidence_summary: "Asked twice in chat.",
    recommend: "this_clot",
    why_scope: "It is about this Clot's own work.",
    intent,
    ...over,
  });

  const propose = async (a: SetupArgs) => {
    last = a;
    const result = await d.memory.service().submitSetup("home", submissionOfSetup(a));
    if ("refused" in result) await d.conv.post("home", result.refused, { kind: "clot" });
    return result;
  };

  /** A skill with a reference and a script, both sides of a move. */
  const quoteSkill = (body: string) => ({
    "SKILL.md": skillMd("quotes", `${body}\n\nSee [the example](references/example.md) and [the exception](${LONG_PATH}).`),
    "references/example.md": "Quote **freight** on its own line.\n\n<img src=x onerror=alert(1)> stays words.\n",
    [LONG_PATH]: "Keep the client exception.\n",
    "scripts/total.sh": "#!/bin/sh\necho '<script>alert(1)</script>'\n",
  });

  const EXTENSION = { op: "save", to: { family: "extension", id: "browser" }, content: { sections: [{ heading: "Suppliers", mode: "add", text: "Check freight before pricing, as `references/sites.md` says." }], files: { "references/sites.md": "The supplier list.\n" } } };

  /** A closing session whose review proposes a setup change, held in its decision window. */
  async function closing(a: (evidence: string[]) => SetupArgs, revise?: (tools: ConfinedTools, id: number) => Promise<string>): Promise<void> {
    await owner("Prepare the quote with freight on its own line.");
    await d.audit().script({
      audit: async (tools) => {
        const evidence = d.store.conversation.fromSeq("home", 0).filter((m) => m.kind === "user" && m.text !== "/close").map((m) => m.id);
        last = a(evidence.slice(-5));
        await tools.setupPropose!(last);
      },
      discuss: revise,
    });
    await owner("Again, freight goes on its own line.");
    await d.memory.control("/improve/type", { clot: "home", text: "/close" }, d.clots());
    for (let i = 0; i < 100 && d.store.openAsks("home").length === 0; i += 1) await wait(50);
  }

  async function scenario(name: string, empty: () => Promise<unknown>): Promise<boolean> {
    if (!["MV-01", "MV-02", "MV-03", "MV-04", "MV-05"].includes(name)) return false;
    await d.audit().fresh(async () => {
      await empty();
      await reset();
    });
    if (name === "MV-01") {
      const first = await owner("Use metric units.");
      const second = await owner("Again, please use metric units, not feet.");
      await propose(args("metric-units", "Use metric units", [first, second], { op: "save", to: { family: "guidance", id: "metric-units" }, content: { title: "Units", text: "Use **metric** units in quotes, written as `m` and `kg`." } }));
    } else if (name === "MV-02") {
      await closing(
        (evidence) => args("quote-skill", "Prepare quotes as a skill", evidence, { op: "save", to: { family: "skill", id: "quotes" }, content: { files: quoteSkill("Prepare the quote.") } }, { recommend: "all_clots", why_scope: "Every Clot writes quotes." }),
        async (tools, id) => {
          await tools.setupRevise!({ ...last!, proposal: id, evidence: [], reason: "You asked to keep the client exception.", intent: { op: "save", to: { family: "skill", id: "quotes" }, content: { files: quoteSkill("Prepare the quote. Keep the client exception.") } } });
          return "I kept the client exception, on a new card.";
        },
      );
    } else if (name === "MV-03") {
      d.store.setup.setGuidance("g:prepare-the-quote", SHARED_LAYER, { title: "Prepare the quote", text: "Prepare the quote with freight on its own line, except for the client who asks for one total.", paths: [] });
      const first = await owner("The quote steps are too long for your rules.");
      const second = await owner("Make preparing a quote a skill, with the client exception.");
      await propose(args("quote-move", "Prepare the quote", [first, second], { op: "move", from: { family: "guidance", id: "g:prepare-the-quote" }, to: { family: "skill", id: "quotes" }, content: { files: quoteSkill("Prepare the quote with freight on its own line, except for the client who asks for one total.") } }));
    } else if (name === "MV-04") {
      for (const a of composio.accounts()) if (a.account === "main") await composio.reconcileAccount(a);
      await setup.subscriptions.refresh();
      // The provider does not take the trigger yet, so the approval waits.
      api.upsertTrigger = async () => {
        throw new Error("not yet");
      };
      const first = await owner("Tell me when a quote is requested.");
      const second = await owner("I missed a quote request again.");
      await propose(args("quote-requests", "Hear of quote requests", [first, second], { op: "save", to: { family: "subscription", id: "composio:acme:main:ACME_QUOTE_REQUESTED" }, content: {} }));
    } else {
      await closing((evidence) => args("browser-freight", "Check freight while browsing suppliers", evidence, EXTENSION));
    }
    return true;
  }

  async function control(route: string, data: { name?: string }, empty: () => Promise<unknown>): Promise<unknown> {
    if (route === "/setup/scenario") return (await scenario(data.name ?? "", empty)) ? { ok: true } : { error: "no such scenario" };
    // A shared rule with one Clot left out of it: { name: the rule }. The rule is seen in Settings until the next reset.
    if (route === "/setup/exclude") {
      d.store.setup.setOverlay("home", "permission", data.name!, { mode: "hide", base: "ask", value: null });
      return { ok: true };
    }
    if (route === "/setup/reset") {
      await reset();
      return { ok: true };
    }
    if (route === "/setup/replay") return d.memory.service().decide({ id: 1, revision: 1 }, { action: "apply", scope: "all" });
    if (route === "/setup/replay-evidence") return last ? d.memory.service().submitSetup("home", submissionOfSetup(last)) : { error: "nothing was proposed" };
    if (route === "/setup/fail-activation") {
      const user = "acme:main";
      d.store.composio.setAccount(user, { connectionId: "connected-anew" });
      await d.memory.service().resume();
      await d.memory.service().repair();
      return { ok: true };
    }
    if (route === "/setup/disconnected") {
      const before = d.store.openAsks("home").length;
      await owner("Also tell me about quotes from the other account, and change the calendar trigger.");
      await propose(args("other-account", "Hear of the other account's requests", [await owner("The other account too, please.")], { op: "save", to: { family: "subscription", id: "composio:acme:other:ACME_QUOTE_REQUESTED" }, content: {} }));
      await propose(args("calendar", "Change the calendar's events", [await owner("And the calendar.")], { op: "save", to: { family: "subscription", id: "composio:googlecalendar:work:GOOGLECALENDAR_GOOGLE_CALENDAR_EVENT_CREATED_TRIGGER" }, content: {} }));
      return { cardsAdded: d.store.openAsks("home").length - before };
    }
    if (route === "/setup/state")
      return {
        proposals: d.store.improvements.recent("home", 20).map(({ id, revision, topic, decision, effect, chosen, failure }) => ({ id, revision, topic, decision, effect, chosen, failure })),
        cards: d.store.openAsks("home").length,
        guidance: d.store.setup.guidance(),
        overlays: d.store.setup.overlays("guidance"),
        extensions: d.store.setup.extensions(),
        skills: skills.scopes().flatMap((scope) => skills.list(scope).map((s) => `${scope}/${s.name}`)),
        provider: api.calls,
      };
    return undefined;
  }

  return { control, support: () => setup.support, inspector: () => setup.inspector, inPlace: (plan: Parameters<Setup["inPlace"]>[0]) => setup.inPlace(plan) };
}
