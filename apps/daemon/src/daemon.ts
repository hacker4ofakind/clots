import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { browserPorts, recloneWorkspace, stopContainer, addWorktree, containerName, defaultBranch, ensureContainer, killStrayClaude, prsForBranch, refreshMainCheckout, removeSession, removeWorktree, sessionEnv, sessionExistsAsync, worktreeExists } from "./agent/container.js";
import { ClaudeAccount } from "./agent/claude-account.js";
import { ClaudeLogin, LOGIN_TIMEOUTS } from "./agent/claude-login.js";
import { killLoginProcesses, LOGIN_CONTAINER, LOGIN_VOLUME, loginHome, loginStatus, markExpired, moveAttemptCredentials, removeAttemptFolder, removeLogin, spawnLogin, writeLoginCopy } from "./agent/login-container.js";
import { slugOf } from "./clot-name.js";
import { DockerMemoryFolders, FolderLocks, MEMORY_ROOT } from "./agent/memory-folder.js";
import { improvementCards, improvementKind } from "./asks/improvement.js";
import { MemoryEffects } from "./improvements/memory.js";
import { excludedRules } from "./improvements/guidance.js";
import { createSetup } from "./improvements/setup.js";
import { SHARED_LAYER } from "./improvements/resources.js";
import { dockerProjection, hiddenShared, projectable, Projector, skillPath } from "./improvements/skills.js";
import { rulesPrompt } from "./import/rules.js";
import { Inventory } from "./audit/inventory.js";
import { memoryPath, permitted, storedFor, takeSnapshot, type AuditSupport } from "./audit/tools.js";
import { Improvements } from "./improvements/service.js";
import { askPublication, publicationKind } from "./asks/publication.js";
import { GithubRemote } from "./improvements/project/github.js";
import { ProjectInspector } from "./improvements/project/inspector.js";
import { Projects } from "./improvements/project/proposals.js";
import { Publisher, type PublicationAsk } from "./improvements/project/publisher.js";
import { Receipts } from "./improvements/project/receipts.js";
import { CLOT_SYSTEM_PROMPT, composioNote, NO_REPO_SYSTEM_PROMPT } from "./agent/prompts.js";
import { type AgentRunner, readUsage, type RunnerOptions, SdkRunner } from "./agent/runner.js";
import { Clot } from "./clot.js";
import { applyChangeLive, check, configValue, getAt, missingEnvKeys, parseKey } from "./config-edit.js";
import { configKind, restartKind } from "./asks/config.js";
import { announceSkipped, announceSkippedRules } from "./skipped-notice.js";
import { aboutOf, calendarPollingCalls, type Config, isCalendar, type EmailAccount, engineTestIn, type EngineName, legacyKeysIn, renamedKeysIn, type AccountBase, type NotionAccount } from "./config.js";
import { ConfigStore } from "./config-store.js";
import { registerSettingsRoutes } from "./ui-api/routes/settings.js";
import { registerIntegrationRoutes } from "./ui-api/routes/integrations.js";
import { registerClaudeLoginRoutes } from "./ui-api/routes/claude-login.js";
import { registerModelRoutes } from "./ui-api/routes/models.js";
import { ROLES_NOTE, type Plan } from "./models.js";
import { registerClotAdminRoutes } from "./ui-api/routes/clots-admin.js";
import { registerGithubSuggestRoutes } from "./ui-api/routes/github-suggest.js";
import { ClotCreator, MOVE_BUSY, noRepoReadyText, onboardingMessage } from "./onboarding/create.js";
import { OnboardingChat } from "./onboarding/chat.js";
import { holdNote } from "./onboarding/holds.js";
import { checkComposioKey } from "./onboarding/keys.js";
import { DELETE_LOCKED } from "./onboarding/script.js";
import { restartWhenIdle } from "./restart.js";
import { registerOnboardingRoutes } from "./ui-api/routes/onboarding.js";
import { IconStore } from "./onboarding/icons.js";
import { createChecker } from "./claritee/check.js";
import { ImgProxy } from "./clapboards/img-proxy.js";
import { ClapboardService, dockerClapFs } from "./clapboards/tools.js";
import { registerClapboardRoutes } from "./ui-api/routes/clapboards.js";
import { registerFileRoutes } from "./ui-api/routes/files.js";
import { LintPool } from "./claritee/lint-pool.js";
import { dockerFs, snapshotFile } from "./files/snapshot.js";
import { checklist, markPush, markWebhook, resetWebhook } from "./onboarding/checklist.js";
import { ConversationService } from "./conversation/conversation.js";
import { LiveEnv } from "./live-env.js";
import { EventBus } from "./ui-api/events.js";
import { closingOf, registerClotRoutes } from "./ui-api/routes/clots.js";
import { registerPrefsRoutes } from "./ui-api/routes/prefs.js";
import { registerPermissionRoutes } from "./ui-api/routes/permissions.js";
import { registerPushRoutes } from "./ui-api/routes/push.js";
import { newVapidKeys, Push, webPushSender } from "./push.js";
import { ADDRESS_CHECK_PATH, addressProbe, fillAddressInFile, PublicAddress, tailnetHost } from "./public-address.js";
import { registerPublicAddressRoutes } from "./ui-api/routes/public-address.js";
import { setEnvKey } from "./env-file.js";
import { registerWorkerRoutes } from "./ui-api/routes/workers.js";
import { ensureEnvKey } from "./ui-api/secrets.js";
import { UiApi } from "./ui-api/server.js";
import { githubCommentSender } from "./events/github-comment.js";
import { isSelfCaused, repoSlug } from "./events/github.js";
import { enricherBySource, type Enricher } from "./enrich.js";
import { bindingResolver, EventRouter } from "./routing.js";
import type { ClotEvent } from "./events/types.js";
import { inlineCommentReader } from "./events/review-comments.js";
import { McpHub, newServerNote, oauthCallbackHandler, sdkOpener } from "./mcp/hub.js";
import { McpCalls, scopedHub } from "./mcp/calls.js";
import { mcpKind } from "./asks/mcp.js";
import { mainTurnKey, RepeatCalls, toolKind, workerTurnKey, type ToolPayload } from "./asks/tool.js";
import { connectorsGone } from "./connectors-gone.js";
import { DAEMON_TOOL_SERVER } from "./agent/command-check.js";
import { WORKER_TOOL_SERVER } from "./agent/tool-server.js";
import { maskSecrets, serverSecrets } from "./mcp/clean.js";
import { daemonSecretValues } from "./secret-values.js";
import { applyRules, callsOf, denyText } from "./permissions/gate.js";
import { LiveQueries } from "./permissions/live.js";
import { PermissionRules } from "./permissions/rules.js";
import { permissionKind } from "./asks/permission.js";
import { ClotPermissions } from "./permissions/clot-tools.js";
import { PermissionEdits } from "./permissions/edits.js";
import { seedDefaults } from "./permissions/defaults.js";
import { Watcher, type Hub } from "./watch.js";
import { composioHub } from "./composio/hub.js";
import { readEnvFile } from "./env-file.js";
import { recipeHandler } from "./webhook-recipe.js";
import { forgetOAuth, StoredOAuth } from "./mcp/oauth.js";
import { dropStaleCaches, mcpContainers } from "./mcp/container.js";
import { CalendarFeed } from "./sources/calendar.js";
import { calendarOverComposio } from "./sources/calendar-composio.js";
import { composioKind } from "./asks/composio.js";
import { sourcesApplier } from "./integrations/apply.js";
import { IntegrationJobs } from "./integrations/jobs.js";
import { ComposioActions } from "./composio/actions.js";
import { ComposioAuthoring } from "./composio/authoring.js";
import { sdkComposioApi } from "./composio/api.js";
import { Composio, WEBHOOK_SECRET_KEY } from "./composio/component.js";
import { composioHandler } from "./composio/intake.js";
import { Meter } from "./composio/meter.js";
import { RecipeReads, recipeEnricher } from "./composio/recipe.js";
import { isBuiltinToolkit } from "./events/kinds.js";
import { REVIEWER_SYSTEM_PROMPT as WRITE_RULES, sdkWriteReviewer } from "./composio/reviewer.js";
import { defFor } from "./composio/toolkits/index.js";
import { ComposioUndo } from "./composio/undo.js";
import { genericMapper } from "./sources/generic.js";
import { draftFates, imapflowClient, MailboxListener, saveDraft, saveSent } from "./sources/imap.js";
import { EmailSync } from "./email-sync.js";
import { diffClots, diffServers, registerLiveConfig } from "./live-config.js";
import { Asks } from "./asks.js";
import { askEmail, emailKind, type SendRequest } from "./asks/email.js";
import { askChoice, choiceKind } from "./asks/choice.js";
import { askMerge, mergeKind, withdrawMerges, type MergePayload } from "./asks/merge.js";
import { memoryKind } from "./asks/memory.js";
import { EngineClaudeAccount } from "./engine/account.js";
import { AskModel } from "./engine/ask-model.js";
import { ENGINE_CONTAINER } from "./engine/container.js";
import { EnginePilot } from "./engine/pilot.js";
import type { EngineStateView } from "@clots/ui-api-schemas";
import { changeEngine, chatgptClot, currentEngine, EngineSwitch, forgetChatgptClot, type MovingClot } from "./engine/switch.js";
import { mayRead, type EngineRunner } from "./engine/runner.js";
import { askRule, ruleKind } from "./asks/rule.js";
import { CalendarUndo } from "./calendar-undo.js";
import { DraftTracker } from "./drafts.js";
import { linearCommentSender, linearEnricher, linearMapper } from "./sources/linear.js";
import { notionCommentSender, notionEnricher, notionHandler } from "./sources/notion.js";
import { emailReplySender, mailer, smtpTransport } from "./sources/smtp.js";
import { stripeEnricher, stripeMapper } from "./sources/stripe.js";
import { GlobalMemory } from "./global-memory.js";
import { handOver, reportHandoff } from "./hand-over.js";
import { Supervisor } from "./listeners.js";
import { githubHandler, startIntake, type Handler, type PullRequestChange } from "./intake.js";
import { Pipeline } from "./pipeline.js";
import { RuleWriter } from "./rule-writer.js";
import { Rulebook, watchTarget } from "./rulebook.js";
import { matchStanding } from "./standing.js";
import { Store } from "./store.js";
import { makeSharedTools, makeTools, showRules, type ToolDeps } from "./tools.js";
import { SessionJudge } from "./judge.js";
import { Workers } from "./workers.js";
import { connectCdp } from "./browser/cdp.js";
import { containerExec, dockerBrowserHost } from "./browser/docker-host.js";
import { BrowserTools } from "./browser/tools.js";
import { BrowserManager } from "./browser/manager.js";
import { BrowserChecks } from "./browser/checks.js";
import { REVIEWER_SYSTEM_PROMPT as BROWSER_RULES, sdkBrowserReviewer } from "./browser/reviewer.js";
import { structuredQuery } from "./structured-query.js";
import { BrowserControl } from "./browser/control.js";
import { registerBrowserStream } from "./browser/relay.js";
import { askIntervention, interventionKind, withdrawInterventionOnBrowserEvents, type InterventionPayload } from "./asks/intervention.js";
import { registerBrowserRoutes } from "./ui-api/routes/browser.js";
import { DockerTeachContainer } from "./browser/teach/container.js";
import { TeachRecorder } from "./browser/teach/recorder.js";
import { Teach } from "./browser/teach/service.js";
import { DockerSkillFolders, SkillStore, TaughtSkills } from "./browser/teach/skills.js";
import { createImporter } from "./import/index.js";
import { pluginUpdateKind, updatedLine, type PluginUpdatePayload } from "./asks/plugin-update.js";
import { askShareSkill, skillKind } from "./asks/skill.js";
import { registerImportRoutes } from "./ui-api/routes/import.js";
import { registerSkillRoutes } from "./ui-api/routes/skills.js";
import { registerTeachRoutes } from "./ui-api/routes/teach.js";
import { askBrowserAction, browserKind, tabBusyFrom, withdrawOnBrowserEvents, type PendingAction } from "./asks/browser.js";
import { GateTicker } from "./gate-ticker.js";
import { gateAt } from "./gates.js";
import { UsageMeter } from "./usage-meter.js";
import { SpendLog } from "./spend.js";
import { CacheKeeper } from "./keep-warm.js";

// The daemon starts with `node --env-file`, so a key written to .env later never reaches process.env: secrets are read through this.
const bus = new EventBus();
const ENV_FILE = ".env";
const uiSecret = ensureEnvKey(ENV_FILE, "CLOTS_UI_SECRET");
const liveEnv = new LiveEnv(ENV_FILE);
/** The Clots' GitHub token as `.env` has it now: the setup chat can write one while the daemon runs. "" without one. */
const githubToken = (): string => liveEnv.get("CLOT_GITHUB_TOKEN") ?? "";
/** The same for what takes an object with a `token`. */
const githubAccount = {
  get token() {
    return githubToken();
  },
};
// An address left for Clots to find is read from Tailscale before the configuration is first checked.
await fillAddressInFile("clots.config.json");
const configFile: unknown = JSON.parse(fs.readFileSync("clots.config.json", "utf8"));
for (const key of legacyKeysIn(configFile)) console.log(`[config] "${key}" in clots.config.json is not used any more and is ignored.`);
for (const [old, now] of renamedKeysIn(configFile)) console.log(`[config] "${old}" in clots.config.json is now called "${now}"; its value is used as it is. Rename it when you next edit the file.`);
// The configuration is owned by the config store: it validates every change, writes atomically, watches the file and applies what it can live.
const configStore = new ConfigStore({
  file: "clots.config.json",
  envFile: ENV_FILE,
  env: liveEnv,
  log: (text) => console.log(text),
  // The moment a configuration is in force, before its apply handlers run: whatever reads `config` at call time sees it.
  onAdopt: (next) => {
    config = next;
  },
  onChanged: (e) => {
    config = configStore.current;
    announceConfig({ applied: e.keys.filter((k) => !e.needsRestart.includes(k)), needsRestart: e.needsRestart, fromFile: e.fromFile, error: e.error });
  },
});
let config = configStore.current;
/** The ask and deny rules as the configuration has them now, and the running sessions a change goes to. */
const permissionRules = new PermissionRules(() => config.permissions, (clot) => excludedRules(store.setup, clot));
const liveQueries = new LiveQueries();
/** Tries whether a typed address reaches this server, through the intake. */
const probe = addressProbe();
/** The same for a page that asks again and again: one look serves half a minute. */
let lastLook: { url: string; at: number; answers: Promise<boolean> } | undefined;
const answersNow = (url: string): Promise<boolean> => {
  if (lastLook?.url !== url || Date.now() - lastLook.at > 30_000) lastLook = { url, at: Date.now(), answers: probe.reaches(url) };
  return lastLook.answers;
};
/** The server's public address, looked for in Tailscale when something needs one and none is set. */
const address = new PublicAddress({ config: configStore, reaches: probe.reaches });
const skippedAccounts = configStore.skipped;
/** Tells the UI what changed in the configuration, and whether a hand edit was picked up or refused. */
function announceConfig(e: { applied: string[]; needsRestart: string[]; fromFile: boolean; error?: string }): void {
  bus.emit("config.changed", { keys: e.applied, needsRestart: e.needsRestart, fromFile: e.fromFile, ...(e.error === undefined ? {} : { error: e.error }) });
}
if (config.ui.owner === undefined) console.warn('[config] "ui.owner" is not set in clots.config.json: the web app refuses everyone until it is.');
for (const s of skippedAccounts) console.error(`[config] sources.composio entry ${s.entry} is not usable and is left out: ${s.problem}`);

