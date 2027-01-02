/**
 * The daemon for the end-to-end tests: the real UI API, conversation store, asks and Clot, with a fake session runner, a fake
 * mailer and no Docker. Run with `node --import tsx web/e2e/fake-daemon.mts`. A second small server (port + 1) lets a test open
 * asks and stop the daemon: POST /ask {kind}, POST /say {text}.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Asks, type AskKind } from "@clots/daemon/asks.js";
import { emailKind, askEmail } from "@clots/daemon/asks/email.js";
import { choiceKind, askChoice } from "@clots/daemon/asks/choice.js";
import { mergeKind } from "@clots/daemon/asks/merge.js";
import { configKind } from "@clots/daemon/asks/config.js";
import { permissionKind } from "@clots/daemon/asks/permission.js";
import { toolKind } from "@clots/daemon/asks/tool.js";
import { PermissionEdits } from "@clots/daemon/permissions/edits.js";
import { PermissionRules } from "@clots/daemon/permissions/rules.js";
import { registerPermissionRoutes } from "@clots/daemon/ui-api/routes/permissions.js";
import { excludedRules } from "@clots/daemon/improvements/guidance.js";
import { Clot } from "@clots/daemon/clot.js";
import { handOver, reportHandoff } from "@clots/daemon/hand-over.js";
import { createChecker } from "@clots/daemon/claritee/check.js";
import { inlineLint } from "@clots/daemon/claritee/lint-pool.js";
import { ImgProxy } from "@clots/daemon/clapboards/img-proxy.js";
import { ClapboardService, type ClapFs } from "@clots/daemon/clapboards/tools.js";
import { registerClapboardRoutes } from "@clots/daemon/ui-api/routes/clapboards.js";
import { registerFileRoutes } from "@clots/daemon/ui-api/routes/files.js";
import { snapshotFile } from "@clots/daemon/files/snapshot.js";
import { ConversationService } from "@clots/daemon/conversation/conversation.js";
import { Store } from "@clots/daemon/store.js";
import type { AgentRunner, RewindResult, TurnHandle, TurnRequest } from "@clots/daemon/agent/runner.js";
import { EventBus } from "@clots/daemon/ui-api/events.js";
import { closingOf, registerClotRoutes } from "@clots/daemon/ui-api/routes/clots.js";
import { registerPrefsRoutes } from "@clots/daemon/ui-api/routes/prefs.js";
import { registerWorkerRoutes } from "@clots/daemon/ui-api/routes/workers.js";
import { registerPushRoutes } from "@clots/daemon/ui-api/routes/push.js";
import { registerClotAdminRoutes } from "@clots/daemon/ui-api/routes/clots-admin.js";
import { registerGithubSuggestRoutes } from "@clots/daemon/ui-api/routes/github-suggest.js";
import { ClotCreator, noRepoReadyText, onboardingMessage, type HeldTools } from "@clots/daemon/onboarding/create.js";
import { IconStore } from "@clots/daemon/onboarding/icons.js";
import { registerSettingsRoutes } from "@clots/daemon/ui-api/routes/settings.js";
import { registerFakeIntegrations } from "./fake-integrations.mts";
import { createFakeAudit } from "./fake-audit.mts";
import { createFakeMemory } from "./fake-memory.mts";
import { createFakeProject } from "./fake-project.mts";
import { createFakeSetup } from "./fake-setup.mts";
import { registerFakeChatGpt } from "./fake-chatgpt.mts";
import { registerFakeClaudeLogin } from "./fake-claude-login.mts";
import { registerFakeImport } from "./fake-import.mts";
import { reaches, registerFakeOnboarding } from "./fake-onboarding.mts";
import { holdNote } from "@clots/daemon/onboarding/holds.js";
import { registerOnboardingRoutes } from "@clots/daemon/ui-api/routes/onboarding.js";
import { registerPublicAddressRoutes } from "@clots/daemon/ui-api/routes/public-address.js";
import { ConfigStore } from "@clots/daemon/config-store.js";
import { LiveEnv } from "@clots/daemon/live-env.js";
import { Push } from "@clots/daemon/push.js";
import { ApiError, ApiResult, RawResult, UiApi, type ApiRequest } from "@clots/daemon/ui-api/server.js";
import type { Config } from "@clots/daemon/config.js";

const PORT = Number(process.env.FAKE_DAEMON_PORT ?? 8791);
const SECRET = process.env.CLOTS_UI_SECRET ?? "e2e-secret";
const HOST = process.env.CLOTS_UI_DEV_HOST ?? "localhost";
const NAMES = ["home", "Truecast", "Encryptify"];

const store = new Store(":memory:");
const bus = new EventBus();
const conv = new ConversationService({ store, bus, now: () => Date.now(), newId: randomUUID, check: createChecker(inlineLint), holdNote: (clot, text) => holdNote(store, clot, text) });
const sent: string[] = [];
const emailAccount = { account: "tady", shared: true, address: "me@tady.ch", addresses: [], password: "p", imap: { host: "i", port: 993 }, smtp: { host: "s", port: 465 }, mailboxes: ["INBOX"], tellAddress: true };
const email = emailKind({ store, accounts: () => [emailAccount as never], send: async (_a, mail) => (sent.push(mail.text), { ok: true }) });
const choice = choiceKind();
/** The choices the tests open: one radio question, or three questions with a checkbox one among them. */
const ONE_QUESTION = {
  questions: [
    {
      question: "Which test runner?",
      options: [
        { punchline: "Keep Vitest for the new tests.", description: "The daemon and the web app already run on it, so the new tests share its config and CI job." },
        { punchline: "Move the new tests to Jest.", description: "Its snapshot tooling is more familiar to outside contributors, at the cost of a second runner in CI." },
        { punchline: "Ask the maintainers first." },
      ],
    },
  ],
};
const SEVERAL_QUESTIONS = {
  questions: [
    ONE_QUESTION.questions[0]!,
    {
      question: "Which checks should run before the pull request?",
      multiSelect: true,
      options: [
        { punchline: "Unit tests.", pick: true },
        { punchline: "Typecheck.", pick: true },
        { punchline: "End-to-end tests.", description: "They take about eight minutes locally." },
        { punchline: "A manual check in the browser." },
      ],
    },
    { question: "Where should the report go?", options: [{ punchline: "In this chat." }, { punchline: "As a comment on the issue." }] },
  ],
};
// An intervention's card as the real kind draws it (instruction, site, Open browser); the live view's own state is the test's to set.
const intervention: AskKind<{ instruction: string }> = {
  kind: "intervention",
  answers: ["allow", "block"],
  view: (clot, p) => ({ heading: `${clot} needs you in the browser`, shortHeading: "Needs you in the browser", rows: [{ label: "Site", value: "accounts.example.com" }], body: p.instruction, bodyProse: true, labels: { allow: "Done", block: "Not now" }, openBrowser: true }),
  texts: { filed: "Asked.", already: "Already open.", full: () => "Already open.", notAsked: () => "Not asked." },
  onAnswer: async (_ask, _answer, io) => void (await io.close("approved", null, "Done in the browser.")),
  onDeadline: async (_ask, io) => void (await io.close("timed_out", null, "The user was not available.")),
};
const configAsk = configKind({ apply: async () => ({ ok: true, text: "It is applied." }) });
// The permission rules' two cards. Their edits go to the fake's own configuration file, made below.
const permissionAsk = permissionKind({ edits: { swap: (...args) => permissionEdits.swap(...args) } });
const toolAsk = toolKind({ calls: { allowKey: () => undefined }, tellWorker: async () => undefined, denied: () => undefined });
let timeoutMinutes = 10;
const clots = new Map<string, Clot>();
// Memory: the real proposals, decisions and delivery over folders held in memory (see fake-memory.mts).
const fakeMemory = createFakeMemory({ store, conv, names: NAMES, quiet: () => fakeAudit.quiet(), now: () => fakeProject.now() });
// A closing session: the real handoff over that memory, on a clock the tests move (see fake-audit.mts).
const fakeAudit = createFakeAudit({ store, names: NAMES, memory: fakeMemory, setup: () => ({ inspector: fakeSetup.inspector(), setupReadable: (clot, plan) => fakeSetup.support().readable(clot, plan), inPlace: (plan) => fakeSetup.inPlace(plan), ...fakeProject.audit }) });
// Changes to a project: the real queue and coordinator over a scripted GitHub (see fake-project.mts).
const fakeProject = createFakeProject({ store, conv, names: NAMES, memory: fakeMemory, audit: () => fakeAudit, asks: () => asks, clots: () => clots });
const asks = new Asks({ store, conv, now: () => Date.now(), kick: (clot) => clots.get(clot)?.kick(), after: (ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); }, kinds: [email, choice, intervention, mergeKind({ token: "x" }), configAsk, permissionAsk, toolAsk, fakeProject.kind, fakeMemory.kind], emit: (t, d) => void bus.emit(t, d), timeoutMs: () => timeoutMinutes * 60_000 });
// Setup maintenance: the real destinations and journal over that memory (see fake-setup.mts).
const fakeSetup = createFakeSetup({ store, conv, names: NAMES, memory: fakeMemory, audit: () => fakeAudit, clots: () => clots });
fakeMemory.attach(asks, () => ({
  get planner() {
    return fakeSetup.support().planner;
  },
  get coordinator() {
    return fakeSetup.support().coordinator;
  },
  readable: (clot, plan) => fakeSetup.support().readable(clot, plan),
  faultRevision: (clot, family, item) => fakeSetup.support().faultRevision!(clot, family, item),
  guidanceText: (clot, id) => fakeSetup.support().guidanceText(clot, id),
}), fakeProject.deps);

