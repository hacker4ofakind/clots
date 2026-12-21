import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MemoryFolders } from "../../src/agent/memory-folder.js";
import { ConfigStore } from "../../src/config-store.js";
import { LiveEnv } from "../../src/live-env.js";
import { SkillStore } from "../../src/browser/teach/skills.js";
import { Composio } from "../../src/composio/component.js";
import { excludedRules } from "../../src/improvements/guidance.js";
import { createSetup, type Setup } from "../../src/improvements/setup.js";
import type { SetupArgs } from "../../src/improvements/setup-tools.js";
import { submissionOfSetup } from "../../src/improvements/setup-tools.js";
import { sourcesApplier } from "../../src/integrations/apply.js";
import { PermissionEdits } from "../../src/permissions/edits.js";
import { PermissionRules } from "../../src/permissions/rules.js";
import { Store } from "../../src/store.js";
import { FakeComposioApi } from "../fake-composio.js";
import { FakeFolders } from "./folders.js";
import { harness } from "./improvements.js";
import { makeConfigStore } from "./integrations.js";

/**
 * The setup parts of the daemon over real stores, a real configuration file and the real Composio component, with a scripted
 * provider and memory folders held here or in containers.
 */

export const CLOTS = ["home", "graphite"];
export const PLUGIN = fileURLToPath(new URL("../../plugin", import.meta.url));

export const skill = (name: string, body: string, description = "what it is for") => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

export interface SetupOptions<F extends MemoryFolders> {
  folders?: F;
  /** The database file; in memory by default. */
  db?: string;
  /** A folder that outlives a "restart": configuration, skills and the shipped plugin. */
  dir?: ReturnType<typeof makeDirs>;
  imported?: { path: string; text: string }[];
  accounts?: unknown[];
  permissions?: unknown[];
  api?: FakeComposioApi;
  clots?: string[];
  /** The daemon's own secrets that no text may hold; one value by default. */
  secrets?: () => string[];
}

export function makeDirs(o: { accounts?: unknown[]; permissions?: unknown[]; clots?: string[] } = {}) {
  const made = makeConfigStore({
    env: "ACME_KEY=acme-secret\n",
    extra: {
      clots: (o.clots ?? CLOTS).map((name) => ({ name, repoUrl: `https://github.com/o/${name}.git` })),
      ...(o.accounts ? { sources: { composio: o.accounts } } : {}),
      ...(o.permissions ? { permissions: o.permissions } : {}),
    },
  });
  made.config.close();
  const skills = fs.mkdtempSync(path.join(os.tmpdir(), "clots-skills-"));
  const plugin = fs.mkdtempSync(path.join(os.tmpdir(), "clots-plugin-"));
  fs.cpSync(PLUGIN, plugin, { recursive: true });
  return { ...made, skills, plugin };
}

export const acme = (triggers: unknown[] = [{ slug: "ACME_THING_CREATED", config: {} }], over: Record<string, unknown> = {}) => ({ toolkit: "acme", account: "main", clot: "graphite", apiKey: "ACME_KEY", triggers, ...over });

export function scriptedProvider(): FakeComposioApi {
  const api = new FakeComposioApi();
  api.meta.set("acme", { slug: "acme", name: "Acme", managed: [], schemes: [{ scheme: "API_KEY", required: ["generic_api_key"], optional: [], creationRequired: [], fields: [{ name: "generic_api_key", label: "API key", secret: true }] }] });
  const object = (properties: Record<string, unknown> = {}) => ({ type: "object", properties, required: [] });
  api.triggerTypes.set("acme", [
    { slug: "ACME_THING_CREATED", type: "webhook", name: "Thing created", config: object() },
    { slug: "ACME_OTHER_DONE", type: "webhook", name: "Other done", config: object() },
    { slug: "ACME_POLL_A", type: "poll", name: "Polled A", config: object() },
    { slug: "ACME_POLL_B", type: "poll", name: "Polled B", config: object() },
  ]);
  return api;
}