// The intake port is taken first, before anything is read or changed. It is what keeps a second
// daemon from starting beside this one, and it lets GitHub's deliveries be stored while the rest
// starts up, which can take as long as finishing a turn that a restart cut off.
fs.mkdirSync("data", { recursive: true });
const store = new Store("data/clots.db");
store.tellSessions("told:worker-roles", ROLES_NOTE);
/** The Clot with a ChatGPT plan, whose sessions are the engine's whatever runs the others. */
let chatgptName = chatgptClot(store, engineTestIn(configFile), (name) => config.clots.some((c) => c.name === name));
store.nameEngineWorkers(chatgptName);
/** What runs the sessions of the Clots on Claude. What is configured counts once a switch has come to its end. */
let engine: EngineName = currentEngine(store, config.engine);
/** Whose the Claude sign-in is to use: also while the engine is being started for a switch. */
let engineHasClaude = engine === "opencode";
let onEvent: (event: ClotEvent) => void = () => undefined;
/**
 * Hands a stored event on: to the pipeline, or nowhere when its source already knew it goes no
 * further. Before the pipeline exists, an event stays as received and is picked up at its start.
 */
const deliver = (event: ClotEvent, dropped?: string): void => {
  if (dropped !== undefined) store.setEventStatus(event.id, "dropped", dropped);
  else onEvent(event);
};
/**
 * The intake's paths. Each source adds its own as it is set up below. A request to a path that is
 * not here yet is answered 404, and webhook sources deliver it again later.
 */
/** Set once the workers exist. A pull request closed before then is caught by their check with GitHub at startup. */
let onPullRequest: (a: PullRequestChange) => Promise<void> = async () => undefined;
/** The Clots share one GitHub account; its login is what marks an event as caused by a Clot. Read when the first container starts; set before the intake takes deliveries so a push handled earlier finds it. */
let clotLogin = "";
/** A repository moved: approved project changes for it are looked at again. A delivery only wakes, and is never believed. */
let onProjectChange: (repo: string) => void = () => undefined;
const handlers = new Map<string, Handler>([
  ["/webhooks/github", githubHandler({ secret: config.webhookSecret, insertEvent: (event) => store.insertEvent(event), now: () => Date.now(), onPullRequest: (a) => onPullRequest(a), onPing: (repo) => markWebhook(store, repo), onPush: (repo, sender) => {
    markPush(store, repo, sender, clotLogin);
    onProjectChange(repo);
  } })],
]);
/**
 * Composio's path answers from the start: 503 until the daemon has set it up, which tells Composio to deliver
 * again, instead of 404, which says there is nothing here.
 */
let composioIntake: Handler = async () => ({ status: 503, text: "starting" });
// Whenever there is a Composio key, not only when an account exists: a tool connected from the web app is live with no restart.
if (config.composioApiKey !== undefined) handlers.set("/webhooks/composio", (req) => composioIntake(req));
/** The webhook recipes' paths, /webhooks/r/<name>, set once the rulebook is read. */
let recipeHandlers: (name: string) => Handler | undefined = () => undefined;
handlers.set(ADDRESS_CHECK_PATH, probe.handler);
const intake = startIntake({
  port: config.intakePort,
  handlerFor: (path) => handlers.get(path) ?? (path.startsWith("/webhooks/r/") ? recipeHandlers(path.slice("/webhooks/r/".length)) : undefined),
  onAnswer: (answer) => {
    if (answer.event) deliver(answer.event, answer.dropped);
  },
});
await new Promise<void>((resolve) => {
  intake.once("listening", resolve);
  intake.once("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") console.error(`Port ${config.intakePort} is in use: another daemon is probably running. Stop it before starting this one.`);
    else console.error("[events] the intake server could not start:", error);
    process.exit(1);
  });
});
console.log(`[events] listening for webhooks on http://127.0.0.1:${config.intakePort}${config.publicUrl === "" ? "" : `, public at ${config.publicUrl}`}`);

/** Every Clot the daemon runs, in the order of the configuration: one per entry, with or without a repository. */
const definitions: { name: string; repoUrl?: string; testCommand?: string }[] = [...config.clots];
const names = definitions.map((c) => c.name);
/** The first Clot: where an event no rule or account places goes, and whose channel hears what belongs to the daemon and not to one Clot. */
const firstClot = (): string | undefined => names[0];
/** The first Clot as a list of one, for what is told to it alone. */
const firstOnly = (): string[] => names.slice(0, 1);
/** Every Clot with a line on what it looks after: what each Clot's own session is told of them. */
const roster = (): { name: string; about: string; first?: true }[] => config.clots.map((c) => ({ name: c.name, about: aboutOf(c), ...(c.name === firstClot() ? { first: true as const } : {}) }));

// Push: the keys are made at first start and kept in .env.
if (!readEnvFile(ENV_FILE).VAPID_PUBLIC_KEY || !readEnvFile(ENV_FILE).VAPID_PRIVATE_KEY) {
  const keys = newVapidKeys();
  setEnvKey(ENV_FILE, "VAPID_PUBLIC_KEY", keys.publicKey);
  setEnvKey(ENV_FILE, "VAPID_PRIVATE_KEY", keys.privateKey);
  liveEnv.reload();
}
const push = new Push({
  store: store.push,
  now: () => Date.now(),
  send: webPushSender({ publicKey: liveEnv.get("VAPID_PUBLIC_KEY")!, privateKey: liveEnv.get("VAPID_PRIVATE_KEY")!, subject: () => (config.publicUrl === "" ? "https://localhost" : config.publicUrl) }),
});
/** The Claritee checker, run in a thread of its own with half a second per widget. */
const lintPool = new LintPool();
const checkWidgets = createChecker(lintPool.lint, "inline");
const conv = new ConversationService({
  store,
  bus,
  now: () => Date.now(),
  newId: randomUUID,
  check: checkWidgets,
  holdNote: (clot, text) => holdNote(store, clot, text),
});
/** Clapboards: published from a file in a Clot's container, versions kept, each save of the file checked. */
const clapboards = new ClapboardService({ store, bus, lint: lintPool.lint, fs: dockerClapFs, snapshot: (clot, path) => snapshotFile({ clot, path, fs: dockerFs, store: store.files }) });
// Files nothing names any more (a widget rewritten, a version pruned) go; so do blobs no file row uses.
store.files.gc();
// What the phone is told: only what waits on the user (see Push.onEvent). A reply or a Clot being done never pushes.
bus.subscribe((event) => void push.onEvent(event)?.catch(() => undefined));
/** What the permission reviewers cost, booked as triage to the Clot they were for. */
const bookCall = (usd: number, clot: string | null) => void spend.book({ clot: clot ?? "daemon", who: "triage", total: usd }).catch((error) => console.error("booking a call's cost failed:", error));
const clots = new Map<string, Clot>();
/** Parts built late in this file that a change to the configuration reaches: set when each exists. */
const late: { pipeline?: Pipeline; email?: (accounts: EmailAccount[]) => Promise<void>; mcp?: (next: Config["mcpServers"], prev: Config["mcpServers"]) => void } = {};
const runners = new Map<string, SdkRunner>();
const repoOf = new Map(definitions.map((c) => [c.name, c.repoUrl === undefined ? null : (repoSlug(c.repoUrl) ?? null)]));

/** The Clots whose container holds the copy of the Claude sign-in, which is what brings plan limits. */
const ownLogins = new Set<string>();
/** Where the account is read from: the first Clot that holds the sign-in. */
const accountClot = (): string | undefined => names.find((name) => ownLogins.has(name));

// Readings of the account's usage. Kept across restarts, and decided from before any Clot drains its queue.
const meter = new UsageMeter({
  store,
  now: () => Date.now(),
  read: async () =>
    engine === "opencode"
      ? readUsage(ENGINE_CONTAINER, "/engine", account.state().state === "signed-in" ? {} : { CLAUDE_CODE_OAUTH_TOKEN: config.claudeToken })
      : runners.get(accountClot() ?? names[0]!)?.readUsage(),
});
/** What the scarce and lead-in gates say now. The usage-limit pause is each Clot's own, and is not part of it. */
const gate = () => gateAt(Date.now(), config.gates, config.timeZone, meter.snapshot());
const ticker = new GateTicker({
  meter,
  gates: config.gates,
  timeZone: config.timeZone,
  now: () => Date.now(),
  // Asked of the account, and not of the copies in the containers, which there are none of on the engine.
  canReadUsage: () => account.state().state === "signed-in",
  kickAll: () => {
    for (const clot of clots.values()) clot.kick();
  },
  wakeWorkers: () => workers.wake(),
  keepWarm: () => keeper.tick(),
});
const keeper = new CacheKeeper({
  names: () => names,
  now: () => Date.now(),
  lastTurnAt: (name) => clots.get(name)?.lastTurnAt(),
  ping: (name) => clots.get(name)?.keepWarm() ?? Promise.resolve(),
});
meter.onChange(() => {
  void bus.emit("usage.changed", {});
  ticker.recheck();
  // An idle Clot has nothing else to make it look: it starts its fresh session now.
  if (meter.rolloverWindow() !== undefined) for (const clot of clots.values()) clot.kick();
});

const spend = new SpendLog({ store, now: () => Date.now(), timeZone: config.timeZone, weeklyWarnUsd: config.spend.weeklyWarnUsd, post: (clot, text) => postLive(clot, text), gate, meter, plan: (clot) => (planOf(clot) === "chatgpt" ? pilot.hub.plan : undefined) });

/** Follows the drafts the Clots save, and before each turn tells the Clot which the user sent or deleted. Made before the Clots start, so that their first turns already check; it follows the mail accounts as they change. */
const drafts = new DraftTracker({ store, accounts: config.sources.email, lookup: draftFates, timeZone: config.timeZone, now: () => Date.now(), log: (text, error) => console.warn(text, error) });

/** Posts a note in a Clot's chat. What the daemon says there never enters the Clot's session. */
const say = async (clot: string, text: string): Promise<void> => {
  await conv.post(clot, text, { kind: "note" }).catch(() => undefined);
};
/** Like say, with what the UI draws the note from: a hand-over note shows the other Clot's icon. */
const sayWith = async (clot: string, text: string, data: Record<string, unknown>): Promise<void> => {
  await conv.post(clot, text, { kind: "note", data }).catch(() => undefined);
};
/** Like say, but a failed post throws: the spend warning is tried again when it fails. */
const postLive = async (clot: string, text: string): Promise<void> => {
  await conv.post(clot, text, { kind: "note" });
};

/** The Claude sign-in of the old engine: kept in a container of its own, with a copy in each Clot's. */
const claudeCodeAccount = new ClaudeAccount({
  ownLogins,
  home: loginHome(() => config.image),
  writeCopy: (clot, login) => writeLoginCopy(containerName(clot), login),
  runnerOf: (clot) => runners.get(clot),
  envFor: (ownLogin) => sessionEnv({ claudeToken: config.claudeToken, githubToken: githubToken(), ownLogin }),
  post: (clot, text) => {
    const to = clot ?? names[0];
    if (to !== undefined) void say(to, text);
  },
  log: (text) => console.log(text),
  ifNoneSigningIn: (job) => claudeLogin.ifIdle(job),
});
/** The same sign-in, in the same volume, where the engine uses it. */
const engineAccount = new EngineClaudeAccount({
  home: { status: () => loginStatus(ENGINE_CONTAINER), markExpired: () => markExpired(ENGINE_CONTAINER), remove: () => removeLogin(ENGINE_CONTAINER) },
  up: () => engineHasClaude && pilot.up(),
  restart: () => pilot.renew(),
  kept: { get: () => store.getState("claude-account"), set: (value) => store.setState("claude-account", value) },
  post: (clot, text) => {
    const to = clot ?? names[0];
    if (to !== undefined) void say(to, text);
  },
  log: (text) => console.log(text),
  ifNoneSigningIn: (job) => claudeLogin.ifIdle(job),
});
/** The account of whichever engine serves: what the web app shows and changes, and the gates ask. */
const ofEngine = () => (engine === "opencode" ? engineAccount : claudeCodeAccount);
/** While the sign-in goes from one to the other, neither touches it: the old one would start its container again. */
const changingHands = () => engineHasClaude !== (engine === "opencode");
const settledAccount = async () => {
  if (changingHands()) throw new Error("the Clots are moving to another engine");
  return ofEngine();
};
const account = {
  state: () => ofEngine().state(),
  prepare: async () => (await settledAccount()).prepare(),
  signOut: async () => (await settledAccount()).signOut(),
  onSignedIn: async () => (await settledAccount()).onSignedIn(),
  keepFresh: async () => {
    await claudeCodeAccount.clearLeft();
    if (!changingHands()) await ofEngine().keepFresh();
  },
};
const loginPlace = () => (engine === "opencode" ? ENGINE_CONTAINER : LOGIN_CONTAINER);
// CLOTS_DEV_LOGIN_TIMEOUTS_MS="urlMs,finishMs,checkingMs" shortens the sign-in's limits, to check a timeout without waiting 10 minutes.
const devLoginTimeouts = process.env.CLOTS_DEV_LOGIN_TIMEOUTS_MS?.split(",").map(Number);
const claudeLogin = new ClaudeLogin({
  spawn: (dir) => spawnLogin(loginPlace(), dir),
  exec: {
    killLoginProcesses: () => killLoginProcesses(loginPlace()),
    moveAttemptCredentials: (dir) => moveAttemptCredentials(loginPlace(), dir),
    removeAttemptFolder: (dir) => removeAttemptFolder(loginPlace(), dir),
  },
  onSignedIn: () => account.onSignedIn(),
  ...(devLoginTimeouts?.length === 3 && devLoginTimeouts.every((n) => n > 0) ? { timeouts: { urlMs: devLoginTimeouts[0]!, finishMs: devLoginTimeouts[1]!, checkingMs: devLoginTimeouts[2]! } } : { timeouts: LOGIN_TIMEOUTS }),
});