/**
 * A session that answers by streaming the words of "You said: <message>" a few at a time. A message that says "slowly" keeps
 * streaming until the turn is stopped. Stopping ends the turn without success, as the real runner's does; the session's rewind has
 * nothing to cut.
 */
class FakeRunner implements AgentRunner {
  constructor(private clot: string) {}

  startTurn(req: TurnRequest): TurnHandle {
    let stopped = false;
    const done = (async () => {
      const sessionId = req.newSessionId ?? req.resume ?? "";
      const context = fakeAudit.context();
      // The turns of a session that is closing have a script of their own.
      const closing = await fakeAudit.act(this.clot, req, () => stopped);
      if (closing) {
        if (closing.ok) req.onText(closing.text);
        return { sessionId, contextPercent: 5, ok: closing.ok, responded: true, context };
      }
      // A memory phrase calls the memory tools, and the reply is what they said.
      const text = (await fakeMemory.act(this.clot, req)) ?? `You said: ${req.prompt.split("\n").pop()}`;
      const key = `msg_${randomUUID()}:0`;
      for (const part of text.match(/.{1,6}/g) ?? [text]) {
        if (stopped) break;
        req.onTextDelta?.(key, part);
        await new Promise((r) => setTimeout(r, 40));
      }
      while (!stopped && /slowly/i.test(req.prompt)) {
        req.onTextDelta?.(key, ".");
        await new Promise((r) => setTimeout(r, 40));
      }
      if (stopped) return { sessionId, contextPercent: 5, ok: false, responded: true };
      req.onText(text, key);
      return { sessionId, contextPercent: 5, ok: true, responded: true, context };
    })();
    return { push: () => false, stop: () => void (stopped = true), done };
  }