/** The setup side alone, for a harness that brings its own Clots, asks and memory. */
export function setupEnv<F extends MemoryFolders = FakeFolders>(o: SetupOptions<F> = {}) {
  const clots = o.clots ?? CLOTS;
  const dirs = o.dir ?? makeDirs({ accounts: o.accounts, permissions: o.permissions, clots });
  // A new store over the same file, as a restarted daemon reads it.
  const config = new ConfigStore({ file: dirs.file, envFile: dirs.envFile, env: new LiveEnv(dirs.envFile, {}) });
  const imported = o.imported ?? [];
  let records: Store | undefined;
  const rules = new PermissionRules(() => config.current.permissions, (clot) => (records ? excludedRules(records.setup, clot) : new Map()));
  const skills = new SkillStore(dirs.skills);
  const pushes: (string[] | "all")[] = [];
  const state = { pushFails: 0 };
  const api = o.api ?? scriptedProvider();
  const told: string[] = [];
  const writes: unknown[] = [];
  const watches: { name: string; every: number; file: string }[] = [];
  const shadowed = new Set<string>();
  const clock = { now: Date.now() };
  let setup!: Setup;
  let edits!: PermissionEdits;
  let composio!: Composio;

  const make: NonNullable<Parameters<typeof harness<F>>[4]> = (parts) => {
    const { store } = parts;
    records = store;
    edits = new PermissionEdits({ config, store });
    composio = new Composio({
      api,
      store,
      accounts: config.current.sources.composio,
      publicUrl: "https://box.example.ts.net",
      tell: async (_a, text) => void told.push(text),
      tellFirst: async (text) => void told.push(text),
      now: () => Date.now(),
      schedule: () => () => undefined,
      supervisor: { start: (job: { run: () => Promise<unknown> }) => (void job.run().catch(() => undefined), () => undefined) } as never,
      log: () => undefined,
    });
    config.onChange(["sources"], sourcesApplier({ composio, skipped: () => [], restartNeeded: new Set(), emailLive: true }));
    config.onChange(["permissions"], () => undefined);
    setup = createSetup({
      store,
      folders: parts.folders,
      locks: parts.locks,
      memory: parts.memory,
      clots: parts.clots,
      rules,
      permissionList: () => config.current.permissions,
      edits,
      push: async (which) => {
        pushes.push(which);
        return state.pushFails;
      },
      skills,
      plugin: dirs.plugin,
      imported: () => imported,
      subscriptions: {
        config: () => config.current,
        configStore: config,
        composio: () => composio,
        recipes: {
          watches: () => watches.map((w) => ({ name: w.name, every: w.every, recipe: { name: w.name, every: w.every }, file: w.file })),
          webhooks: () => [],
          shadowed: (name: string) => shadowed.has(name),
          writer: {
            apply: (_clot: string, _scope: string, edit: { op: string; name?: string; recipe?: { every: number; name: string } }) => {
              writes.push(edit);
              const at = watches.findIndex((w) => w.name === (edit.name ?? edit.recipe?.name));
              if (edit.op === "remove_watch") watches.splice(at, 1);
              else watches[at] = { ...watches[at]!, every: edit.recipe!.every };
              return { ok: true, file: "x", summary: "x" };
            },
          } as never,
        },
        firstClot: () => parts.clots[0],
        log: () => undefined,
      },
      now: () => clock.now,
      ...(o.secrets ? { secrets: o.secrets } : {}),
    });
    return setup.support;
  };
  return {
    dirs,
    config,
    rules,
    skills,
    pushes,
    state,
    api,
    told,
    writes,
    watches,
    shadowed,
    imported,
    clock,
    clots,
    make,
    get setup() {
      return setup;
    },
    get edits() {
      return edits;
    },
    get composio() {
      return composio;
    },
  };
}

export function setupHarness<F extends MemoryFolders = FakeFolders>(o: SetupOptions<F> = {}) {
  const env = setupEnv(o);
  const store = new Store(o.db ?? ":memory:");
  let folders!: F;
  const h = harness<F>(store, (o.folders ?? new FakeFolders()) as F, env.clock, env.clots, (parts) => {
    folders = parts.folders;
    return env.make(parts);
  }, o.secrets);
  const { setup, composio } = env;

  /** Proposes a setup change from the owner's own words, as the tool does. */
  const propose = async (clot: string, intent: unknown, over: Partial<SetupArgs> = {}) => {
    const result = await h.service.submitSetup(
      clot,
      submissionOfSetup({
        topic: "quote-prep",
        title: "Prepare the quote",
        reason: "You asked twice.",
        evidence: over.evidence ?? [h.owner(clot, "Prepare the quote like this."), h.owner(clot, "Again, that is how quotes are prepared.")],
        evidence_summary: "Asked twice.",
        recommend: "this_clot",
        why_scope: "It is about this Clot's work.",
        intent,
        ...over,
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    return result;
  };
  /** Brings an account up, as its job does at the daemon's start, and reads the catalog. */
  const connect = async () => {
    for (const a of composio.accounts()) await composio.reconcileAccount(a);
    await setup.subscriptions.refresh();
  };
  const proposal = (id: number) => store.improvements.latest(id)!;
  const latestCard = (clot = "home") => h.cards(clot).at(-1)!;
  return { ...h, dirs: env.dirs, config: env.config, rules: env.rules, edits: env.edits, skills: env.skills, composio, api: env.api, setup, folders, pushes: env.pushes, state: env.state, writes: env.writes, watches: env.watches, shadowed: env.shadowed, told: env.told, imported: env.imported, propose, connect, proposal, latestCard };
}

export type SetupHarness = ReturnType<typeof setupHarness>;

export const refOf = (result: unknown) => (result as { ref: { id: number; revision: number } }).ref;
export const refusalOf = (result: unknown) => (result as { refused?: string }).refused ?? "";