const rulebook = new Rulebook(config.rulebookDir, names, (file, problem) => {
  console.error(`[rulebook] ${file} is not usable: ${problem}`);
  // A Clot's own file is reported in its channel; the global file in every Clot's.
  const affected = file === "global.yaml" ? names : [file.replace(/\.yaml$/, "")];
  for (const name of affected) void say(name, `Your rules file \`${file}\` has a problem, so the last good version stays in force.\n${problem}`);
});
// A watch or webhook recipe cannot take the name of a toolkit that sources.composio names: the toolkit is its events' source.
rulebook.setReserved(config.sources.composio.map((a) => a.toolkit));
// The watches on Composio accounts share the month's polling limit with the calendars.
rulebook.setCalendarCalls(calendarPollingCalls(config.sources.composio));
rulebook.ensure();
rulebook.load();
rulebook.watch();

// The hub and `mcp_call` are made here, before the API listens and before any worker or turn can reach them.
// The daemon's MCP servers. A server that needs a login gets a link in chat, at most once an hour. They follow `mcpServers` as it changes.
/** Who hears about a server: each Clot with a recipe on it in its own file; otherwise the first Clot. */
const tellServer = async (server: string, text: string) => {
  // A Clot's own server tells that Clot alone: its notes and sign-in links are about its account.
  const only = config.mcpServers[server]?.clot;
  if (only !== undefined) return void (await say(only, text));
  const owners = [...new Set(rulebook.watches().filter((entry) => watchTarget(entry.recipe) === server && entry.recipe.account === undefined && entry.file !== "global").map((entry) => entry.file))];
  for (const name of owners.length > 0 ? owners : firstOnly()) await say(name, text);
};
const lastLink = new Map<string, number>();
const oauthLogins = new Map<string, StoredOAuth>();
/** The login of a server that uses OAuth, made when it is first needed. */
const oauthFor = (name: string): StoredOAuth | undefined => {
  const server = config.mcpServers[name];
  if (server === undefined || server.kind !== "http" || !server.oauth) return undefined;
  let login = oauthLogins.get(name);
  if (login === undefined) {
    login = new StoredOAuth({
      server: name,
      url: server.url,
      store,
      redirectUrl: `${config.publicUrl}/oauth/callback`,
      now: () => Date.now(),
      onLink: (url) => {
        if (Date.now() - (lastLink.get(name) ?? 0) < 3_600_000) return;
        lastLink.set(name, Date.now());
        void tellServer(name, `Sign in to ${name} so Clots can use it. The link works once and expires in ten minutes: ${url}`);
      },
    });
    oauthLogins.set(name, login);
  }
  return login;
};
const mcp = new McpHub({ names: Object.keys(config.mcpServers), opener: sdkOpener({ servers: () => config.mcpServers, auth: oauthFor, image: () => config.image }), tell: tellServer, server: (name) => config.mcpServers[name] });
const mcpCalls: McpCalls = new McpCalls({
  servers: () => config.mcpServers,
  hub: mcp,
  store,
  ask: (clot, payload, o) => asks.open(mcpAsk, clot, payload, { ...o, max: config.maxProposals }),
  now: () => Date.now(),
  rules: (clot) => permissionRules.forClot(clot),
});
/** The skills the user taught (per Clot and for every Clot), copied into the containers before each turn. */
const skillStore = new SkillStore("data/skills");
/** Each Clot's browser: started on demand, stopped when idle, at most `maxBrowsers` at once. */
const browsers = new BrowserManager({
  host: dockerBrowserHost({ timeZone: config.timeZone }),
  connect: connectCdp,
  store: store.browser,
  maxBrowsers: () => config.maxBrowsers,
  // Who has control is the control module's: built below, read at each state.
  control: (clot) => browserControl.view(clot),
  recording: (clot) => teach.recording(clot),
});
browsers.on("state", (state) => void bus.emit("browser.state", state));
browsers.on("frame", (frame) => void bus.emit("browser.frame", frame));
/** The tools every browser caller uses. Its activity rows are posted by the conversation service, built below: reached late. */
/** One question to Claude outside every session, for the reviewers. */
const askClaude: typeof structuredQuery = (call) => (engine === "opencode" ? reviewers.ask(call) : structuredQuery(call));
/** The checks on browser actions: local pages, keywords, then a Haiku reviewer whose cost is booked to the Clot, as the Composio reviewer's is. */
const browserChecks = new BrowserChecks({ reviewer: sdkBrowserReviewer(bookCall, askClaude), rules: (clot) => permissionRules.forClot(clot) });
/** The actions held for an open browser ask, by the ask's key: only in memory, so a restart ends those asks. */
const browserPending = new Map<string, PendingAction>();
const browserTools = new BrowserTools({
  manager: browsers,
  exec: (clot, args, input) => containerExec(clot, args, input),
  say: (clot, line) => conv.activityLine(clot, line),
  decide: (clot, input) => browserChecks.decide(clot, input),
  // The asks component is built below: reached late.
  askAction: (a) =>
    askBrowserAction(
      {
        asks,
        kind: browserAsk,
        files: store.files,
        pending: browserPending,
        workers: { wait: (id) => workers.wait(id), stopWaiting: (id) => workers.stopWaiting(id) },
        hold: (clot, key) => browsers.hold(clot, `ask:${key}`),
        release: (clot, key) => browsers.release(clot, `ask:${key}`),
      },
      a,
    ),
  tabBusy: tabBusyFrom((clot) => store.openAsks(clot)),
  refuse: (clot, caller) => browserControl.refuse(clot, caller),
  shareSkill: (clot, name) => askShareSkill({ asks, kind: skillAsk, skills: skillStore, scopeOf: (c) => skillStore.scopeOfClot(c) }, { clot, name }),
  intervene: (clot, caller, instruction, tabId) =>
    askIntervention(
      {
        asks,
        kind: interventionAsk,
        control: browserControl,
        workers: { wait: (id) => workers.wait(id), stopWaiting: (id) => workers.stopWaiting(id) },
        hold: (c, key) => browsers.hold(c, `ask:${key}`),
        release: (c, key) => browsers.release(c, `ask:${key}`),
      },
      { clot, caller, instruction, tabId, url: browsers.pageOf(clot, tabId)?.url() ?? "" },
    ),
});
/** Who has the browser. Every refused caller is resumed once when control comes back: a worker through its message path, the main session through its inbox. */
const browserControl = new BrowserControl({
  manager: browsers,
  store: store.browser,
  // Teach's recording ends whenever control comes back to the Clot, however it did.
  onRelease: (clot, _reason, intervention) => {
    teach.released(clot);
    // The user gave up an opened intervention without pressing Done (the pane closed, or control lapsed): the ask no longer waits on them.
    if (intervention) void asks.withdrawWhere<InterventionPayload>("intervention", (p) => p.clot === clot, "the user left the browser without pressing Done").catch((error) => console.error("[intervention] withdrawing an ask failed:", error));
  },
  resume: (clot, caller, text) => {
    if (caller.kind === "worker") return resumeWorker(clot, caller.id, text);
    store.enqueue({ id: `browser-control:${randomUUID()}`, clot, text: `[From the daemon] ${text}`, receivedAt: Date.now(), kind: "message" });
    clots.get(clot)?.kick();
    return undefined;
  },
});
const browserFor = {
  tools: (clot: string, caller: Parameters<typeof browserTools.for>[1], turn: { dryRun?: boolean }) => browserTools.for(clot, caller, turn),
  closeOwner: async (clot: string, owner: string) => {
    browserChecks.forget(owner);
    await browsers.closeOwner(clot, owner);
  },
  removeChecks: async (clot: string, id: string) => void (await containerExec(clot, ["rm", "-rf", `/home/clot/checks/${id}`]).catch(() => undefined)),
};

const onEngine = (clot: string): boolean => engine === "opencode" || clot === chatgptName;
const engineRunners = new Map<string, EngineRunner>();
/** Whose subscription a Clot's sessions run on. */
const planOf = (clot: string): Plan => (clot === chatgptName ? "chatgpt" : "claude");
/** Each Clot's options for a runner of the engine, which its folder is made by too. */
const pilotOptions = new Map<string, RunnerOptions>();
const testWindow = Number(process.env.CLOTS_TEST_WORKER_WINDOW);
if (testWindow > 0) console.warn(`[engine] CLOTS_TEST_WORKER_WINDOW is set: workers' models are told a window of ${testWindow} tokens, so they are compacted early. This is for tests only.`);
/** The engine. It is started only where a Clot runs on it. */
const pilot = new EnginePilot({
  planOf,
  plans: () => [...(engineHasClaude ? (["claude"] as const) : []), ...(chatgptName === undefined ? [] : (["chatgpt"] as const))],
  models: (plan) => config.models[plan],
  account: { get: () => store.getState("chatgpt-account"), set: (value) => store.setState("chatgpt-account", value) },
  sessions: store.engine,
  container: {
    state: { get: () => store.getState("engine"), set: (value) => store.setState("engine", value) },
    claude: () => (engineHasClaude ? { volume: LOGIN_VOLUME, token: config.claudeToken } : undefined),
  },
  folders: {
    pluginDirs: (name) => importer.pluginDirs(name),
    userRules: (name) => rulesPrompt(setup.guidance.rules(name)),
    mayRead: (name, file) => mayRead(pilotOptions.get(name)!, file),
    makeFolder: async (name, folder) => void (await containerExec(name, ["mkdir", "-p", folder])),
    warn: (name, warnings) => warnings.forEach((text) => console.warn(`[${name}] ${text}`)),
    ...(testWindow > 0 ? { workerWindow: testWindow } : {}),
  },
  onUp: () => {
    if (engineHasClaude) void engineAccount.started();
  },
  onState: (_state, plan) => tellEngine(plan),
  onUsage: () => void bus.emit("usage.changed", {}),
  // The chats first, the workers a few seconds apart.
  onReady: (plan) => {
    for (const [name, clot] of clots) if (onEngine(name) && planOf(name) === plan) clot.kick();
    workers.engineBack();
  },
});
/** The reviewers' questions, where the engine has Claude. */
const reviewers = new AskModel({ hub: pilot.hub, rules: [BROWSER_RULES, WRITE_RULES], ready: () => pilot.ready("claude"), write: (folder, files) => pilot.writeFolder(folder, files) });
/** What the page of a Clot says of its engine; undefined for one on the old engine, which has nothing to say. */
const engineStateOf = (clot: string): EngineStateView | undefined => {
  const now = onEngine(clot) ? pilot.state(planOf(clot)) : undefined;
  const reason = planOf(clot) === "claude" ? engineSwitch.failed() : undefined;
  return reason !== undefined && (now === undefined || now.state === "ready") ? { state: "switch-failed", reason } : now;
};
function tellEngine(plan: Plan): void {
  for (const clot of names) if (planOf(clot) === plan) void bus.emit("clot.engine", { clot, engine: engineStateOf(clot) });
}
/** Runs the turns of a Clot on whatever serves it at the time: no turn runs while that changes. */
const runnerOf = (clot: string): AgentRunner => (onEngine(clot) ? engineRunners.get(clot) : undefined) ?? runners.get(clot)!;
/** The Clots that a change of the engine moves: those on Claude. */
const movingClots = (): Map<string, MovingClot> => new Map([...clots].filter(([name]) => planOf(name) === "claude"));
/** Moves the Clots on Claude between Claude Code and the engine, when the configuration names the other one. */
const engineSwitch = new EngineSwitch({
  store,
  clots: movingClots,
  workers: { ended: (of) => workers.ended(of), move: (clot) => workers.move(clot), engineBack: () => workers.engineBack() },
  engines: {
    // No sign-in is made meanwhile.
    start: (to) =>
      claudeLogin.whileClosed(() =>
        changeEngine(to, {
          chatgpt: () => chatgptName !== undefined,
          engineHas: (claude) => void (engineHasClaude = claude),
          claudeCode: { release: () => claudeCodeAccount.release(() => stopContainer(LOGIN_CONTAINER)), signedIn: () => claudeCodeAccount.onSignedIn() },
          engine: { bring: () => pilot.bring("claude"), stop: () => pilot.stop(), start: () => pilot.start() },
        }),
      ),
    serve: async (to) => {
      engine = to;
      for (const name of movingClots().keys()) await (to === "opencode" ? claudeCodeAccount.leaveOut(name) : claudeCodeAccount.attach(name));
    },
  },
  post: (clot, text) => postLive(clot, text),
  clock: (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: config.timeZone, hour: "2-digit", minute: "2-digit" }).format(new Date(ms)),
  now: () => Date.now(),
  after: (ms, job) => void setTimeout(job, Math.min(ms, 2 ** 31 - 1)),
  onState: () => tellEngine("claude"),
});