  async rewindSession(sessionId: string): Promise<RewindResult> {
    return { sessionId, cut: true };
  }
}

/** Stops a worker the way the daemon's does: marked at once, its branch and pull request left alone. */
const workersDep = {
  stop: async (_clot: string, id: string): Promise<string> => {
    const w = store.getWorker(id);
    if (!w) return `No worker ${id}.`;
    if (w.status === "stopped" || w.status === "closed") return `Worker ${id} is already ${w.status}.`;
    store.setWorker(id, { status: "stopped" });
    return `Stopped worker ${id}. Its branch${w.prUrl ? " and pull request stay" : " stays"}.`;
  },
};

const config = { ui: { owner: process.env.CLOTS_UI_DEV_OWNER ?? "owner@example.com" }, publicUrl: `https://${HOST}`, clots: NAMES.map((name) => (name === "home" ? { name } : { name, repoUrl: `https://github.com/octo/${name}.git` })), sources: { email: [emailAccount], composio: [] } } as unknown as Config;
// The setup chat is made further down; until then nothing is held. A box for it, since the Clots made first ask of it already.
const late: { onboarding?: ReturnType<typeof registerFakeOnboarding> } = {};
const heldBySetup = (name: string) => () => late.onboarding?.chat.running(name) === true;
const makeClot = (name: string) => new Clot({ name, store, conv, runner: new FakeRunner(name), timeZone: "UTC", rolloverPercent: 65, now: () => new Date(), newId: randomUUID, schedule: (ms, fn) => void setTimeout(fn, ms), workers: workersDep, asks, held: heldBySetup(name), ...fakeMemory.clotDeps(name), ...fakeAudit.deps(name, heldBySetup(name)) });
fakeAudit.attach({ clots, make: makeClot });
for (const name of NAMES) {
  const clot = makeClot(name);
  clots.set(name, clot);
  await clot.init();
}
store.audit.onChange((clot) => void bus.emit("clot.closing", { clot, closing: closingOf(store, clot) }));

const api = new UiApi({ secret: () => SECRET, bus });
// The test's controls can make a GET route answer 500 or answer late, to look at the loading and failed states: one map from the route
// pattern to what it does. `/slow` is an alias that fills it for the lists the app loads on first paint.
const failing = new Map<string, { mode: "error" | "slow"; ms?: number }>();
const addRoute = api.route.bind(api);
api.route = (method, route, handler, o) =>
  addRoute(method, route, async (req) => {
    if (method === "POST" && route === "/clots/:clot/messages" && fakeAudit.failSend()) return new ApiResult(503, { error: "e2e: the send failed" });
    const fault = method === "GET" ? failing.get(route) : undefined;
    if (fault?.mode === "error") return new ApiResult(500, { error: "e2e: failing" });
    if (fault?.mode === "slow") await new Promise((r) => setTimeout(r, fault.ms ?? 0));
    return heldOverlay(method, route, req, await handler(req));
  }, o);
// The engine under a Clot, set with the control `/engine` ({ clot, engine }); absent for every other Clot.
const engines = new Map<string, NonNullable<ReturnType<NonNullable<Parameters<typeof registerClotRoutes>[1]["engine"]>>>>();
registerClotRoutes(api, { store, conv, asks, engine: (clot) => engines.get(clot), config: () => config, clots: () => clots, names: () => NAMES, now: () => fakeProject.now(), onboarding: { running: (clot) => late.onboarding!.chat.running(clot), answerWidget: (o) => late.onboarding!.chat.answerWidget(o) } });
registerWorkerRoutes(api, { store, workers: workersDep });

// Clapboards: the real service and routes over an in-memory stand-in for the Clots' containers. A test writes a file into a Clot's
// "container" with /clap-write (or /file-put for a file to hand over), then publishes it or simulates a save, as the Clot's tools would.
const containers = new Map<string, Map<string, Buffer>>();
const HOME = "/home/clot";
const filesOf = (clot: string) => containers.get(clot) ?? containers.set(clot, new Map()).get(clot)!;
const memFs: ClapFs = {
  realpath: async (clot, p) => (filesOf(clot).has(p) ? p : undefined),
  stat: async (clot, p) => (filesOf(clot).has(p) ? { type: "file" as const, size: filesOf(clot).get(p)!.length } : undefined),
  read: async (clot, p) => filesOf(clot).get(p)!,
  clapMtimes: async () => ({}),
};
const clapboards = new ClapboardService({ store, bus, lint: inlineLint, fs: memFs, snapshot: (clot, p) => snapshotFile({ clot, path: p, fs: memFs, store: store.files }) });
// A one-pixel PNG, the picture every proxied address answers with.
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");
const img = new ImgProxy({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "clots-img-")), fetch: async (url) => ({ status: 200, headers: { "content-type": "image/png" }, body: PIXEL, truncated: false, url }) });
registerClapboardRoutes(api, { store, names: () => NAMES, img, fs: memFs });
registerFileRoutes(api, { files: store.files, names: () => NAMES });
// A configuration of its own in a temporary folder, so the settings pages work and never touch a real one.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-fake-"));
fs.writeFileSync(path.join(dir, ".env"), ["CLAUDE_CODE_OAUTH_TOKEN=c", "CLOT_GITHUB_TOKEN=g", "GITHUB_WEBHOOK_SECRET=w", ""].join("\n"));
fs.writeFileSync(path.join(dir, "clots.config.json"), JSON.stringify({ timeZone: "UTC", image: "clots-clot:dev", ui: { owner: process.env.CLOTS_UI_DEV_OWNER ?? "owner@example.com" }, publicUrl: `https://${HOST}`, clots: config.clots, permissions: [{ rule: "Bash(npm *publish*)", action: "ask", note: "Publishing a package" }, { rule: "Delete(**)", action: "ask", note: "Deleting files outside the worktree and /tmp" }] }, null, 2));
const CONFIG_FILE = path.join(dir, "clots.config.json");
const ORIGINAL_CONFIG = fs.readFileSync(CONFIG_FILE, "utf8");
// The daemon's own announcement of a change (a save or a hand edit picked up), as the UI hears it; the keys the daemon applies live take no restart.
const ENV_FILE = path.join(dir, ".env");
const liveEnv = new LiveEnv(ENV_FILE, {});
const configStore = new ConfigStore({
  file: CONFIG_FILE,
  envFile: ENV_FILE,
  env: liveEnv,
  onChanged: (e) => void bus.emit("config.changed", { keys: e.keys.filter((k) => !e.needsRestart.includes(k)), needsRestart: e.needsRestart, fromFile: e.fromFile, ...(e.error === undefined ? {} : { error: e.error }) }),
});
configStore.onChange(["timeZone", "rolloverPercent", "maxWorkers", "maxProposals", "askTimeoutMinutes", "gates", "spend", "hold"], () => undefined);
configStore.onChange(["permissions"], () => undefined);
configStore.watch();
const permissionRules = new PermissionRules(() => configStore.current.permissions, (clot) => excludedRules(store.setup, clot));
const permissionEdits = new PermissionEdits({ config: configStore, store });
registerPermissionRoutes(api, { rules: permissionRules, edits: permissionEdits, clots: () => NAMES, exclusions: () => store.setup.overlays("permission").map((o) => ({ rule: o.baseId, clot: o.layer })) });
const fakeChatGpt = registerFakeChatGpt(api, { config: configStore }, async (engine) => void (await bus.emit("clot.engine", { clot: "Truecast", engine })), () => void bus.emit("usage.changed", {}));
registerSettingsRoutes(api, {
  config: configStore,
  announce: () => undefined,
  reorder: () => undefined,
  removeClot: async () => undefined,
  reaches,
  locked: (name) => (late.onboarding?.chat.running(name) ? "Finish setup first" : undefined),
  accountKeys: { save: (name, value) => late.onboarding!.chat.saveKey(name, value), restart: () => late.onboarding?.chat.keyRestart() },
});
// The integrations are fake too (a fake Composio), so the dialog can be driven end to end.
const integrations = registerFakeIntegrations(api, bus, () => configStore.current.publicUrl !== "");
// The importer and what it brought are fake too.
const imports = registerFakeImport(api, async () => configStore.current.publicUrl !== "");
// The Claude sign-in is the real one over a fake CLI: a code starting with "good" signs in.
const claudeLogin = registerFakeClaudeLogin(api);