const workers = new Workers({
  store,
  engine: { has: onEngine, ready: (clot) => pilot.ready(planOf(clot)), moving: (clot) => (planOf(clot) === "claude" ? engineSwitch.holdsWorkers() : undefined) },
  models: (clot) => ({ plan: planOf(clot), choices: config.models[planOf(clot)] }),
  // A worker's tools are its main session's shared ones, made for the turn that started it.
  promptNote: () => composioNote(config.sources.composio),
  tools: (ctx) => makeSharedTools(toolDeps, ctx),
  calls: (clot, w) => repeatCalls.gate(clot, { outsider: w.outsider, turn: workerTurnKey(w.id, w.turn), worker: { id: w.id, title: w.title, worktree: w.worktree } }),
  // A worker writes in its main session's memory folder: what it wrote is checked after its turn, as an outsider's when it or a running main-session turn carries outsider text.
  memory: {
    beforeTurn: (clot) => memory.beforeTurn(clot),
    afterTurn: (clot) => memory.afterTurn(clot),
  },
  browser: browserFor,
  // A Teach writer: its first turn is a dry run, and its report goes to its card, never to the main session.
  teach: { owns: (id) => teach.owns(id), report: (id, outcome) => teach.report(id, outcome), workerStopped: (id) => teach.workerStopped(id) },
  runnerFor: runnerOf,
  container: {
    defaultBranch: (clot) => defaultBranch(containerName(clot)),
    addWorktree: (clot, o) => addWorktree(containerName(clot), { ...o, githubToken: githubToken() }),
    removeWorktree: (clot, path) => removeWorktree(containerName(clot), path),
    worktreeExists: (clot, path) => worktreeExists(containerName(clot), path),
    sessionExists: (clot, id) => sessionExistsAsync(containerName(clot), id),
    removeSession: (clot, id) => removeSession(containerName(clot), id),
    // Asked of the worker's own checkout, which is only read.
    holdsCommit: async (clot, path, sha) => containerExec(clot, ["git", "-C", path, "merge-base", "--is-ancestor", sha, "HEAD"]).then(() => true, () => false),
  },
  advance: (slug, branch) => {
    const repoId = store.projects.repoId(slug);
    return repoId === undefined ? undefined : store.projects.advanced(repoId, branch);
  },
  yielded: (slug) => onProjectChange(slug),
  prsForBranch: (clot, branch, repo) => prsForBranch(containerName(clot), { branch, repo, githubToken: githubToken() }),
  knows: (clot) => runners.has(clot),
  repoOf: (clot) => repoOf.get(clot) ?? null,
  limit: config.maxWorkers,
  now: () => Date.now(),
  newId: randomUUID,
  random: () => randomBytes(2).toString("hex"),
  every: (ms, fn) => {
    const timer = setInterval(fn, ms);
    return () => clearInterval(timer);
  },
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  kick: (clot) => clots.get(clot)?.kick(),
  pause: async (clot, resetsAt) => clots.get(clot)?.pauseFor(resetsAt),
  announce: async (clot, turnId) => void (await conv.postWorkers(clot, turnId)),
  gate,
  timeZone: config.timeZone,
  book: (a) => spend.book(a),
});
onPullRequest = (a) => workers.onPullRequest(a);
// Database only, and before any Clot starts: their first turns can start workers.
workers.recover();

const writer = new RuleWriter({ rulebook, store });

/** Sends as the user: standing-rule replies and approved emails, each with a copy in Sent where the server does not file one. */
const sendMail = mailer({ store, transport: smtpTransport, saveSent, log: (text, error) => console.warn(text, error) });

// The kinds of ask. The email kind reads the accounts as they are now, so the first inbox added needs no restart.
const ruleAsk = ruleKind({ writer, store });
const emailAsk = emailKind({ store, accounts: () => config.sources.email, send: sendMail });
let memory: GlobalMemory;
const memoryAsk = memoryKind({
  resolve: (clot, payload, answer) => memory.resolve(clot, payload, answer),
  restore: (clot, payload) => memory.restore(clot, payload),
  inForce: (payload) => memory.inForce(payload),
  moot: (clot, payload) => memory.moot(clot, payload),
  secret: (text) => memory.holdsSecret(text),
});
/** The Clots' memory folders, written only by the daemon, each under one lock. */
const memoryFolders = new DockerMemoryFolders();
const memoryLocks = new FolderLocks();
let improvements: Improvements;
const improvementAsk = improvementKind(() => improvements);
const publicationAsk = publicationKind({ projects: () => store.projects, now: () => Date.now(), answered: () => void publisher.wakeAll() });
const mergeAsk = mergeKind(githubAccount);
const choiceAsk = choiceKind();
/** Tells a worker that waited on the user how it ended. Its turn's number is only of use to the yes to a call. */
async function resumeWorker(clot: string, id: string, text: string): Promise<void> {
  await workers.resume(clot, id, text);
}
/** A checked browser action put to the user: Allow makes the daemon do it, and every way it ends resumes the worker that waits on it. */
const browserAsk = browserKind({
  store: store.browser,
  pending: browserPending,
  resume: resumeWorker,
  release: (clot, key) => browsers.release(clot, `ask:${key}`),
  say: (clot, line) => conv.activityLine(clot, line),
  denied: (clot, urls) => browserChecks.denied(clot, urls),
});
/** A Clot asking for the user's hands in the browser: Open browser, then Done. */
/** A call on an MCP server that may change things. */
/** Calls inside a session that a permission rule asks about: on a yes the session that asked makes the call again, in the turn that is told. */
const repeatCalls: RepeatCalls = new RepeatCalls({
  store,
  ask: (clot, payload, o) => asks.open(toolAsk, clot, payload, { ...o, max: config.maxProposals }),
  // Every value of .env, and what the MCP servers are given: a command or an argument can carry one. Masking too much costs a word on a card, so none is left out.
  mask: (args) => maskSecrets(args, [...Object.values(readEnvFile(ENV_FILE)), ...Object.values(config.mcpServers).flatMap(serverSecrets)]) as Record<string, unknown>,
  now: () => Date.now(),
});
/** Every write of the permission rules, and the ask a loosening becomes. */
const permissionEdits = new PermissionEdits({ config: configStore, store });
const permissionAsk = permissionKind({ edits: permissionEdits });
const clotPermissions = new ClotPermissions({
  rules: permissionRules,
  edits: permissionEdits,
  ask: (clot, payload, o) => asks.open(permissionAsk, clot, payload, { ...o, max: config.maxProposals }),
  say: (clot, text) => say(clot, text),
});
/** A call a permission rule asks about: the session makes it again on a yes, unless a deny rule added since refuses it. */
const toolAsk = toolKind({
  calls: repeatCalls,
  tellWorker: (clot, id, text) => workers.resume(clot, id, text),
  denied: (clot: string, p: ToolPayload) => {
    const cwd = p.cwd ?? p.worker?.worktree ?? (repoOf.get(clot) ? "/workspace/repo" : "/workspace");
    const hit = applyRules(permissionRules.forClot(clot), callsOf(p.name, p.args, { cwd, worktree: p.worker?.worktree, own: p.worker ? WORKER_TOOL_SERVER : DAEMON_TOOL_SERVER }));
    return hit?.action === "deny" ? denyText(hit.entry) : undefined;
  },
});
const mcpAsk = mcpKind({ calls: { check: (clot, p) => mcpCalls.check(clot, p), execute: (o) => mcpCalls.execute(o), denied: (clot, p) => mcpCalls.denied(clot, p) } });
const interventionAsk = interventionKind({
  store: store.browser,
  control: browserControl,
  resume: resumeWorker,
  release: (clot, key) => browsers.release(clot, `ask:${key}`),
});
/** A Clot offering one of its taught skills to every Clot: Allow moves it to all/. */
const skillAsk = skillKind({ skills: skillStore, scopeOf: (c) => skillStore.scopeOfClot(c) });
/** Teach: the user records a task in the live view, a worker writes the skill from it, and a card in the chat saves it. */
const teach: Teach = new Teach({
  store: store.browser,
  manager: browsers,
  control: browserControl,
  workers: { startTeach: (clot, a) => workers.startTeach(clot, a), stop: (clot, id) => workers.stop(clot, id), statusOf: (id) => store.getWorker(id)?.status },
  skills: skillStore,
  scopeOf: (c) => skillStore.scopeOfClot(c),
  container: new DockerTeachContainer((clot, args, input, timeout) => containerExec(clot, args, input, timeout)),
  recorder: (clot) => new TeachRecorder({ manager: browsers, clot, log: (line) => console.log(line) }),
  post: async (clot, id) => void (await conv.postTeach(clot, id)),
  emit: (clot, card) => void bus.emit("teach.updated", { clot, card }),
  newId: randomUUID,
  now: () => Date.now(),
  log: (line) => console.log(line),
});
const taughtSkills = new TaughtSkills({ store: skillStore, scopeOf: (c) => skillStore.scopeOfClot(c), folders: () => new DockerSkillFolders((clot, args, input) => containerExec(clot, args, input)), hidden: (clot) => hiddenShared(store.setup, clot), project: projectable, readable: (clot, name, shared) => permitted(permissionRules.forClot(clot), skillPath(shared ? SHARED_LAYER : clot, name)) });
/** What was imported from the user's Claude Code setup. */
const importer = createImporter({
  store,
  workerRunning: (clot) => store.workersOf(clot).some((w) => w.status === "running") || clots.get(clot)?.sideRunning() === true,
  isBusy: (clot) => clots.get(clot)?.isBusy() ?? false,
  memoryFolders,
  memoryLocks,
  say,
  onImported: (e) => onboarding.imported(e.importId, e.summary),
  settingUp: (clot) => onboarding.running(clot),
  clots: () => names,
  image: () => config.image,
  firstClot,
  askUpdate: (payload) => {
    const first = firstClot();
    if (first === undefined) return Promise.resolve(false);
    return asks.open(pluginUpdateAsk, first, payload, { summary: `update the plugin ${payload.name} to ${payload.version}`, dedupe: `${payload.name}:${payload.hash}`, max: config.maxProposals }).then((answer) => answer === pluginUpdateAsk.texts.filed);
  },
  withdrawUpdate: (plugin, reason) => asks.withdrawWhere<PluginUpdatePayload>("plugin-update", (p) => p.name === plugin, reason),
});
importer.start();
const pluginUpdateAsk = pluginUpdateKind({ apply: (plugin) => importer.applyHeld(plugin) });
// Changing the configuration and restarting: asked of the user, and carried out by any Clot's tools.
const CONFIG_FILE = "clots.config.json";
const configAsk = configKind({ apply: (key, value) => applyChangeLive(configStore, liveEnv.all(), key, value) });
/** Whether any Clot has a turn running, or any worker is running. */
const turnsRunning = (): boolean => [...clots.values()].some((c) => c.isBusy()) || [...clots.keys()].some((name) => store.workersOf(name).some((w) => w.status === "running"));
/** What a restart would cut off: a turn, a worker, or a Clot being built. */
const restartBusy = (): boolean => turnsRunning() || [...creator.building.keys()].some((name) => creator.isBuilding(name));
const restartAsk = restartKind({ restartWhenIdle: (beforeExit) => restartWhenIdle({ busy: restartBusy }, beforeExit) });
const after = (ms: number, fn: () => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};
const supervisor = new Supervisor({ schedule: (ms, fn) => after(ms, fn) });
/** Tells the user about an account: in its Clot's channel, or in every Clot's channel when it is shared. */
const tellAccount =
  (account: { clot?: string }) =>
  async (text: string): Promise<void> => {
    for (const name of account.clot === undefined ? names : [account.clot]) await say(name, text);
  };

// Composio: the accounts, the one component that talks to it, and what the Clots may do through it. The
// Composio key is read here and goes nowhere else: no container, no session, no log line.
/** The first Clot's channel. */
const tellFirst = (text: string): Promise<void> => say(names[0]!, text);
/** An account's own Clot's channel, or the first Clot's for a shared account. */
const tellComposio = (account: { clot?: string }) => (text: string): Promise<void> => (account.clot === undefined ? tellFirst(text) : say(account.clot, text));
const composioMeter = new Meter({ store, now: () => Date.now(), tellFirst });
// Made whenever the Composio key exists, so the web app can list toolkits and connect the first one without a restart.
/** The key Composio is wired with in this process: one saved later takes effect at the next start. */
const composioKey = config.composioApiKey;
const composioApi = composioKey === undefined ? undefined : sdkComposioApi(composioKey);
const composio =
  composioApi === undefined
    ? undefined
    : new Composio({
        api: composioApi,
        store,
        accounts: config.sources.composio,
        skipped: skippedAccounts.map((s) => s.entry),
        publicUrl: config.publicUrl,
        tell: (account, text) => tellComposio(account)(text),
        tellFirst,
        now: () => Date.now(),
        schedule: after,
        supervisor,
        meter: composioMeter,
        recipe: (toolkit) => rulebook.composioRecipe(toolkit),
      });
let composioActions: ComposioActions | undefined;
const composioAsk = composio === undefined ? undefined : composioKind({ composio, actions: { executeWrite: (o) => composioActions!.executeWrite(o), denied: (clot, slug) => composioActions!.denied(clot, slug) } });
/** The calendars, each over its own connection. */
const calendars = new Map(config.sources.composio.filter(isCalendar).map((account) => [account.account, calendarOverComposio(composio!, account, config.timeZone)]));
const feeds = new Map<string, CalendarFeed>();
/** A change of the user's zone: each calendar is made again for it, and the undo reads the new zone. The feeds and the tool look the calendars up at each call. */
const calendarZone = (zone: string): void => {
  for (const account of config.sources.composio.filter(isCalendar)) calendars.set(account.account, calendarOverComposio(composio!, account, zone));
  calendarUndo?.setTimeZone(zone);
  for (const feed of feeds.values()) feed.setTimeZone(zone);
  if (toolDeps.calendar !== undefined) toolDeps.calendar.timeZone = zone;
};
const calendarUndo = calendars.size === 0 ? undefined : new CalendarUndo({ store, call: (account, req) => calendars.get(account)!.call(req), timeZone: config.timeZone });
const composioUndo = composio === undefined ? undefined : new ComposioUndo({ composio, store });

const asks = new Asks({
  store,
  conv,
  now: () => Date.now(),
  kick: (clot) => clots.get(clot)?.kick(),
  after,
  kinds: [ruleAsk, memoryAsk, improvementAsk, publicationAsk, mergeAsk, choiceAsk, configAsk, restartAsk, emailAsk, browserAsk, interventionAsk, skillAsk, pluginUpdateAsk, mcpAsk, toolAsk, permissionAsk, ...(composioAsk ? [composioAsk] : [])],
  emit: (type, data) => void bus.emit(type, data),
  timeoutMs: () => config.askTimeoutMinutes * 60_000,
});
// A tab closing, a tab moving to another page, or the browser stopping withdraws the asks about it. The picture on a card is kept while its ask is open.
withdrawOnBrowserEvents(browsers, asks);
withdrawInterventionOnBrowserEvents(browsers, asks);
store.files.keepIf((id) => store.openAsks().some((ask) => ask.kind === "browser" && (ask.payload as { cropFileId?: string | null }).cropFileId === id));
let composioAuthoring: ComposioAuthoring | undefined;
if (composio !== undefined && composioAsk !== undefined) {
  composioActions = new ComposioActions({
    composio,
    store,
    // The reviewer's cost is booked to the Clot the write is for, as triage.
    reviewer: sdkWriteReviewer(bookCall, askClaude),
    ask: (clot, payload, o) => asks.open(composioAsk, clot, payload, { summary: o.summary, dedupe: o.dedupe, max: 5, outsider: o.outsider }),
    say,
    now: () => Date.now(),
    rules: (clot) => permissionRules.forClot(clot),
  });
  composioAuthoring = new ComposioAuthoring({
    composio,
    api: composioApi!,
    store,
    countCall: (ctx) => composioActions!.countCall(ctx),
    meter: composioMeter,
    now: () => Date.now(),
    recipe: (toolkit) => rulebook.composioRecipe(toolkit),
    clotNames: () => [...names],
    // A shipped recipe is in no file, so nothing shadows a recipe set in one.
    recipeFile: (toolkit) => rulebook.recipeFile(toolkit)?.file || undefined,
  });
}
onPullRequest = async (a) => {
  await workers.onPullRequest(a);
  await withdrawMerges(asks, a);
  onProjectChange(a.repo);
};