// New Clot: the real creator, with a fake GitHub and a fake Docker. Each build step takes `buildMs`; a repository with "broken" in its name
// fails its first build, one with "private" is not reachable (the machine account must be invited).
let buildMs = 250;
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const failedOnce = new Set<string>();
const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const githubFetch = (async (input: string | URL | Request) => {
  const url = String(input);
  if (url.includes("/repos/")) return /private/i.test(url) ? jsonResponse(404, {}) : jsonResponse(200, { full_name: "octo/any" });
  if (url.endsWith("/user/repository_invitations")) return jsonResponse(200, []);
  if (url.endsWith("/user")) return jsonResponse(200, { login: "clots-dot-dev" });
  return jsonResponse(404, {});
}) as typeof fetch;
// GitHub's search, for the repository field's suggestions: the owners octo, octocat and octo-labs; octo's repositories, most starred first.
const FAKE_OWNERS = [{ login: "octo", type: "User" }, { login: "octocat", type: "User" }, { login: "octo-labs", type: "Organization" }];
const FAKE_REPOS = [["Truecast", 120], ["keeper", 40], ["errands", 10], ["rework", 5], ["widgets", 3], ["private-notes", 1]] as const;
const searchFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const q = url.searchParams.get("q") ?? "";
  if (url.pathname === "/search/users") return jsonResponse(200, { items: FAKE_OWNERS.filter((o) => o.login.includes(q.replace(" in:login", "").toLowerCase())) });
  if (url.pathname === "/search/repositories") {
    const text = q.replace(/ ?in:name/, "").replace(/ ?user:\S+/, "").toLowerCase();
    const items = FAKE_REPOS.filter(([name]) => name.toLowerCase().includes(text)).map(([name, stars]) => ({ name, full_name: `octo/${name}`, stargazers_count: stars, private: name === "private-notes", description: `${name}, for the tests` }));
    return jsonResponse(200, { items: q.includes("user:octo") ? items : [] });
  }
  return jsonResponse(404, {});
}) as typeof fetch;
const addClot = async (name: string, repoUrl: string, icon?: unknown) => {
  if (!NAMES.some((n) => sameName(n, name))) NAMES.push(name);
  const known = (config.clots as { name: string; icon?: unknown }[]).find((c) => c.name === name);
  if (known) {
    if (icon !== undefined) known.icon = icon;
  } else (config.clots as { name: string; repoUrl: string; icon?: unknown }[]).push({ name, repoUrl, ...(icon === undefined ? {} : { icon }) });
};
const dropClot = (name: string) => {
  NAMES.splice(0, NAMES.length, ...NAMES.filter((n) => n !== name));
  (config.clots as { name: string }[]).splice(0, config.clots.length, ...(config.clots as { name: string }[]).filter((c) => c.name !== name));
};
/** The steps of a build, failing the first time for a "broken" repository. */
async function buildSteps(def: { name: string; repoUrl?: string }, step: (s: "cloning" | "building" | "starting") => void, duringBuilding?: () => Promise<void>): Promise<void> {
  if (def.repoUrl !== undefined) {
    step("cloning");
    await wait(buildMs);
  }
  if (def.repoUrl !== undefined && /broken/.test(def.repoUrl) && !failedOnce.has(def.name)) {
    failedOnce.add(def.name);
    throw new Error("fatal: Remote branch main not found in upstream origin\nThe build stopped before the container started.");
  }
  step("building");
  await wait(buildMs);
  await duringBuilding?.();
  step("starting");
  await wait(buildMs);
}
// The connections New Clot's Tools step made for a Clot that does not exist yet are held under their job; they show in the lists once it does.
const heldJobs = new Map<string, string>();
const held: HeldTools = {
  claim: (ids, clot) => (ids.every((id) => heldJobs.get(id) !== undefined && sameName(heldJobs.get(id)!, clot)) ? { ok: true, entries: [] } : { ok: false, error: `That tool is not ready to be added to ${clot}.` }),
  committed: (ids) => ids.forEach((id) => heldJobs.delete(id)),
};
function heldOverlay(method: string, route: string, req: ApiRequest, out: unknown): unknown {
  if (route === "/integrations/configure" && out instanceof ApiResult) {
    const clot = (req.body as { clot?: string } | undefined)?.clot;
    const jobId = (out.body as { jobId: string }).jobId;
    if (clot && !NAMES.some((n) => sameName(n, clot))) heldJobs.set(jobId, clot);
    else heldJobs.delete(jobId);
  }
  if (route === "/integrations/jobs/:jobId" && heldJobs.has(req.params.jobId!)) return { ...(out as object), held: true };
  if (route === "/integrations" && method === "GET") return { ...(out as { tools: { clot: string | null }[] }), tools: (out as { tools: { clot: string | null }[] }).tools.filter((t) => t.clot === null || NAMES.some((n) => sameName(n, t.clot!))), mcpServers: imports.mcpServers() };
  return out;
}
const creator = new ClotCreator({
  config: configStore,
  tools: held,
  token: () => "token",
  fetchFn: githubFetch,
  emit: (e) => {
    void bus.emit("clot.build", e);
  },
  start: async (def, step) => {
    // The creator saved the Clot, icon included, before starting it; the list reads the fake's own copy.
    await addClot(def.name, def.repoUrl, (configStore.current.clots.find((c) => c.name === def.name) as { icon?: unknown } | undefined)?.icon);
    try {
      await buildSteps(def, step);
    } catch (error) {
      dropClot(def.name);
      throw error;
    }
    if (!clots.has(def.name)) {
      const clot = makeClot(def.name);
      clots.set(def.name, clot);
      await clot.init();
    }
  },
  // A move, and the first repository of a Clot that had none (`def.adopt`: its files, memory and a recap come along, which the fake has none of).
  // The entry is saved as the daemon saves it, once the Clot is on its new workspace, so a second Edit sees the repository.
  reclone: async (def, step, commit) => {
    const rolled = def.adopt ? clots.get(def.name) : undefined;
    try {
      // The session's recap is written on the old workspace, after the clone and before the swap (the "building" step); here the real Clot does it on the fake runner.
      await buildSteps(def, step, async () => {
        if (rolled === undefined) return;
        const began = await rolled.beginMove();
        if (!began.ok) throw new Error(began.error);
      });
      await commit();
    } catch (error) {
      rolled?.endMove();
      throw error;
    }
    const entry = (config.clots as { name: string; repoUrl?: string }[]).find((c) => c.name === def.name);
    if (entry) entry.repoUrl = def.repoUrl;
  },
  onReady: async (name, repo) => {
    if (repo === undefined) await conv.post(name, noRepoReadyText(name), { kind: "onboarding", data: {} });
    else {
      const { text, data } = onboardingMessage({ name, repo, webhookUrl: "https://box.example.ts.net/webhooks/github" });
      await conv.post(name, text, { kind: "onboarding", data });
    }
    await late.onboarding?.chat.onClotReady(name);
  },
});
const STARTING_CLOTS = [...NAMES];
const onboarding = registerFakeOnboarding({
  store,
  conv,
  bus,
  config: configStore,
  liveEnv,
  creator: () => creator,
  account: claudeLogin.state,
  clots: () => NAMES,
  isUp: (name) => clots.has(name),
  kick: (name) => clots.get(name)?.kick(),
  files: { config: CONFIG_FILE, env: ENV_FILE },
  reset: () => {
    claudeLogin.reset();
    creator.building.clear();
    failedOnce.clear();
    for (const name of NAMES.filter((n) => !STARTING_CLOTS.includes(n))) {
      clots.delete(name);
      dropClot(name);
    }
  },
});
late.onboarding = onboarding;
registerOnboardingRoutes(api, onboarding.chat);
registerPublicAddressRoutes(api, onboarding.address);
// Where a build is, for a page that was reloaded in the middle of it (the daemon's own route for this is still to come).
api.route("GET", "/clots/:clot/build", (req) => {
  const state = creator.building.get(req.params.clot!);
  if (!state) throw new ApiError(404, "No build is under way.");
  return { step: state.step, ...(state.log === undefined ? {} : { log: state.log }) };
});
// A new Clot's checklist: the steps start undone, and the test's controls tick them.
const onboardingDone = new Set<string>();
registerGithubSuggestRoutes(api, { token: () => "token", fetchFn: searchFetch });
registerClotAdminRoutes(api, {
  creator,
  icons: new IconStore(path.join(dir, "icons")),
  config: configStore,
  webhookSecret: () => "whsec_fake_secret",
  retryProject: (name) => onboarding.chat.retryProject(name),
  onboarding: async (name) => {
    const account = claudeLogin.state();
    const claude = { id: "claude", done: account.state === "signed-in", detail: account.state === "signed-in" ? `Signed in as ${account.email}.` : "Uses the server's token until you sign in." };
    const tools = { id: "tools", done: onboardingDone.has("tools"), detail: "No tool is connected yet." };
    // A Clot with no repository has no webhook and no branch to push, as the real checklist has it.
    if ((config.clots as { name: string; repoUrl?: string }[]).find((c) => c.name === name)?.repoUrl === undefined) return [claude, tools];
    return [
      claude,
      { id: "webhook", done: onboardingDone.has("webhook"), detail: onboardingDone.has("webhook") ? "GitHub's ping arrived." : "Waiting for GitHub's ping from octo/Truecast." },
      tools,
      { id: "push-branch", done: onboardingDone.has("push-branch"), detail: "Done once the Clot has pushed a branch with its own token." },
    ];
  },
});
registerPrefsRoutes(api, { store, emit: (prefs) => void bus.emit("config.changed", { ui: prefs }) });
store.onWorkerChange((w) => w.turnId !== null && bus.emit("workers.updated", { clot: w.clot, turnId: w.turnId }));
registerPushRoutes(api, { push: new Push({ store: store.push, now: () => Date.now(), send: async () => ({ status: 201 }) }), subscriptions: store.push, publicKey: () => "BPlaceholderKeyForTests", now: () => Date.now() });
// Phone frames: a 1x1 picture (a PNG here; the real daemon sends a JPEG) for any tab a test has announced with /browser-frame, never cached.
const FRAME_JPEG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const framed = new Set<string>();
api.route("GET", "/clots/:clot/browser/frame/:tabId", (req) => {
  if (!framed.has(req.params.tabId!)) throw new ApiError(404, "There is no picture of that tab.");
  return new RawResult("image/png", FRAME_JPEG, 200, { "cache-control": "no-store" });
});
// The browser's live view: each Clot's state as a test sets it, and every call the page makes, in order. A test sets the state with
// /browser-set (announced as browser.state) and reads the calls with /browser-calls. `start` leaves a stopped browser starting.
type FakeBrowser = { clot: string; status: string; tabs: unknown[]; shownTabId?: string; control: { mode: string; via?: string; instruction?: string; askId?: string }; recording?: { startedAt: number }; waitingFor?: number };
const browsers = new Map<string, FakeBrowser>();
const browserCalls: { clot: string; action: string; body: unknown }[] = [];
const browserOf = (clot: string): FakeBrowser => browsers.get(clot) ?? browsers.set(clot, { clot, status: "stopped", tabs: [], control: { mode: "clot" } }).get(clot)!;
const browserNameOf = (param: string) => NAMES.find((n) => n === param || n.toLowerCase() === param.toLowerCase())!;
const announceBrowser = (b: FakeBrowser) => void bus.emit("browser.state", b);
// The workers (tab owners) a test marks as running: closing one's tab needs `confirm`, as the real daemon asks.
const runningWorkers = new Set<string>();
api.route("GET", "/clots/:clot/browser/state", (req) => browserOf(browserNameOf(req.params.clot!)));
for (const action of ["start", "takeover", "giveback", "done", "open-intervention", "input", "pane-closed", "show", "navigate", "back", "forward", "reload", "teach/stop"]) {
  api.route("POST", `/clots/:clot/browser/${action}`, (req) => {
    const clot = browserNameOf(req.params.clot!);
    const b = browserOf(clot);
    browserCalls.push({ clot, action, body: req.body });
    if (action === "start" && b.status === "stopped") b.status = "starting";
    if (action === "open-intervention") b.control = { mode: "user", via: "intervention", askId: String((req.body as { askId: number }).askId), instruction: "Tick the box and solve the captcha" };
    if (action === "takeover") b.control = { mode: "user", via: "takeover" };
    if (action === "giveback" || action === "done" || action === "pane-closed") b.control = { mode: "clot" };
    if (action === "show") b.shownTabId = (req.body as { tabId: string }).tabId;
    if (action === "teach/stop") { b.control = { mode: "clot" }; delete b.recording; }
    if (action !== "input") announceBrowser(b);
    return b;
  });
}
api.route("POST", "/clots/:clot/browser/close-tab", (req) => {
  const clot = browserNameOf(req.params.clot!);
  const b = browserOf(clot);
  const body = req.body as { tabId: string; confirm?: boolean };
  browserCalls.push({ clot, action: "close-tab", body });
  const tab = (b.tabs as { id: string; owner: string; ownerLabel: string }[]).find((t) => t.id === body.tabId);
  if (!tab) throw new ApiError(409, "That tab is already closed.");
  if (tab.owner !== "main" && body.confirm !== true && runningWorkers.has(tab.owner)) throw new ApiError(409, "That tab belongs to a worker that is running.", { confirm: "worker-running", worker: tab.ownerLabel });
  b.tabs = b.tabs.filter((t) => (t as { id: string }).id !== body.tabId);
  announceBrowser(b);
  return b;
});
let server = await api.listen(PORT);
// Sockets of the daemon, so a test can cut them the way a killed process does (a reset, not a goodbye).
const live = new Set<import("node:net").Socket>();
const track = (s: http.Server) => s.on("connection", (sock) => (live.add(sock), sock.on("close", () => live.delete(sock))));
track(server);

// The test's own controls.
const control = http.createServer(async (req, res) => {
  const body = await new Promise<string>((resolve) => { let t = ""; req.on("data", (c) => (t += c)); req.on("end", () => resolve(t)); });
  const data = body ? JSON.parse(body) : {};
  const url = req.url ?? "";
  let out: unknown = { ok: true };
  // Emptying memory empties the closing sessions with it, so no test starts with one still waiting.
  if (url === "/improve/reset") await fakeAudit.reset(async () => {
    await fakeMemory.reset();
    await fakeProject.reset();
  });
  else if (url.startsWith("/project/")) out = (await fakeProject.control(url, data, () => fakeMemory.reset())) ?? { error: "no such control" };
  else if (url.startsWith("/improve/")) out = (await fakeMemory.control(url, data, clots)) ?? { error: "no such control" };
  else if (url.startsWith("/chatgpt/")) out = fakeChatGpt.control(url, data);
  else if (url.startsWith("/setup/")) out = (await fakeSetup.control(url, data, () => fakeMemory.reset())) ?? { error: "no such control" };
  else if (url.startsWith("/audit/")) out = (await fakeAudit.control(url, data, () => fakeMemory.reset())) ?? { error: "no such control" };
  // An event for a Clot, as a source would deliver one: { clot, title }.
  else if (url === "/event") {
    const id = `e2e-${randomUUID()}`;
    const event = { id, source: "github", kind: "issue_opened", account: "github", place: "octo/Truecast", actor: "someone", title: data.title ?? "Issue #7 opened", body: "", url: "https://github.com/octo/Truecast/issues/7", ref: "7", subject: id, automated: false, outsider: false, receivedAt: Date.now() };
    store.insertEvent(event);
    await clots.get(data.clot ?? "Truecast")!.queueEvent(event, data.title ?? "New issue.");
  }
  else if (url === "/ask") {
    if (data.kind === "intervention") out = await asks.open(intervention, data.clot ?? "Truecast", { instruction: data.text ?? "Tick the box and solve the captcha" }, { summary: "Intervention", dedupe: "intervention", max: 1, outsider: false });
    else if (data.kind === "config") out = await asks.open(configAsk, data.clot ?? "home", { key: "sources.composio", value: data.value ?? [{ toolkit: "github", on: true, events: 3 }], current: data.current ?? [{ toolkit: "github", on: false, events: 3 }] }, { summary: "Change sources.composio", dedupe: "config", max: 3, outsider: false });
    else if (data.kind === "permission") out = await asks.open(permissionAsk, data.clot ?? "Truecast", { op: "change", rule: "Composio(LINEAR_DELETE_*)", from: "deny", to: "ask", outsider: false }, { summary: "Change a permission rule", dedupe: "permission", max: 3, outsider: false });
    else if (data.kind === "tool") out = await asks.open(toolAsk, data.clot ?? "Truecast", { name: "Bash", args: { command: "npm publish --tag next" }, key: "e2e", rule: "Bash(npm *publish*)", note: "Publishing a package", outsider: false }, { summary: "run npm publish", dedupe: "tool", max: 3, outsider: false });
    else if (data.kind === "choice") out = await askChoice(asks, choice, data.clot ?? "home", data.several ? SEVERAL_QUESTIONS : ONE_QUESTION, false);
    else out = await askEmail(asks, email, 3, data.clot ?? "home", { account: "tady", mail: { from: "me@tady.ch", to: ["jane@x.com"], subject: "Order 7", text: data.text ?? "Thanks, we are on it.", references: [], messageId: `<${randomUUID()}@tady.ch>` } }, false);
  } else if (url === "/engine") {
    if (data.engine) engines.set(data.clot, data.engine);
    else engines.delete(data.clot);
    await bus.emit("clot.engine", { clot: data.clot, engine: data.engine });
  } else if (url === "/say") await conv.post(data.clot ?? "home", data.text ?? "Hello.");
  // Ends whatever a Clot is doing and all that waits for it, so one test's turn cannot hold up the next: { clot }.
  else if (url === "/quiet") {
    const name = data.clot ?? "home";
    for (let i = 0; i < 100 && (clots.get(name)!.isBusy() || store.pendingRows(name).length > 0); i += 1) {
      await clots.get(name)!.stopTurn();
      await wait(50);
    }
  }
  // A worker the Clot started, with its card in the chat: { clot, id, title, status?, pr? }. The card is the worker's own turn, so a rewind from before it stops the worker.
  else if (url === "/worker") {
    const clot = data.clot ?? "home";
    const turnId = `turn-${data.id}`;
    store.createWorker({ id: data.id, clot, title: data.title ?? `Worker ${data.id}`, brief: "Make the change.", model: "sonnet", effort: "high", branch: `clot/${data.id}`, base: "main", worktree: `/workspace/worktrees/${data.id}`, urgent: false, turnId });
    store.setWorker(data.id, { status: data.status ?? "running", ...(data.pr ? { prUrl: data.pr, prNumber: 7 } : {}) });
    out = { id: await conv.postWorkers(clot, turnId) };
  }
  // A browser activity row, and a new phone frame of a tab (the event the daemon emits after an action).
  else if (url === "/browser-activity") conv.activityLine(data.clot ?? "home", { icon: data.icon ?? "Globe", text: data.text ?? "Opened example.com" });
  else if (url === "/browser-set") {
    const b = browserOf(data.clot ?? "Truecast");
    for (const key of ["status", "tabs", "shownTabId", "control", "recording", "waitingFor"]) if (key in data.state) (b as Record<string, unknown>)[key] = data.state[key];
    if (Array.isArray(data.runningWorkers)) { runningWorkers.clear(); for (const id of data.runningWorkers) runningWorkers.add(id); }
    announceBrowser(b);
  } else if (url === "/browser-calls") out = browserCalls.filter((c) => c.action !== "input" || data.input);
  else if (url === "/browser-reset") { browsers.clear(); browserCalls.length = 0; runningWorkers.clear(); }
  else if (url === "/browser-frame") {
    framed.add(data.tabId ?? "t1");
    await bus.emit("browser.frame", { clot: data.clot ?? "home", tabId: data.tabId ?? "t1", at: data.at ?? Date.now() });
  }
  // A reply with widgets: streamed in `chunks` first when given, then stored (and its fences checked) as the real daemon does. A note is no reply: its fences stay code.
  else if (url === "/widget") {
    const clot = data.clot ?? "home";
    const id = randomUUID();
    for (const chunk of data.chunks ?? []) {
      conv.delta(clot, id, chunk);
      await wait(data.gapMs ?? 30);
    }
    out = { id: await conv.post(clot, data.text, data.note ? { kind: "note" } : { id, widgets: true }) };
  }
  // One Clot hands work to another, as the hand_over tool does: a note in each chat, and a turn of its own for the one that got it.
  // With `report`, the receiving Clot then reports back, as it does after each turn the work causes.
  else if (url === "/hand-over") {
    const handDeps = { store, clots, note: async (clot: string, text: string, noteData: Record<string, unknown>) => void (await conv.post(clot, text, { kind: "note", data: noteData })) };
    out = { text: await handOver(handDeps, { from: data.from, to: data.to, task: data.task, byRequest: true, outsider: false }) };
    const made = (store as unknown as { db: { prepare(sql: string): { pluck(): { get(): string } } } }).db.prepare("SELECT id FROM handoffs ORDER BY rowid DESC LIMIT 1").pluck().get();
    for (const report of data.reports ?? []) await reportHandoff(handDeps, made, report, false);
  }
  // What the Stop hook does later: the state of a message's widgets, or its text with a widget written again.
  else if (url === "/widget-blocks") conv.setBlocks(data.clot ?? "home", data.id, data.blocks);
  else if (url === "/widget-rewrite") conv.replaceText(data.clot ?? "home", data.id, data.text, data.blocks);
  // Clapboards: a file in a Clot's container, published (the tool's answer is returned), or saved again (what the hook does on an edit).
  else if (url === "/clap-write") filesOf(data.clot ?? "Truecast").set(`${HOME}/clapboards/${data.slug}.clap`, Buffer.from(data.source));
  else if (url === "/clap-publish") out = { text: await clapboards.publish(data.clot ?? "Truecast", data.slug) };
  else if (url === "/clap-save") out = await clapboards.ingest(data.clot ?? "Truecast", data.slug);
  else if (url === "/file-put") filesOf(data.clot ?? "Truecast").set(`${HOME}/${data.name}`, Buffer.from(data.text ?? "a,b\n1,2\n"));
  else if (url === "/onboard") {
    const { text, data: card } = onboardingMessage({ name: data.clot ?? "Truecast", repo: "octo/Truecast", webhookUrl: "https://box.example.ts.net/webhooks/github" });
    await conv.post(data.clot ?? "Truecast", text, { kind: "onboarding", data: card });
  } else if (url === "/onboard-done") onboardingDone.add(data.step);
  else if (url === "/integrations/activate") out = integrations.activate(data.jobId);
  else if (url === "/integrations/reset") integrations.reset();
  else if (url === "/integrations/posted") out = integrations.posted();
  // Signed out with no attempt under way; or signed in without the card.
  else if (url === "/claude-login/reset") claudeLogin.reset();
  else if (url === "/claude-login/signed-in") await claudeLogin.signedIn();
  else if (url === "/onboarding/fresh") await onboarding.fresh(data);
  else if (url === "/onboarding/restart") await onboarding.restart();
  else if (url === "/onboarding/funnel") onboarding.funnel(data.url);
  else if (url === "/onboarding/end") await onboarding.end();
  else if (url === "/import/reset") imports.reset();
  else if (url === "/import/knobs") imports.knobs(data);
  else if (url === "/import/posted") out = imports.posted();
  else if (url === "/timeout") timeoutMinutes = data.minutes;
  else if (url === "/build-ms") buildMs = data.ms ?? 250;
  // A hand edit of clots.config.json (the file watcher picks it up), and the file as it started.
  else if (url === "/config-write") fs.writeFileSync(CONFIG_FILE, data.text ?? JSON.stringify({ ...JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")), ...data.patch }, null, 2));
  else if (url === "/config-reset") {
    fs.writeFileSync(CONFIG_FILE, ORIGINAL_CONFIG);
    await configStore.reload();
  }
  else if (url === "/slow") for (const route of ["/clots", "/clots/:clot/messages"]) {
    if (data.ms > 0) failing.set(route, { mode: "slow", ms: data.ms });
    else failing.delete(route);
  }
  // Makes a GET route answer 500 or late, or puts it right: { route, mode: "error" | "slow" | null, ms? }; { clear: true } puts every route right.
  else if (url === "/fail") {
    if (data.clear) failing.clear();
    else if (data.mode === "error" || data.mode === "slow") failing.set(data.route, { mode: data.mode, ms: data.ms });
    else failing.delete(data.route);
  }
  else if (url === "/sent") out = sent;
  else if (url === "/stop") await api.close();
  else if (url === "/start") { if (!server.listening) { server = await api.listen(PORT); track(server); } }
  // The daemon killed outright: every connection is reset and the listener is gone, with no chance to end a stream.
  else if (url === "/kill") {
    for (const sock of live) sock.resetAndDestroy();
    await api.close();
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
});
control.listen(PORT + 1, "127.0.0.1");
console.log(`fake daemon on ${PORT}, controls on ${PORT + 1}`);