/** Every Clot's tools for the configuration and for restarting. */
function daemonConfigTools(): NonNullable<ToolDeps["daemonConfig"]> {
  const readFile = () => configStore.json();
  const show = (value: unknown, max = 3000) => {
    const text = JSON.stringify(value, null, 2) ?? "not set";
    return text.length > max ? `${text.slice(0, max)}\n[cut]` : text;
  };
  return {
    get(key) {
      const read = configValue(readFile(), key);
      if ("refused" in read) return read.refused;
      return read.value === undefined ? `${key} is not set.` : show(read.value, 20_000);
    },
    async set(clot, key, value) {
      const path = parseKey(key);
      if (typeof path === "string") return `Not changed: ${path}`;
      // A service needs the public address: one not set yet is looked for before the change is checked.
      if (path[0] === "sources" || path[0] === "mcpServers") await address.find().catch(() => undefined);
      // Checked before the user is asked: they are never shown a change that cannot be saved.
      const file = readFile();
      const checked = check(file, key, value);
      if (typeof checked === "string") return checked;
      const missing = missingEnvKeys(checked.candidate, liveEnv.all());
      const filed = await asks.open(configAsk, clot, { key, value, current: getAt(file, path) }, { summary: `change ${key}`, dedupe: key, max: 3 });
      return missing.length === 0 ? filed : `${filed}\nOnce it is saved the user must add ${missing.map((k) => `\`${k}\``).join(", ")} to the \`.env\` file in ${process.cwd()}.`;
    },
    async restart(clot, reason) {
      if (process.env.INVOCATION_ID === undefined) return "Not asked: this daemon is not running as a systemd service, so nothing would start it again after it stopped. Tell the user to restart it themselves.";
      return asks.open(restartAsk, clot, { reason }, { summary: "restart the daemon", dedupe: "restart", max: 1 });
    },
  };
}

const toolDeps: ToolDeps = {
  watchBudgetProblem: (recipe) => rulebook.watchBudgetProblem(recipe),
  clapboards,
  browser: browserFor,
  rulebook,
  writer,
  asks: {
    rule: (clot, scope, edit, outsider) => askRule(asks, ruleAsk, { writer, store, max: config.maxProposals }, clot, scope, edit, outsider),
    email: (clot: string, req: SendRequest, outsider: boolean) => askEmail(asks, emailAsk, config.maxProposals, clot, req, outsider),
    merge: (clot, a, outsider) =>
      askMerge(asks, mergeAsk, { token: githubToken(), repoOf: (name) => repoOf.get(name) ?? null, workerRepos: (name) => [...new Set(store.workersOf(name).flatMap((w) => (w.prRepo === null ? [] : [w.prRepo])))] }, clot, a, outsider),
    choice: (clot, a, outsider, signal) => askChoice(asks, choiceAsk, clot, a, outsider, signal),
  },
  store,
  senders: { github_comment: githubCommentSender(githubToken) },
  say,
  handOver: (request) => handOver({ store, clots, note: sayWith }, request),
  daemonConfig: daemonConfigTools(),
  permissions: clotPermissions,
  workers,
};

/** The secrets among the values of `.env` and what the MCP servers are given: none of it is ever kept in memory or passed between Clots. */
const daemonSecrets = (): string[] => daemonSecretValues(readEnvFile(ENV_FILE), config.mcpServers);
memory = new GlobalMemory({
  store,
  folders: memoryFolders,
  locks: memoryLocks,
  clots: names,
  say,
  asks: { withdraw: (id, reason) => asks.withdraw(id, reason) },
  secrets: daemonSecrets,
});
/** The daemon's plugin (skills for the Clots), shipped in the repository next to src/. */
const PLUGIN_SOURCE = fileURLToPath(new URL("../plugin", import.meta.url));
/** Changes to the projects' own guidance: prepared from GitHub, decided on their cards, and published by one coordinator. */
const projects = new Projects({
  store,
  remote: new GithubRemote({ token: githubToken }),
  now: () => Date.now(),
  repoOf: (clot) => (names.includes(clot) ? (repoOf.get(clot) ?? null) : null),
  workers: () => names.flatMap((clot) => store.listedWorkers(clot)),
  policy: (repositoryId, target) => config.projectPublication.find((p) => p.repositoryId === repositoryId && p.target === target),
  rules: (clot) => permissionRules.forClot(clot),
  secrets: daemonSecrets,
});
const projectInspector = new ProjectInspector(projects);
toolDeps.projects = projectInspector;
const receipts = new Receipts({ store, projects, conv });
const publisher: Publisher = new Publisher({
  projects,
  policy: projects.d.policy,
  clots: () => names,
  service: { get: (ref) => improvements.get(ref), replaceProject: (ref, why) => improvements.replaceProject(ref, why) },
  ask: (clot, ask) => askPublication(asks, publicationAsk, clot, ask),
  withdrawAsks: (attempt, reason) => asks.withdrawWhere<PublicationAsk>("publication", (p) => p.attempt === attempt, reason),
  post: (clot, id, text, ref) => receipts.post(clot, id, text, ref),
  holdBranch: (slug, branch) => workers.holdBranch(slug, branch),
  // A yes that is being carried out is let finish; an open question is about a commit that is about to be another.
  merging: async (slug, number) => {
    const same = (p: MergePayload) => p.repo === slug && p.number === number;
    if (store.openAsks().some((a) => a.kind === "merge" && a.state === "busy" && same(a.payload as MergePayload))) return true;
    await asks.withdrawWhere<MergePayload>("merge", same, "an approved change is being added to the pull request");
    return false;
  },
  after,
  newId: randomUUID,
  log: (text) => console.error(`[projects] ${text}`),
});
/** What a change may write besides memory: rules, permission rules, skills, extensions and subscriptions. */
const setup = createSetup({
  store,
  folders: memoryFolders,
  locks: memoryLocks,
  memory,
  clots: names,
  rules: permissionRules,
  secrets: daemonSecrets,
  projectReadable: (clot, project) => projects.visible(clot, project),
  permissionList: () => config.permissions,
  edits: permissionEdits,
  push: (which) => liveQueries.push(which, (clot) => permissionRules.native(clot)),
  skills: skillStore,
  plugin: PLUGIN_SOURCE,
  imported: () => store.imports.rules(),
  subscriptions: {
    config: () => config,
    configStore,
    composio: () => composio,
    recipes: {
      watches: () => rulebook.watches().map(({ recipe, file }) => ({ name: recipe.name, every: recipe.every, recipe, file })),
      webhooks: () => rulebook.webhooks(),
      shadowed: (name) => rulebook.shadowed(name),
      writer,
    },
    firstClot,
  },
  denied: (clot, file) => {
    const hit = applyRules(permissionRules.forClot(clot), callsOf("Write", { file_path: `${MEMORY_ROOT}/${file}` }, { cwd: "/workspace", own: DAEMON_TOOL_SERVER }));
    return hit?.action === "deny" ? denyText(hit.entry) : undefined;
  },
});
setup.subscriptions.hold();
setup.recut();
/** Each container's copies of the shipped skills as extended, and of skills' scripts. */
const projector = new Projector({
  ...setup.skills,
  target: dockerProjection(),
  staging: "data/setup/plugin",
  idle: (clot) => !(clots.get(clot)?.isBusy() || clots.get(clot)?.sideRunning() || store.workersOf(clot).some((w) => w.status === "running")),
});
toolDeps.inspector = setup.inspector;
improvements = new Improvements({
  setup: setup.support,
  projects,
  wake: (repoId, target) => void publisher.wake(repoId, target),
  settled: (repoId, target) => publisher.settled(repoId, target),
  receipt: (ref, askId) => receipts.follow(ref, askId),
  say,
  store,
  effects: new MemoryEffects({
    store,
    folders: memoryFolders,
    locks: memoryLocks,
    memory,
    clots: names,
    // A user's deny rule over the memory folder stops an approved change too.
    denied: (clot, file) => {
      const hit = applyRules(permissionRules.forClot(clot), callsOf("Write", { file_path: `${MEMORY_ROOT}/${file}` }, { cwd: "/workspace", own: DAEMON_TOOL_SERVER }));
      return hit?.action === "deny" ? denyText(hit.entry) : undefined;
    },
  }),
  clots: names,
  now: () => Date.now(),
  secrets: daemonSecrets,
  cards: improvementCards(() => asks, improvementAsk, () => store.openAsks()),
});
toolDeps.improvements = improvements;
/** What a session that is closing is reviewed with: the same proposals, over the same folders, under the same rules. */
const audit: AuditSupport = {
  store,
  improvements,
  inspector: setup.inspector,
  setupReadable: setup.support.readable,
  inPlace: setup.inPlace,
  projects: projectInspector,
  projectReadable: (clot, project) => projects.visible(clot, project),
  projectStatus: (p) => projects.status(p)?.text,
  projectUndoes: (p) => projects.depth(p) % 2 === 1,
  deliverable: setup.deliverable,
  inventory: new Inventory({
    projectWhole: (clot, path, revision) => projectInspector.whole(clot, path, revision),
    sharedExists: (entry) => setup.sharedExists(entry),
    store,
    folders: memoryFolders,
    locks: memoryLocks,
    now: () => Date.now(),
    readable: (clot, file) => permitted(permissionRules.forClot(clot), memoryPath(file)),
    setup: setup.reviewEntries,
  }),
  rules: (clot) => permissionRules.forClot(clot),
  snapshot: (clot) =>
    takeSnapshot(
      {
        folders: memoryFolders,
        locks: memoryLocks,
        memory,
        userRules: () => rulesPrompt(setup.guidance.rules(clot)),
        extra: () => [...setup.guidance.effective(clot).entries.map((e): [string, string] => [`/guidance/${e.path}`, e.file]), ["/guidance/integrations.md", setup.subscriptions.describe()]],
      },
      clot,
    ),
  stored: (clot, file, text) => storedFor({ folders: memoryFolders, locks: memoryLocks }, clot, file, text),
};

// The UI's API: loopback only, on a port of its own (8788), refusing every request without the shared secret.
const UI_API_PORT = 8788;
const ui = new UiApi({ secret: () => uiSecret, bus });
/** The default permission rules: written into a file with none, and any added by a later release put to the user once. */
async function offerDefaults(): Promise<void> {
  await seedDefaults({
    config: configStore,
    store,
    offer: async (rules) => {
      const first = firstClot();
      if (first === undefined || onboarding.running()) return false;
      const told = await asks.open(permissionAsk, first, { op: "defaults", rules, outsider: false }, { summary: "new default permission rules", dedupe: "defaults", max: 1 });
      return told === permissionAsk.texts.filed || told === permissionAsk.texts.already;
    },
    log: (text) => console.log(text),
  }).catch((error) => console.error("[permissions] the default rules could not be set up:", error));
}
/** Says once, in the first Clot's chat, which rules of the file are not applied. */
async function tellSkippedRules(): Promise<void> {
  const skipped = permissionRules.skipped();
  for (const s of skipped) console.warn(`[permissions] the rule ${s.rule} is not applied: ${s.error}`);
  const first = firstClot();
  if (first !== undefined) await announceSkippedRules(store, skipped, (text) => conv.post(first, text, { kind: "note", holdDuringSetup: true }).then(() => undefined)).catch(() => undefined);
}
/** The scripted setup chat of a fresh install: it holds its Clot's queue and posts every one of its messages itself, with no model call. */
const onboarding = new OnboardingChat({
  store,
  conv,
  config: configStore,
  address,
  liveEnv,
  // The creator is made below, and asked only once the UI's API listens.
  creator: { create: (o) => creator.create(o), isBuilding: (name) => creator.isBuilding(name) },
  account,
  clots: () => names,
  isUp: (name) => clots.has(name),
  kick: (name) => clots.get(name)?.kick(),
  emit: (status) => {
    void bus.emit("onboarding.changed", status);
    // New default rules wait for the setup chat to end.
    if (!onboarding.running()) void offerDefaults();
  },
  composio: {
    key: composioKey,
    automatic: process.env.INVOCATION_ID !== undefined,
    check: (key) => checkComposioKey(key, sdkComposioApi),
    restart: (cancelled) => restartWhenIdle({ busy: restartBusy, cancelled }),
  },
  // Sessions started from now on get the new token; a running one keeps what it started with.
  onGithubToken: (login) => {
    clotLogin = login;
    for (const [name, runner] of runners) runner.setEnv(sessionEnv({ claudeToken: config.claudeToken, githubToken: githubToken(), ownLogin: ownLogins.has(name) }));
  },
  log: (text) => console.log(text),
});
registerClotRoutes(ui, { store, conv, asks, engine: engineStateOf, tailnetHost: tailnetHost(), config: () => config, clots: () => clots, names: () => names, now: () => Date.now(), teachCard: (id) => teach.card(id), onboarding });
registerOnboardingRoutes(ui, onboarding);
registerPermissionRoutes(ui, { rules: permissionRules, edits: permissionEdits, clots: () => names, exclusions: () => store.setup.overlays("permission").map((o) => ({ rule: o.baseId, clot: o.layer })) });
registerWorkerRoutes(ui, { store, workers: { stop: (clot, id) => workers.stop(clot, id) } });
registerClapboardRoutes(ui, { store, names: () => names, img: new ImgProxy({ dir: "data/img-cache", log: (text) => console.log(text) }), fs: dockerFs });
registerFileRoutes(ui, { files: store.files, names: () => names });
registerTeachRoutes(ui, { teach, names: () => names });
registerSkillRoutes(ui, { skills: skillStore, imports: store.imports, names: () => names });
registerBrowserRoutes(ui, { manager: browsers, control: browserControl, asks, names: () => names, workerRunning: (_clot, id) => store.getWorker(id)?.status === "running", frame: (clot, tabId) => browserTools.frame(clot, tabId) });
const nameOfClot = (param: string): string | undefined => names.find((n) => n === param || slugOf(n) === param);
registerBrowserStream(ui, {
  ports: async (clot) => browserPorts(containerName(nameOfClot(clot) ?? clot)),
  running: (clot) => browsers.isRunning(nameOfClot(clot) ?? clot),
  canInput: (clot) => browserControl.isUser(nameOfClot(clot) ?? clot),
  socketOpened: (clot) => browserControl.socketOpened(nameOfClot(clot) ?? clot),
  socketClosed: (clot) => browserControl.socketClosed(nameOfClot(clot) ?? clot),
  knowsClot: (clot) => nameOfClot(clot) !== undefined,
});
registerSettingsRoutes(ui, {
  config: configStore,
  announce: announceConfig,
  reorder: (order) => {
    names.splice(0, names.length, ...order);
  },
  removeClot: (name) => removeClotLive(name),
  building: (name) => creator.isBuilding(name),
  locked: (name) => (onboarding.running(name) ? DELETE_LOCKED : undefined),
  reaches: probe.reaches,
  accountKeys: { save: (name, value) => onboarding.saveKey(name, value), restart: () => onboarding.keyRestart() },
});
/** Takes a Clot out of the running daemon: its container stops, what waits for it is dropped. Its volumes and its chat stay. */
async function removeClotLive(name: string): Promise<void> {
  // The configuration handler and the delete route both call this: the second finds nothing left to do.
  if (!names.includes(name) && !clots.has(name)) return;
  const at = names.indexOf(name);
  if (at >= 0) names.splice(at, 1);
  const definition = definitions.findIndex((c) => c.name === name);
  if (definition >= 0) definitions.splice(definition, 1);
  clots.get(name)?.retire();
  clots.delete(name);
  runners.delete(name);
  engineRunners.delete(name);
  if (name === chatgptName) chatgptName = undefined;
  forgetChatgptClot(store, name);
  pilotOptions.delete(name);
  repoOf.delete(name);
  claudeCodeAccount.detach(name);
  importer.sync.forget(name);
  store.clearInbox(name);
  await stopContainer(containerName(name)).catch((error) => console.warn(`[${name}] its container could not be stopped:`, error));
  bus.emit("clot.state", { clot: name, state: "idle", removed: true });
}
// Connecting services: the dialog's jobs. Without a Composio key there are none, and the routes that need Composio say so.
const restartNeeded = new Set<string>();
const integrationJobs =
  composioApi === undefined || composio === undefined
    ? undefined
    : new IntegrationJobs({
        config: configStore,
        api: composioApi,
        emit: (type, data) => void bus.emit(type, data),
        now: () => Date.now(),
        newId: randomUUID,
        // A reconnect finished in the dialog: the entry did not change, so the account is told to adopt what is now connected. A new key
        // is only in the config store's account list after it is read again, which a save with nothing in it does.
        reconnected: async (id) => {
          await configStore.save({});
          composio.setAccounts(configStore.current.sources.composio, configStore.skipped.map((s) => s.entry));
          const account = composio.account(id);
          if (account !== undefined) await composio.adopt(account);
        },
        forget: async (id) => {
          const account = composio.account(id);
          return account === undefined ? "No such tool." : composio.forget(account);
        },
        log: (text) => console.log(text),
      });
// Sign-ins are watched, and an abandoned one is removed after an hour.
if (integrationJobs !== undefined) setInterval(() => void integrationJobs.tick().catch((error) => console.error("[integrations] the check failed:", error)), 3_000);
/** Whether something that needs the server to be reached from outside can be set up. */
const hasAddress = async () => (await address.find()).url !== undefined;
registerPublicAddressRoutes(ui, address);
registerIntegrationRoutes(ui, { config: configStore, hasAddress, jobs: integrationJobs, statusOf: (id) => composio?.statusOf(id) ?? "unknown", restartNeeded: (id) => restartNeeded.has(id), mcpStatus: (name) => mcp.status(name) });
registerImportRoutes(ui, {
  services: {
    config: configStore,
    clots: () => names,
    hasAddress,
    // A contained server's first start can take minutes: the answer waits only briefly.
    status: (name) => mcp.settle(name, 15_000),
    ...(integrationJobs === undefined ? {} : { catalogue: () => integrationJobs.catalogue() }),
  },
  service: importer.service,
  syncErrors: (plugin) => importer.sync.errors(plugin),
  applyHeld: async (plugin) => {
    const done = await importer.applyHeld(plugin);
    const first = firstClot();
    if (done && first !== undefined) await say(first, updatedLine(plugin, done.from, done.to));
    return done !== undefined;
  },
});
// New Clots: made from the UI, started here once. A Clot whose create is in progress is not started again by anything else.
const icons = new IconStore("data/icons");
const creator: ClotCreator = new ClotCreator({
  config: configStore,
  ...(integrationJobs === undefined ? {} : { tools: integrationJobs }),
  token: githubToken,
  start: async (def, step) => {
    if (!definitions.some((c) => c.name === def.name)) {
      definitions.push(def);
      names.push(def.name);
      repoOf.set(def.name, repoSlug(def.repoUrl) ?? null);
    }
    step(def.repoUrl === undefined ? "building" : "cloning");
    try {
      await startClot(def);
    } catch (error) {
      const at = names.indexOf(def.name);
      if (at >= 0) names.splice(at, 1);
      const d = definitions.findIndex((c) => c.name === def.name);
      if (d >= 0) definitions.splice(d, 1);
      clots.delete(def.name);
      repoOf.delete(def.name);
      claudeCodeAccount.detach(def.name);
      throw error;
    }
    step("starting");
  },
  emit: (e) => void bus.emit("clot.build", e),
  // Edit with another repository: a fresh workspace volume, the container moved onto it, the Clot started again on it.
  busy: (name) => {
    if (clots.get(name)?.isBusy()) return MOVE_BUSY.working(name);
    if (store.listedWorkers(name).length > 0) return MOVE_BUSY.workers(name);
    return undefined;
  },
  reclone: async (def, step, commit) => {
    const definition = definitions.find((c) => c.name === def.name);
    if (definition === undefined) throw new Error(`${def.name} is not running`);
    step("cloning");
    // The Clot's session on its old workspace, rolled over onto a recap before the swap and holding its drain until the move has ended.
    let rolled: Clot | undefined;
    try {
      await recloneWorkspace({
        clot: def.name,
        image: config.image,
        repoUrl: def.repoUrl,
        githubToken: githubToken(),
        // A Clot with no repository takes its workspace's files with it; its memory is in a volume of its own, the same after.
        adopt: def.adopt === true,
        // The files are copied and the clone has worked. A resumed session keeps its system prompt and working directory, so the Clot gets a new one
        // from a recap, written on the old runner while the old workspace is still the Clot's. A recap that fails ends the move here.
        beforeSwap: async () => {
          if (!def.adopt) return;
          step("building");
          const clot = clots.get(def.name);
          if (clot === undefined) throw new Error(`${def.name} is not running`);
          const began = await clot.beginMove();
          if (!began.ok) throw new Error(began.error);
          rolled = clot;
        },
        // After the container is swapped. The old container waits until this has worked; a failure puts it back, so the runtime state goes back too.
        after: async () => {
          step("starting");
          const prior = { clot: clots.get(def.name), runner: runners.get(def.name), repo: repoOf.get(def.name), slugs: [...repoToClot].filter(([, clot]) => clot === def.name).map(([slug]) => slug) };
          for (const slug of prior.slugs) repoToClot.delete(slug);
          repoOf.set(def.name, repoSlug(def.repoUrl) ?? null);
          try {
            // The definition (the object the configuration holds too) keeps its old repository until the new one is saved.
            await startClot({ ...definition, repoUrl: def.repoUrl });
            await commit();
            // The object the new one replaced holds its drain for good: whoever waits for it, such as a switch, goes on.
            prior.clot?.retire();
          } catch (error) {
            for (const [slug, clot] of repoToClot) if (clot === def.name) repoToClot.delete(slug);
            for (const slug of prior.slugs) repoToClot.set(slug, def.name);
            if (prior.repo === undefined) repoOf.delete(def.name);
            else repoOf.set(def.name, prior.repo);
            if (prior.clot === undefined) clots.delete(def.name);
            else clots.set(def.name, prior.clot);
            if (prior.runner === undefined) runners.delete(def.name);
            else runners.set(def.name, prior.runner);
            throw error;
          }
          definition.repoUrl = def.repoUrl;
        },
      });
    } catch (error) {
      // The Clot carries on as it was, in its new session: its messages that waited run now.
      rolled?.endMove();
      throw error;
    }
  },
  onReady: async (name, repo) => {
    // A Clot with no repository has no webhook to set up and no branch to push: its checklist is the Claude sign-in and its tools.
    // A project Clot hears from GitHub only at a public address: one not set yet is looked for before its checklist names it.
    if (repo !== undefined) await address.find().catch((error) => console.warn(`[config] the public address could not be looked for: ${error instanceof Error ? error.message : String(error)}`));
    if (repo === undefined) await conv.post(name, noRepoReadyText(name), { kind: "onboarding", data: {} });
    else {
      const { text, data } = onboardingMessage({ name, repo, webhookUrl: `${config.publicUrl}/webhooks/github` });
      await conv.post(name, text, { kind: "onboarding", data });
    }
    // The setup chat's build card for its project Clot is then done.
    await onboarding.onClotReady(name);
  },
});
registerClaudeLoginRoutes(ui, { login: claudeLogin, account });
registerModelRoutes(ui, {
  config: configStore,
  announce: announceConfig,
  claudeWindows: () => {
    const { fiveHour, sevenDay } = meter.snapshot();
    return [...(fiveHour ? [{ minutes: 300, percent: fiveHour.percent, resetsAt: fiveHour.resetsAt / 1000 }] : []), ...(sevenDay ? [{ minutes: 10_080, percent: sevenDay.percent, resetsAt: sevenDay.resetsAt / 1000 }] : [])];
  },
  chatgpt: () => {
    const on = pilot;
    const mine = chatgptName;
    if (mine === undefined) return undefined;
    const open = () => on.hub.plan.filter((one) => one.resetsAt * 1000 > Date.now()).map((one) => ({ ...(one.minutes === undefined ? {} : { minutes: one.minutes }), percent: one.usedPercent, resetsAt: one.resetsAt }));
    return { clot: mine, state: () => on.state("chatgpt"), up: () => on.up(), ready: () => on.ready("chatgpt"), windows: open, email: () => on.email(), login: on.login, signOut: () => on.signOut() };
  },
});
registerGithubSuggestRoutes(ui, { token: githubToken });
registerClotAdminRoutes(ui, {
  creator,
  icons,
  config: configStore,
  webhookSecret: () => config.webhookSecret,
  webhookUrl: () => (config.publicUrl === "" ? undefined : `${config.publicUrl}/webhooks/github`),
  retryProject: (name) => onboarding.retryProject(name),
  resetWebhook: (name) => {
    const repo = repoOf.get(name);
    if (repo) resetWebhook(store, repo);
  },
  onboarding: async (name) => {
    const repo = repoOf.get(name);
    const tools = config.sources.composio.filter((a) => a.clot === name).map((a) => ({ id: `${a.toolkit}:${a.account}`, active: store.composio.account(composio?.userOf(a) ?? "")?.status === "active" }));
    const claude = account.state();
    return checklist({ marks: store, repo: repo ?? null, ...(repo && config.publicUrl !== "" ? { reachable: await answersNow(config.publicUrl) } : {}), tools, hasPullRequest: store.workersOf(name).some((w) => w.prNumber !== null), signedIn: claude.state === "signed-in", email: claude.state === "signed-in" ? claude.email : undefined });
  },
});
// A Clot added to the file by hand starts; one taken out stops. One made from the UI is started by its create, and one deleted from it was stopped by its delete.
configStore.onChange(["clots"], async (next, prev) => {
  const change = diffClots(prev.clots, next.clots);
  for (const name of change.testCommandChanged) {
    const c = next.clots.find((x) => x.name === name)!;
    const definition = definitions.find((x) => x.name === name);
    if (definition !== undefined) definition.testCommand = c.testCommand;
    runners.get(name)?.setTestCommand(c.testCommand); engineRunners.get(name)?.setTestCommand(c.testCommand);
  }
  // A repository changed by hand leaves the workspace on the old one: the Edit page in Manage Clots re-clones, and marks the Clot as being built while it does.
  for (const name of change.repoChanged.filter((n) => !creator.building.has(n))) console.warn(`[${name}] its repoUrl was changed in the file: the workspace still holds the old repository. Use Edit in Settings > Manage Clots to move it to the new one.`);
  for (const c of next.clots) {
    if (names.includes(c.name) || creator.building.has(c.name)) continue;
    definitions.push(c);
    names.push(c.name);
    repoOf.set(c.name, repoSlug(c.repoUrl) ?? null);
    void startClot(c).catch((error) => console.error(`[${c.name}] could not be started:`, error));
  }
  for (const name of [...names]) if (!next.clots.some((c) => c.name === name) && !creator.building.has(name)) await removeClotLive(name);
});
// What a change reaches at once; the rest of the keys are read at startup and the store reports them as waiting for a restart. Registered here,
// before the parts built later exist: a part that does not exist yet is built from the configuration as it is then, so nothing is missed.
registerLiveConfig(configStore, {
  // What was offered under the old setting is shown again; what is approved is held to the new one at its next look.
  projectPublication: () => {
    void improvements.refreshProjects().catch((error) => console.error("[projects] refreshing project cards failed:", error instanceof Error ? error.name : error));
    void publisher.wakeAll();
  },
  maxWorkers: (limit) => workers.setLimit(limit),
  maxBrowsers: () => browsers.limitChanged(),
  rolloverPercent: (rolloverPercent) => {
    for (const clot of clots.values()) clot.configure({ rolloverPercent });
  },
  timeZone: (zone) => {
    for (const clot of clots.values()) clot.configure({ timeZone: zone });
    ticker.configure({ timeZone: zone });
    spend.configure({ timeZone: zone });
    workers.setTimeZone(zone);
    drafts.configure({ timeZone: zone });
    calendarZone(zone);
  },
  gates: (gates) => ticker.configure({ gates }),
  spend: (s) => spend.configure({ weeklyWarnUsd: s.weeklyWarnUsd }),
  hold: (hold) => late.pipeline?.setHold(hold),
  email: async (accounts) => void (await late.email?.(accounts)),
  publicUrl: (url) => {
    composio?.setPublicUrl(url);
    // A sign-in link made for the old address would come back to nowhere. A server already signed in keeps its tokens.
    const unfinished: string[] = [];
    for (const [name, server] of Object.entries(config.mcpServers)) {
      if (server.kind !== "http" || !server.oauth) continue;
      oauthLogins.delete(name);
      lastLink.delete(name);
      if (store.getState(`oauth:${name}:tokens`) !== undefined) continue;
      forgetOAuth(store, name);
      unfinished.push(name);
    }
    if (unfinished.length > 0) mcp.setServers(Object.keys(config.mcpServers), unfinished);
    console.log(`[events] public at ${url === "" ? "no address" : url}`);
  },
  mcpServers: async (next, prev) => late.mcp?.(next, prev),
  // Not waited for: a session slow to take them holds up neither the save nor the page that made it.
  permissions: () => {
    void liveQueries.push("all", (clot) => permissionRules.native(clot));
    void tellSkippedRules();
    void publisher.wakeAll();
  },
});
registerPushRoutes(ui, { push, subscriptions: store.push, publicKey: () => liveEnv.get("VAPID_PUBLIC_KEY") ?? "", now: () => Date.now() });
registerPrefsRoutes(ui, { store, emit: (prefs) => void bus.emit("config.changed", { ui: prefs }) });
// The worker card follows each worker's state: any change tells the UI which turn's card to refetch.
store.onWorkerChange((w) => {
  if (w.turnId !== null) bus.emit("workers.updated", { clot: w.clot, turnId: w.turnId });
});
// The chat shows a session that is closing, and until when it waits for answers.
store.audit.onChange((clot) => bus.emit("clot.closing", { clot, closing: closingOf(store, clot) }));
// Whether the setup chat runs is decided before anything can reach the first Clot: a message typed while it starts must not end it.
onboarding.decide();
try {
  await ui.listen(UI_API_PORT);
  console.log(`[ui] the web app's API is listening on http://127.0.0.1:${UI_API_PORT}`);
} catch (error) {
  console.error(`[ui] the UI API could not start on port ${UI_API_PORT}:`, error);
  process.exit(1);
}


/** The Clots share one GitHub account; its login is what marks an event as caused by a Clot. */
const repoToClot = new Map<string, string>();

// Only one place may use the Claude sign-in: a container that a stopped switch left with it is ended first, and a daemon that cannot
// see to that does not start. Starting the engine holds nothing up.
await stopContainer(engine === "opencode" ? LOGIN_CONTAINER : ENGINE_CONTAINER);
if (engine === "opencode" || chatgptName !== undefined) pilot.start();
const tidyEngine = () => void pilot.tidy((id) => store.usesSession(id)).catch((error) => console.error("[engine] deleting old sessions failed:", error));
setTimeout(tidyEngine, 10 * 60_000).unref();
setInterval(tidyEngine, 24 * 60 * 60_000).unref();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void pilot.shutdown().finally(() => process.exit(0)));

async function startClot(c: (typeof definitions)[number]): Promise<void> {
  console.log(`[${c.name}] preparing container`);
  const login = await ensureContainer({ clot: c.name, image: config.image, repoUrl: c.repoUrl, githubToken: githubToken() });
  if (login) clotLogin = login;
  // Once for each Clot: its memory from the home volume into the folder only the daemon writes.
  try {
    const left = await memoryFolders.migrate(c.name, c.repoUrl === undefined ? "/workspace" : "/workspace/repo");
    if (left.length > 0) await say(c.name, `I moved my memory to a folder only the daemon can write. I left out what was not a plain file there: ${left.map((name) => `\`${name}\``).join(", ")}.`);
  } catch (error) {
    console.error(`[${c.name}] moving its memory failed; it is tried again at the next start:`, error instanceof Error ? error.message : error);
  }
  // The daemon's own skills, as extended, go into every container at every start, so they change with the daemon. A failed copy
  // is logged: the Clot starts without them.
  await projector.project(c.name, true);
  // The imported plugins go in at every start too: the folder is in the container's own layer.
  await importer.atStart(c.name);
  if (c.repoUrl !== undefined) repoToClot.set(repoSlug(c.repoUrl)!, c.name);
  // A session a `docker exec` kept alive past the last daemon must not run beside the one resumed now.
  if (!onEngine(c.name)) await killStrayClaude(containerName(c.name));
  // Nothing waits between this and the runner being kept, so a sign-in made meanwhile reaches it.
  // On the engine no session of its own is Claude's, and its commands run where the login would be: the container gets none.
  let placed = engine;
  await (onEngine(c.name) ? claudeCodeAccount.leaveOut(c.name) : claudeCodeAccount.attach(c.name));
  const ownLogin = ownLogins.has(c.name);
  console.log(`[${c.name}] ${onEngine(c.name) ? "runs on the engine, with no Claude sign-in in its container" : `signing in with ${ownLogin ? "the Claude sign-in" : "the token from .env"}`}`);
  const options: RunnerOptions = {
    clot: c.name,
    env: sessionEnv({ claudeToken: config.claudeToken, githubToken: githubToken(), ownLogin }),
    testCommand: c.testCommand,
    pluginDirs: () => importer.pluginDirs(c.name),
    userRules: () => rulesPrompt(setup.guidance.rules(c.name)),
    revoked: (tool, input) => projector.revoked(c.name, tool, input),
    // A Clot with no repository has no clone to start in, and a system prompt that names no project.
    ...(c.repoUrl === undefined ? { cwd: "/workspace", systemPrompt: NO_REPO_SYSTEM_PROMPT + composioNote(config.sources.composio) } : config.sources.composio.length > 0 ? { systemPrompt: CLOT_SYSTEM_PROMPT + composioNote(config.sources.composio) } : {}),
    onRateLimit: (state) => meter.observe(state),
    onAuthError: () => claudeCodeAccount.onAuthError(c.name),
    afterTool: (toolName, toolInput) => clapboards.afterTool(c.name, toolName, toolInput),
    clapboardPathOk: (path) => clapboards.pathOk(c.name, path),
    permissions: { rules: () => permissionRules.forClot(c.name), native: () => permissionRules.native(c.name), live: liveQueries },
  };
  // Both are made, whichever serves now: a switch changes which one the turns go to.
  const runner = new SdkRunner(options);
  runners.set(c.name, runner);
  const { env: _env, onRateLimit, ...shared } = options;
  // Only Claude's plan is what the meter reads and the gates go by.
  const ownPlan = planOf(c.name) !== "claude";
  const engineOptions: RunnerOptions = { ...shared, ...(ownPlan ? {} : { onRateLimit, onAuthError: () => engineAccount.onAuthError(c.name) }), env: { get GH_TOKEN() { return githubToken(); } } };
  pilotOptions.set(c.name, engineOptions);
  engineRunners.set(c.name, pilot.runner(engineOptions));
  let started = false;
  const clot = new Clot({
    name: c.name,
    store,
    conv,
    runner: {
      get stableKeys() { return runnerOf(c.name).stableKeys; },
      startTurn: (request) => runnerOf(c.name).startTurn(request),
      rewindSession: (session, prompt) => runnerOf(c.name).rewindSession!(session, prompt),
    },
    audit,
    workerLines: (name) => workers.lines(name),
    workers: { stop: (clot, id) => workers.stop(clot, id) },
    asks: { withdraw: (id, reason) => asks.withdraw(id, reason) },
    onLimit: (resetsAt) => (ownPlan ? workers.holdSpent(c.name, resetsAt) : workers.onLimit(resetsAt)),
    // The pipeline may not exist yet for a pause that ran out while the daemon was down: its own resume takes those up.
    onResume: (name) => void late.pipeline?.judgeWaiting(name),
    keepWarmLog: (name, text) => console.log(`[${name}] keep-warm: ${text}`),
    timeZone: config.timeZone,
    // Claude's usage says nothing of a Clot on another plan.
    ...(ownPlan ? {} : { gate }),
    held: () => onboarding.running(c.name) || (!ownPlan && engineSwitch.holdsChats()) || (onEngine(c.name) && !pilot.ready(planOf(c.name))),
    onEngine: () => onEngine(c.name),
    mainModel: () => config.models[planOf(c.name)].main,
    spend: { book: (a) => spend.book(a), report: (name) => spend.report(name) },
    widgets: { check: checkWidgets, snapshot: (clot, path, kind) => snapshotFile({ clot, path, fs: dockerFs, store: store.files, image: kind === "image" }) },
    rolloverPercent: config.rolloverPercent,
    ...(ownPlan ? {} : { usageRollover: () => meter.rolloverWindow() }),
    now: () => new Date(),
    newId: randomUUID,
    schedule: (ms, fn) => void setTimeout(fn, ms),
    // After each Clot's turns, and once at its start, its global memories are looked at.
    onTurnEnd: async (name: string) => {
      await memory.afterTurn(name);
      // Project memories held for this Clot go in once at its start, after its global memories; later ones before its next turn.
      if (!started) {
        started = true;
        await importer.afterStart(name);
      }
    },
    beforeTurn: async (name) => {
      await account.keepFresh().catch((error) => console.warn(`[${name}] the Claude sign-in could not be checked:`, error));
      await drafts.check(name);
      await memory.beforeTurn(name);
      await taughtSkills.beforeTurn(name);
      await projector.project(name);
      await importer.beforeTurn(name);
      // The main session cannot pull, so the daemon keeps its clone on the latest default branch. Old code is better than none.
      if (repoOf.get(name)) await refreshMainCheckout(containerName(name), githubToken()).catch((error) => console.warn(`[${name}] refreshing the clone failed; reading the code as it was:`, error));
    },
    memory: { list: (name) => memory.list(name), undo: (commandId) => memory.undo(commandId) },
    memoryReady: (name) => memory.ready(name),
    permissions: {
      list: (name) => clotPermissions.list(name),
      undo: async (name) => {
        const done = await permissionEdits.undo(name);
        return done.ok ? done.text : done.error;
      },
    },
    ...(calendarUndo ? { calendar: calendarUndo } : {}),
    ...(composioUndo && composio ? { composio: { undo: (clot: string) => composioUndo.undo(clot), reconnect: (name: string) => composio.reconnect(name) } } : {}),
    makeTools: (ctx) => makeTools(toolDeps, ctx),
    calls: (name, turn) => repeatCalls.gate(name, { outsider: turn.outsider, turn: mainTurnKey(turn.row) }),
    reportHandoff: (id, text, outsider) => reportHandoff({ store, clots, note: sayWith }, id, text, outsider).catch((error) => console.error(`[${c.name}] reporting a hand-over failed:`, error)),
    roster,
    standingFor: (name, event) => matchStanding(rulebook.standingFor(name), event, event.kind === "batch" ? store.eventsMergedInto(event.id) : []),
    rules: {
      list: (name) => showRules(toolDeps, name),
      undo: (name) => {
        const done = writer.undo(name);
        return done.ok ? `${done.summary} (\`${done.file}.yaml\`)` : done.reason;
      },
    },
  });
  clots.set(c.name, clot);
  // The engine may have changed while this one was made, when a switch did not know of it yet: its container holds the copy only on the old one.
  while (engine !== placed) {
    placed = engine;
    await (onEngine(c.name) ? claudeCodeAccount.leaveOut(c.name) : claudeCodeAccount.attach(c.name));
  }
  // A memory change a stop caught half-way is finished before anything of the Clot's queue runs.
  await improvements.reconcile(c.name);
  await clot.init();
  console.log(`[${c.name}] ready`);
}
// The permission rules are in place before any Clot runs a turn.
await offerDefaults();
// The sign-in is read, and renewed if it ran out while the daemon was off, before any Clot is given its copy. One that cannot be read is tried again later.
// The engine reads its own once it is up.
if (engine === "claude-code") await account.prepare().catch((error) => console.warn("[claude] the sign-in could not be read:", error));
await account.keepFresh();
setInterval(() => void account.keepFresh().catch((error) => console.error("[claude] keeping the sign-in fresh failed:", error)), 60_000);
for (const c of [...definitions]) {
  await startClot(c);
  // The setup chat posts its card, or posts it again after a restart, once its Clot runs.
  if (c.name === onboarding.status().clot) await onboarding.start();
}
// A project Clot the setup chat made may have come up with no one to say so.
for (const name of [...clots.keys()]) await onboarding.onClotReady(name);

// Every Clot is ready: the workers' queue starts, after a check of their worktrees and pull requests.
await workers.startUp();
// Where the configuration names the other engine, the Clots move to it from here on, beside all else.
void engineSwitch.switchEngine(config.engine).catch((error) => console.error("[engine] moving the Clots failed; it is tried again at the next start:", error));
// Plugin updates are checked from now on, the first a minute later, holding nothing up.
importer.startUpdates();
// Browsers still running from before the restart count against the limit and get their idle timers.
await browsers.adopt(names);
browserControl.restore();
// A recording lived only in memory: its card says it was lost, and the user's control returns.
teach.recover();

// The gate's clock: once now, then every minute.
if (account.state().state !== "signed-in") console.log("[usage] nobody is signed in to Claude, so the five-hour usage is read from turns only");
await ticker.tick();
setInterval(() => void ticker.tick(), 60_000);

// What a stop caught half-way is closed, and asks that can no longer be answered are withdrawn: now,
// then every hour. Deadlines are scheduled once the Clots can take what they hand over.
await connectorsGone({ store, asks, first: firstClot, post: (clot, text) => postLive(clot, text) });
await asks.sweep(true);
asks.startTimers();
/** Cards that could not be posted, and memory folders that could not be written, are tried again each minute. */
const tendMemory = () => {
  void improvements.repair().catch((error) => console.error("[memory] putting proposal cards up again failed:", error));
  void memory.replicate().catch((error) => console.error("[memory] writing memory folders failed:", error));
  // A change a service has yet to take is looked at again, outside every Clot's start.
  void improvements.resume().catch((error) => console.error("[setup] finishing a change failed:", error));
};
tendMemory();
setInterval(tendMemory, 60_000);
// Approved project changes go on from what GitHub says now, whatever a stop cut off. No Clot's start waits for it.
onProjectChange = (repo) => void publisher.wakeAll(repo);
void publisher.start().catch(() => console.error("[projects] taking up what was being published failed"));
setInterval(() => void asks.sweep(false).catch((error) => console.error("[asks] the hourly sweep failed:", error)), 60 * 60_000);
// What the connected services can send, for a review, which reads only what is cached: once the accounts are up, then hourly.
setTimeout(() => void setup.subscriptions.refresh(), 60_000).unref();
setInterval(() => void setup.subscriptions.refresh(), 60 * 60_000);

// Once per distinct problem, kept across restarts; an entry that is fixed or removed is forgotten.
void announceSkipped(store, configStore.skipped, tellFirst).catch(() => undefined);
void tellSkippedRules();

if (clotLogin === "") console.warn("[events] could not read the Clots' GitHub login; events the Clots cause themselves will not be recognised");
else console.log(`[events] the Clots act on GitHub as ${clotLogin}`);

// Sources. Each sets up its intake path, its enricher, its way of sending and its listeners here.
const enrichers: Record<string, Enricher> = { github: inlineCommentReader(githubToken) };
const insertEvent = (event: ClotEvent) => store.insertEvent(event);

// Email: one connection per watched mailbox, held open and reopened when it drops. They follow sources.email as it changes: a new account
// connects, a changed one reconnects, a removed one disconnects; the Clots' email tools appear with the first account and go with the last.
/** Every address of every configured account: mail from any other is an outsider's. One array, updated in place, that the listeners and the calendar feeds read. */
const ownAddresses: string[] = [];
const emailSync = new EmailSync({
  start: (account, mailbox) => {
    const listener = new MailboxListener({ account, mailbox, client: () => imapflowClient(account), store, deliver, now: () => Date.now(), ownAddresses });
    const stop = supervisor.start({ name: `email ${account.account} (${mailbox})`, everyMs: 0, tell: tellAccount(account), run: (ready) => listener.run(ready) });
    return {
      stop: async () => {
        stop();
        await listener.stop();
      },
    };
  },
  log: (text) => console.log(text),
});
async function applyEmail(accounts: EmailAccount[]): Promise<void> {
  ownAddresses.splice(0, ownAddresses.length, ...accounts.flatMap((a) => [a.address, ...a.addresses]));
  drafts.configure({ accounts });
  if (accounts.length > 0) {
    toolDeps.email = { accounts, save: saveDraft };
    toolDeps.senders.email_reply = emailReplySender({ accounts, store, send: sendMail });
  } else {
    delete toolDeps.email;
    delete toolDeps.senders.email_reply;
  }
  await emailSync.apply(accounts);
}
late.email = applyEmail;
await applyEmail(config.sources.email);

// Composio: Stripe, Linear, Notion, the calendar and any other toolkit (PostHog's mapping is a recipe the daemon ships). One path takes every delivery;
// each source keeps its enricher and its way of sending, now over Composio's tools. Notion's events still come on
// its own path, since Composio's Notion triggers need an OAuth app (spec section 9).
let recipeEnrich: Enricher | undefined;
if (composio !== undefined) {
  composioIntake = composioHandler({
    composio,
    secret: () => store.getState(WEBHOOK_SECRET_KEY),
    mappers: { linear: linearMapper, stripe: stripeMapper, generic: genericMapper },
    insertEvent,
    now: () => Date.now(),
    meter: composioMeter,
    recipe: (toolkit) => rulebook.composioRecipe(toolkit),
    keep: (d) => store.composio.keepDelivery(d),
    transaction: (fn) => store.inTransaction(fn),
  });
  // A Composio recipe's reads give an event its actor and title before it is routed; a changed `identity` is learned again.
  const recipeReads = new RecipeReads({ composio, used: (managed) => composioMeter.used(managed), cached: (a, t, h, n) => store.composio.cachedRead(a, t, h, n), keep: (a, t, h, d, n) => store.composio.keepRead(a, t, h, d, n), now: () => Date.now() });
  recipeEnrich = recipeEnricher({ reads: recipeReads, composio, recipe: (toolkit) => rulebook.composioRecipe(toolkit), delivery: (eventId) => store.composio.deliveryByEvent(eventId) });
  const recipesChanged = () => [...new Set(configStore.current.sources.composio.map((a) => a.toolkit).filter((t) => !isBuiltinToolkit(t)))].forEach((toolkit) => composio.recipeChanged(toolkit));
  rulebook.onLoad(recipesChanged);
  recipesChanged();
  const has = (toolkit: string) => config.sources.composio.some((a) => a.toolkit === toolkit);
  if (has("stripe")) enrichers.stripe = stripeEnricher(composio);
  if (has("linear")) {
    enrichers.linear = linearEnricher(composio);
    toolDeps.senders.linear_comment = linearCommentSender(composio);
  }
  for (const account of config.sources.composio.filter((a): a is NotionAccount => a.toolkit === "notion")) {
    handlers.set(`/webhooks/notion/${account.account}`, notionHandler(account, { store, now: () => Date.now(), botId: () => composio.identity(account), log: (text) => console.log(text) }));
  }
  if (has("notion")) {
    enrichers.notion = notionEnricher(composio);
    toolDeps.senders.notion_comment = notionCommentSender(composio);
  }

  // Calendar: each feed polled for reminders, and read for calendar_list. Nothing is polled until the account has signed in.
  for (const account of config.sources.composio.filter(isCalendar)) {
    const feed = new CalendarFeed({ account, timeZone: config.timeZone, store, deliver: (event) => deliver(event), now: () => Date.now(), ownAddresses, source: { list: (from, to) => calendars.get(account.account)!.list(from, to) } });
    feeds.set(account.account, feed);
    const connected = () => store.composio.account(composio.userOf(account))?.status === "active";
    supervisor.start({ name: `calendar ${account.account}`, everyMs: account.pollMinutes * 60_000, tell: tellComposio(account), run: async () => (connected() ? feed.poll() : undefined) });
  }
  if (feeds.size > 0) {
    toolDeps.calendar = {
      accounts: config.sources.composio.filter(isCalendar),
      timeZone: config.timeZone,
      now: () => Date.now(),
      list: (account, from, to) => feeds.get(account)!.list(from, to),
      call: (account, req) => calendars.get(account)!.call(req),
      connected: (account) => store.composio.account(`googlecalendar:${account}`)?.status === "active",
    };
  }
  toolDeps.composioHub = composioHub(composio);
  toolDeps.composioAuthoring = composioAuthoring;
  toolDeps.composio = {
    find: (ctx, a) => composioActions!.find(ctx, a),
    run: (ctx, a) => composioActions!.run(ctx, a),
    countCall: (ctx) => composioActions!.countCall(ctx),
    hasAccount: (name) => composio.account(name) !== undefined && name.includes(":"),
    accountNames: () => composio.accounts().map((a) => composio.userOf(a)),
  };
}
// A change to sources.composio from the web app or by hand applies live for a generic toolkit; the built-in ones and the mail accounts
// keep their startup wiring, and say so (the save's answer names sources as needing a restart).
configStore.onChange(
  ["sources"],
  sourcesApplier({
    composio,
    skipped: () => configStore.skipped.map((s) => s.entry),
    restartNeeded,
    emailLive: true,
    log: (text) => console.log(text),
    onToolkits: (accounts, change) => {
      rulebook.setReserved(accounts.map((a) => a.toolkit));
      rulebook.setCalendarCalls(calendarPollingCalls(accounts));
      for (const toolkit of new Set([...change.added, ...change.changed].map((id) => id.split(":")[0]!).filter((t) => !isBuiltinToolkit(t)))) composio?.recipeChanged(toolkit);
      // A Clot's system prompt is fixed when it starts, so a new account reaches it as a note at its next turn.
      for (const id of change.added) {
        const account = accounts.find((a) => `${a.toolkit}:${a.account}` === id);
        if (account === undefined) continue;
        const text = `A new Composio account was connected: ${id} (${account.audience}). composio_find and composio_run reach it; a read always works, a write follows the audience's rules.`;
        for (const clot of account.clot === undefined ? firstOnly() : [account.clot]) store.addNote(clot, text);
      }
    },
  }),
);

// Last, with the live handler for `sources` in place: the webhook, each account and the daily check start as jobs of their own.
composio?.start();
setup.subscriptions.open();
void setup.subscriptions.refresh().then(() => improvements.resume()).catch((error) => console.error("[setup] finishing a change failed:", error));
handlers.set("/oauth/callback", oauthCallbackHandler({ store, now: () => Date.now(), finish: (server, code) => mcp.finishLogin(server, code) }));
/** The Clots' MCP tools exist while there is a server. */
function syncMcpTools(): void {
  if (Object.keys(config.mcpServers).length === 0) delete toolDeps.mcp;
  else toolDeps.mcp = { describe: (clot) => mcp.describe(clot), listTools: (server) => mcp.listTools(server), callTool: (server, tool, args) => mcp.callTool(server, tool, args), calls: mcpCalls, servers: () => config.mcpServers };
}
/** A server the daemon has not seen before is pointed out to the Clots, which may propose a recipe for it. */
function noteNewServers(): void {
  const servers = Object.keys(config.mcpServers);
  const known = new Set(JSON.parse(store.getState("mcp-known-servers") ?? "[]") as string[]);
  for (const name of servers.filter((server) => !known.has(server))) {
    const server = config.mcpServers[name]!;
    for (const clot of server.clot === undefined ? firstOnly() : [server.clot]) store.addNote(clot, newServerNote(name, server.callable));
  }
  store.setState("mcp-known-servers", JSON.stringify(servers));
}
syncMcpTools();
noteNewServers();
late.mcp = (next, prev) => {
  const diff = diffServers(prev, next);
  // A login belongs to the URL it was made for: a removed server, or one moved, forgets it.
  const url = (server: Config["mcpServers"][string] | undefined) => (server?.kind === "http" ? server.url : undefined);
  for (const name of [...diff.removed, ...diff.changed.filter((n) => url(prev[n]) !== url(next[n]))]) {
    oauthLogins.delete(name);
    lastLink.delete(name);
    forgetOAuth(store, name);
  }
  // A contained server removed, or running something else now, loses its cache, before it starts again.
  dropStaleCaches(store, next);
  mcp.setServers(Object.keys(next), diff.changed);
  syncMcpTools();
  noteNewServers();
};
// Containers an earlier daemon left go before any server starts, and the caches of servers changed or removed since.
dropStaleCaches(store, config.mcpServers);
void mcpContainers.sweep().then(() => (Object.keys(config.mcpServers).length > 0 ? mcp.start() : undefined));

// Watch recipes, from the rulebook: started, and restarted or stopped when the files change.
const watchHub: Hub = { listTools: (server) => mcp.listTools(server), callTool: (server, tool, args) => mcp.callTool(server, tool, args) };
const composioWatchHub = composio === undefined ? undefined : composioHub(composio);
const running = new Map<string, { definition: string; stop: () => void }>();
const missingWatchAccount = new Set<string>();
const syncWatches = () => {
  const wanted = new Map(rulebook.watches().map(({ recipe, file }) => [recipe.name, { recipe, file }]));
  for (const [name, entry] of running) {
    const now = wanted.get(name);
    if (now === undefined || JSON.stringify(now.recipe) !== entry.definition) {
      entry.stop();
      running.delete(name);
    }
  }
  for (const [name, { recipe, file }] of wanted) {
    if (running.has(name)) continue;
    const target = watchTarget(recipe);
    // A saved watch whose account is not in the configuration would be skipped forever: it is reported once, and not started.
    if (recipe.account !== undefined && composio?.account(recipe.account) === undefined) {
      const key = `${name}|${JSON.stringify(recipe)}`;
      if (!missingWatchAccount.has(key)) {
        missingWatchAccount.add(key);
        void (file === "global" ? tellFirst : (text: string) => say(file, text))(`The watch \`${name}\` uses the account ${recipe.account}, which is not connected, so it is not running.`);
      }
      continue;
    }
    const tell = file === "global" ? (text: string) => (recipe.account === undefined ? tellServer(target, text) : tellComposio(composio?.account(target) ?? {})(text)) : (text: string) => say(file, text);
    // A watch on a Composio account waits for the account to be signed in, as the calendar's poll does.
    const active = recipe.account === undefined ? undefined : () => store.composio.account(recipe.account!)?.status === "active";
    // An MCP watch is held to the scope of the rule file it is in, checked at each call.
    const watcher = new Watcher({ recipe, hubFor: (r) => (r.account === undefined ? scopedHub(watchHub, () => config.mcpServers, file) : composioWatchHub!), store, deliver: (event) => deliver(event), now: () => Date.now(), tell, ...(active ? { active } : {}) });
    // A watch on a Composio account counts every call against the allowance, so a failure is not retried faster than it runs.
    const stop = supervisor.start({ name: `watch recipe ${name}`, everyMs: recipe.every * 60_000, tell, run: () => watcher.run(), ...(recipe.account === undefined ? {} : { minRetryMs: recipe.every * 60_000 }) });
    running.set(name, { definition: JSON.stringify(recipe), stop });
  }
};
rulebook.onLoad(syncWatches);
syncWatches();

// Webhook recipes: their secrets are the RECIPE_ keys of .env, read at the moment a delivery arrives (a key added in Settings, or by hand, counts at once).
recipeHandlers = recipeHandler({
  recipe: (name) => rulebook.webhook(name),
  secret: (key) => (key.startsWith("RECIPE_") ? liveEnv.get(key) : undefined),
  insertEvent,
  now: () => Date.now(),
  missingSecret: (recipe) => {
    const binding = rulebook.recipeBinding(recipe.name);
    const text = `The webhook \`${recipe.name}\` is not active yet: add its secret under Keys as ${recipe.verify.secret}. Its address is ${config.publicUrl}/webhooks/r/${recipe.name}.`;
    void (binding !== undefined && binding !== "shared" ? say(binding.clot, text) : tellAccount({})(text));
  },
});

// End of sources.

const eventRouter = new EventRouter({
  bindingOf: bindingResolver({
    repos: repoToClot,
    // Read at each event: a tool connected from the web app routes at once.
    accounts: () => [
      ...configStore.current.sources.email.map((account) => ({ ...account, source: "email" })),
      ...configStore.current.sources.composio.map((account): AccountBase & { source: string } => ({ account: account.account, clot: account.clot, shared: account.shared, source: defFor(account.toolkit).source })),
    ],
    recipes: (name) => rulebook.recipeBinding(name),
  }),
  rules: () => rulebook.routing(),
  first: firstClot,
});

const pipeline = new Pipeline({
  store,
  conv,
  rulebook,
  triage: new SessionJudge({ side: async (clot, question) => clots.get(clot)?.side(question), timeZone: () => config.timeZone }),
  candidates: () => config.clots.map((c) => ({ name: c.name, about: aboutOf(c) })),
  clots,
  route: (event) => eventRouter.route(event),
  selfCaused: (event) => event.source === "github" && isSelfCaused(event, clotLogin),
  enrich: enricherBySource(enrichers, (event) => (recipeEnrich === undefined ? Promise.resolve(event) : recipeEnrich(event))),
  hold: config.hold,
  now: () => Date.now(),
  schedule: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
});

late.pipeline = pipeline;
// From here on an event is handled as it arrives. Then the ones that were waiting: stored or held
// before a restart, or delivered while this daemon was starting.
onEvent = (event) => void pipeline.handle(event);

// Not waited for: judging what waited takes long, and a deploy waits for the daemon to be ready.
void pipeline.resume().catch((error) => console.error("[pipeline] catching up failed:", error));
// A hand edit is picked up from here on. A file changed while the daemon was starting is read once now, so that change is not missed.
await configStore.reload();
configStore.watch();
console.log("[events] ready");
