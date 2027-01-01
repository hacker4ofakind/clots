import { isPlaceholderAddress } from "@clots/ui-api-schemas";
import { z } from "zod";
import { CLOT_NAME, CLOT_NAME_RULE, slugOf } from "./clot-name.js";
import { repoSlug } from "./events/github.js";
import { DEFAULT_MODELS, EFFORTS, MODELS, modelsOf, PLAN_NAMES, type ModelSettings, type Plan, type Role } from "./models.js";
import { parseSpan, type GateConfig, type Windows } from "./gates.js";
import { WEEKDAYS } from "./time.js";

/** Names a Clot cannot have: the one the rulebook uses for the file every Clot shares, and the two the spend log books to. */
const RESERVED_NAMES = ["global", "daemon", "sweep"];

/** What a Clot looks after, in a line for the others: its own description, else the repository it works on, else that it has none. */
export const aboutOf = (c: { about?: string; repoUrl?: string }): string => c.about ?? (c.repoUrl === undefined ? "anything that belongs to no project" : `the project in the repository ${repoSlug(c.repoUrl)}`);

/** What an older file's `home: true` becomes: a Clot of that name and description, with no repository. */
const LEGACY_HOME = { name: "home", about: "anything that belongs to no project" };

const weekdays = (window: string): Record<string, string> => Object.fromEntries(["mon", "tue", "wed", "thu", "fri"].map((day) => [day, window]));

const modelChoice = (plan: Plan, role: Role) =>
  z
    .strictObject({
      model: z.enum(modelsOf(plan), `Choose a model of the ${PLAN_NAMES[plan]} plan.`).refine((name) => role !== "main" || MODELS[name].main, "That model can run workers only."),
      effort: z.enum(EFFORTS, `The effort is ${EFFORTS.join(", ")}.`),
    });
const rolesOf = <T>(of: (role: Role) => T) => ({ main: of("main"), everyday: of("everyday"), light: of("light"), hard: of("hard") });
const roleChoices = (plan: Plan) => z.strictObject(rolesOf((role) => modelChoice(plan, role).default(DEFAULT_MODELS[plan][role]))).prefault({});
/** The same with nothing left out, for a page that sends all of it: what is missing must not go back to its default. */
export const AllModelsSchema = z.strictObject({ claude: z.strictObject(rolesOf((role) => modelChoice("claude", role))), chatgpt: z.strictObject(rolesOf((role) => modelChoice("chatgpt", role))) });
/** The model and effort for each kind of work, for each plan. */
export const ModelsSchema = z.strictObject({ claude: roleChoices("claude"), chatgpt: roleChoices("chatgpt") }).prefault({});

/** Windows by weekday: "15:00-18:00", start before end, in the configured time zone. */
const windowsSchema = z.partialRecord(z.enum(WEEKDAYS), z.string()).transform((raw, ctx): Windows => {
  const windows: Windows = {};
  for (const [day, text] of Object.entries(raw)) {
    const span = parseSpan(text as string);
    if (typeof span === "string") {
      ctx.addIssue({ code: "custom", message: `${day}: ${span}`, path: [day] });
      continue;
    }
    windows[day as keyof Windows] = span;
  }
  return windows;
});

const GatesSchema = z
  .strictObject({
    scarce: windowsSchema.default(() => windowsSchema.parse(weekdays("15:00-18:00"))),
    leadIn: windowsSchema.default(() => windowsSchema.parse(weekdays("10:00-15:00"))),
    leadInPercent: z.number().int().min(1).max(100).default(50),
  })
  .prefault({});

const NAME = /^[a-z0-9][a-z0-9-]*$/;

/** The name of a key in .env. A credential is never written in the configuration file, only the key that holds it. */
const envKey = z.string().regex(/^[A-Z][A-Z0-9_]*$/, "names a key in .env, in capital letters");

/** What every account of a source has: a name of its own, and either the Clot it is bound to or `shared: true`. */
const accountFields = {
  account: z.string().regex(NAME, "an account's name uses lowercase letters, digits and hyphens"),
  clot: z.string().regex(CLOT_NAME).optional(),
  shared: z.literal(true).optional(),
};

const endpoint = (port: number) => z.strictObject({ host: z.string().min(1), port: z.number().int().min(1).max(65535).default(port) });

/** "24h", "90m" or "2d", in minutes. */
const leadTime = z
  .string()
  .regex(/^\d+[mhd]$/, 'a lead time is a number followed by m, h or d, such as "24h"')
  .transform((text) => Number(text.slice(0, -1)) * { m: 1, h: 60, d: 1440 }[text.slice(-1) as "m" | "h" | "d"]);

/** Who sees what happens in an account: only the user and the Clots, the user and people they know well, or anyone. */
export const AUDIENCES = ["private", "team", "public"] as const;
export type Audience = (typeof AUDIENCES)[number];

const composioFields = { ...accountFields, audience: z.enum(AUDIENCES).default("public") };

/**
 * One strict schema per toolkit the daemon knows; any other toolkit takes its triggers from the configuration. A built-in toolkit
 * connects with a key (`apiKey`) or, with none, through Composio's own sign-in, whichever the toolkit offers when it is added.
 */
const COMPOSIO_TOOLKITS = {
  linear: z.strictObject({ ...composioFields, toolkit: z.literal("linear"), apiKey: envKey.optional() }),
  notion: z.strictObject({ ...composioFields, toolkit: z.literal("notion"), apiKey: envKey.optional(), verificationToken: envKey.optional() }),
  stripe: z.strictObject({ ...composioFields, toolkit: z.literal("stripe"), apiKey: envKey.optional(), checkoutCompleted: z.boolean().default(false) }),
  googlecalendar: z.strictObject({
    ...composioFields,
    toolkit: z.literal("googlecalendar"),
    leadTimes: z.array(leadTime).min(1).default([1440]),
    pollMinutes: z.number().int().min(1).default(5),
  }),
};
const GENERIC_TOOLKIT = z
  .strictObject({
    ...composioFields,
    toolkit: z.string().regex(/^[a-z][a-z0-9_]*$/, "a toolkit is Composio's lowercase slug"),
    // How it connects: a key (`apiKey`, or `fields` for a scheme of several fields), the user's own OAuth app, or neither (Composio's managed sign-in).
    apiKey: envKey.optional(),
    fields: z.record(z.string().min(1), envKey).refine((f) => Object.keys(f).length > 0, "fields names at least one field").optional(),
    scheme: z.string().regex(/^[A-Z][A-Z0-9_]*$/, "a scheme is Composio's uppercase name, such as API_KEY").optional(),
    // Connection fields whose values are not secrets (a region, an instance subdomain), given here and merged into a key connection's fields.
    connect: z.record(z.string().min(1), z.string().min(1)).optional(),
    oauthApp: z.strictObject({ clientId: envKey, clientSecret: envKey }).optional(),
    // True when the connection is the user's own account at the service, not the Clots'.
    selfIsUser: z.boolean().default(false),
    // `pollMinutes`: how often Composio checks, for a trigger Composio polls for (a webhook trigger ignores it).
    triggers: z.array(z.strictObject({ slug: z.string().regex(/^[A-Z][A-Z0-9_]*$/, "a trigger is Composio's uppercase slug"), config: z.record(z.string(), z.unknown()).default({}), pollMinutes: z.number().int().min(1).max(1440).optional() })).default([]),
  })
  .refine((a) => !(a.oauthApp !== undefined && (a.apiKey !== undefined || a.fields !== undefined)), { message: "oauthApp cannot go with apiKey or fields", path: ["oauthApp"] })
  .refine((a) => !(a.apiKey !== undefined && a.fields !== undefined), { message: "give apiKey or fields, not both", path: ["fields"] })
  .refine((a) => a.scheme === undefined || a.apiKey !== undefined || a.fields !== undefined, { message: "scheme goes with apiKey or fields", path: ["scheme"] })
  .refine((a) => a.connect === undefined || a.apiKey !== undefined || a.fields !== undefined, { message: "connect goes with apiKey or fields: it gives fields of a key connection", path: ["connect"] });

/** What an entry for PostHog written before it became a generic entry is told: its keys moved into `connect` and a trigger's config. */
const LEGACY_POSTHOG = "PostHog is a generic entry now: put the region in connect.subdomain and the project and events in a POSTHOG_EVENT_CAPTURED trigger's config (project_id, event_names)";

/** The refusal for a PostHog entry in the old shape (`region`, `projectId` or `events`), or undefined for any other entry. */
function legacyProblem(entry: unknown): string | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const e = entry as Record<string, unknown>;
  return e.toolkit === "posthog" && ["region", "projectId", "events"].some((key) => key in e) ? LEGACY_POSTHOG : undefined;
}

/** The source keys 2e moved into sources.composio. */
const MOVED_SOURCES = ["stripe", "linear", "notion", "calendar"];

const SourcesSchema = z
  .strictObject({
    email: z
      .array(
        z.strictObject({
          ...accountFields,
          address: z.email(),
          addresses: z.array(z.email()).default([]),
          password: envKey,
          imap: endpoint(993).optional(),
          smtp: endpoint(465).optional(),
          mailboxes: z.array(z.string().min(1)).min(1),
          // Whether the Clots are told the account's addresses, or only its name.
          tellAddress: z.boolean().default(true),
        }),
      )
      .default([]),
    composio: z.array(z.looseObject({ toolkit: z.string() })).default([]),
  })
  .prefault({});

// `clot` keeps a server to one Clot. Only a `callable` one can be run with mcp_call: others are watched only.
const McpShared = { clot: z.string().min(1).optional(), callable: z.boolean().default(false) };
const McpServerSchema = z.union([
  z.strictObject({ command: z.string().min(1), args: z.array(z.string()).default([]), env: z.record(z.string(), envKey).default({}), container: z.boolean().optional(), ...McpShared }),
  z.strictObject({ url: z.url(), headers: z.record(z.string(), envKey).default({}), oauth: z.boolean().default(false), ...McpShared }),
]);

const PublicationPolicySchema = z.strictObject({
  repositoryId: z.string().regex(/^[1-9]\d{0,19}$/, "is GitHub's numeric id of the repository, as `gh api repos/OWNER/REPO --jq .id` prints it"),
  target: z.string().min(1).max(200).regex(/^(?!\/)(?!.*(?:\/\/|\.\.|@\{|\\|\s|[~^:?*[]))[^\u0000-\u001f]*[^/.]$/, "is a branch's name"),
  paths: z.array(z.string().min(1).max(240).regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._+@() /-]+$/, "is a path inside the repository, with no pattern")).min(1).max(20),
  maxFiles: z.number().int().min(1).max(12),
  // The bytes before and after, added up.
  maxChangedBytes: z.number().int().min(1).max(131_072),
});
const ProjectPublicationSchema = z
  .array(PublicationPolicySchema)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.forEach((entry, i) => {
      const key = `${entry.repositoryId}\n${entry.target}`;
      if (seen.has(key)) ctx.addIssue({ code: "custom", message: `the repository ${entry.repositoryId} has two entries for ${entry.target}`, path: [i] });
      seen.add(key);
    });
  })
  .default([]);

const FileSchema = z.object({
  timeZone: z.string().min(1),
  image: z.string().min(1),
  // Who may use the web UI: the Tailscale login that `tailscale serve` puts in a request. The web app refuses everyone else.
  ui: z.strictObject({ owner: z.string().min(1) }).optional(),
  intake: z.object({ port: z.number().int().min(1).max(65535) }).default({ port: 8787 }),
  rulebookDir: z.string().min(1).default("rulebook"),
  hold: z.object({ quietSeconds: z.number().min(0), capSeconds: z.number().min(0) }).default({ quietSeconds: 60, capSeconds: 120 }),
  clots: z
    .array(
      z.object({
        name: z
          .string()
          .regex(CLOT_NAME, CLOT_NAME_RULE)
          .refine((name) => !RESERVED_NAMES.includes(slugOf(name)), "global, daemon and sweep are reserved names"),
        // Events are routed by repository, so the URL must be one a repository can be read from. A Clot with none works outside any project.
        repoUrl: z.string().refine((url) => repoSlug(url) !== undefined, "repoUrl must look like https://github.com/owner/name.git").optional(),
        testCommand: z.string().min(1).optional(),
        // One line on what this project is, so an event that names no repository can be placed.
        about: z.string().min(1).max(300).optional(),
        // How the Clot looks in the web app: a Phosphor icon in one of eight colours, or an image the user uploaded.
        icon: z.union([z.strictObject({ phosphor: z.string().regex(/^[A-Z][A-Za-z0-9]{0,40}$/), color: z.string().min(1).max(30) }), z.strictObject({ upload: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) })]).optional(),
      }),
    )
    .min(1)
    .refine((clots) => new Set(clots.map((c) => slugOf(c.name))).size === clots.length, "two Clots have the same name, apart from capitals and spaces"),
  // The share of the context window at which a session rolls over to a fresh one.
  rolloverPercent: z.number().min(1).max(100).default(65),
  // How many rule proposals a Clot may have waiting for the user at once.
  maxProposals: z.number().int().min(1).default(3),
  // How many worker turns run at once across the daemon.
  maxWorkers: z.number().int().min(1).max(20).default(3),
  // How many Clots' browsers run at once on this machine; a start beyond it waits.
  maxBrowsers: z.number().int().min(1).max(10).default(3),
  // How long any ask waits for the user: a choice then goes with the Clot's pick, every other ask is blocked.
  askTimeoutMinutes: z.number().int().min(1).max(1440).default(10),
  // The address the tunnel gives the intake port, for webhooks and OAuth logins.
  publicUrl: z.url().optional(),
  gates: GatesSchema,
  // An explicit {} means no warning.
  spend: z.strictObject({ weeklyWarnUsd: z.number().positive().optional() }).default({ weeklyWarnUsd: 50 }),
  sources: SourcesSchema,
  mcpServers: z.record(z.string().regex(NAME), McpServerSchema).default({}),
  // Ask and deny rules. Only read here: a bad entry is skipped where the rules are applied, and never stops the file loading.
  permissions: z.unknown().optional(),
  // Where approved small changes to a project's guidance may go straight to a branch. Only the user writes this.
  projectPublication: ProjectPublicationSchema,
  models: ModelsSchema,
  // What runs the sessions of the Clots on a Claude plan: OpenCode, or Claude Code directly as before. Only the user writes this.
  engine: z.enum(["opencode", "claude-code"]).default("opencode"),
});

/** One repository and branch whose approved small changes may be committed directly, and how small. */
export type PublicationPolicy = z.infer<typeof PublicationPolicySchema>;

/** What runs sessions. */
export type EngineName = "opencode" | "claude-code";

/** The top-level keys of the configuration file. */
export const CONFIG_KEYS = Object.keys(FileSchema.shape);

export interface AccountBase {
  account: string;
  /** The Clot the account is bound to. Without one, the account is shared and its events are routed. */
  clot?: string;
  shared: boolean;
}
export type Endpoint = { host: string; port: number };
export interface EmailAccount extends AccountBase {
  address: string;
  /** Other addresses delivered into this account, such as support@. */
  addresses: string[];
  password: string;
  imap: Endpoint;
  smtp: Endpoint;
  /** The folders or Gmail labels the daemon watches. Nothing else is read. */
  mailboxes: string[];
  /** Whether the Clots are told the account's addresses, or only its name. */
  tellAddress: boolean;
}
/** An account of any Composio toolkit. The fields a toolkit does not take are absent; the narrowed types below say which are present. */
export interface ComposioAccount extends AccountBase {
  /** Composio's toolkit slug: `linear`, `googlecalendar`, `slack`... */
  toolkit: string;
  audience: Audience;
  /** The service's key, read from .env. Absent for an account that signs in through Composio or gives `fields`. */
  apiKey?: string;
  /** The .env key that holds it, for telling the user which key to replace. */
  apiKeyName?: string;
  /** A key scheme of several fields: each field's value by Composio's field name, and the .env key it came from. */
  fields?: Record<string, string>;
  fieldKeys?: Record<string, string>;
  /** Which key scheme, when the toolkit has several. */
  scheme?: string;
  /** The user's own OAuth app: the .env keys of its client ID and secret, and their values. */
  oauthApp?: { clientId: string; clientSecret: string };
  oauthValues?: { clientId: string; clientSecret: string };
  /** The connection is the user's own account at the service, not the Clots'. */
  selfIsUser: boolean;
  /** Notion: the .env key of Notion's verification token, if set by hand. */
  verificationToken?: string;
  /** Connection fields whose values are not secrets, merged into a key connection's fields after the `.env` ones. */
  connect?: Record<string, string>;
  /** A toolkit with no built-in mapper: the triggers to make, with their config. */
  triggers: { slug: string; config: Record<string, unknown>; pollMinutes?: number }[];
  /** Calendar: how long before an event its reminders come, in minutes; and how often the calendar is read. */
  leadMinutes?: number[];
  pollMinutes?: number;
  /** Stripe */
  checkoutCompleted?: boolean;
}
export type StripeAccount = ComposioAccount & { toolkit: "stripe"; checkoutCompleted: boolean };
export type LinearAccount = ComposioAccount & { toolkit: "linear" };
export type NotionAccount = ComposioAccount & { toolkit: "notion" };
export type CalendarAccount = ComposioAccount & { toolkit: "googlecalendar"; leadMinutes: number[]; pollMinutes: number };
export const isCalendar = (a: ComposioAccount): a is CalendarAccount => a.toolkit === "googlecalendar";
export interface Sources {
  email: EmailAccount[];
  composio: ComposioAccount[];
}
export type McpServer = ({ kind: "stdio"; command: string; args: string[]; env: Record<string, string>; container?: boolean } | { kind: "http"; url: string; headers: Record<string, string>; oauth: boolean }) & {
  clot?: string;
  callable: boolean;
};

export interface Config {
  timeZone: string;
  image: string;
  /** Who may use the web UI, or undefined when `ui.owner` is not set. */
  ui: { owner?: string };
  /** The local port webhooks arrive on, behind the tunnel. */
  intakePort: number;
  rulebookDir: string;
  /** How long automated events are held to be gathered: after the last one, and at most after the first. */
  hold: { quietMs: number; capMs: number };
  /** testCommand, when set, is the one command a locked turn may run besides the read-only list. */
  clots: { name: string; repoUrl?: string; testCommand?: string; about?: string; icon?: { phosphor: string; color: string } | { upload: string } }[];
  claudeToken: string;
  webhookSecret: string;
  rolloverPercent: number;
  /** How many rule proposals a Clot may have waiting for the user at once. */
  maxProposals: number;
  /** How many worker turns run at once across the daemon. */
  maxWorkers: number;
  /** How many Clots' browsers run at once on this machine; a start beyond it waits. */
  maxBrowsers: number;
  /** How long any ask waits for the user: a choice then goes with the Clot's pick, every other ask is blocked. */
  askTimeoutMinutes: number;
  /** The tunnel's address, without a trailing slash; "" when not set. */
  publicUrl: string;
  /** The windows in which the Clots step back, and the five-hour utilization at which the lead-in holds. */
  gates: GateConfig;
  /** `weeklyWarnUsd`: a Clot that spends more than this in a week is reported once. Absent: no warning. */
  spend: { weeklyWarnUsd?: number };
  sources: Sources;
  /** The Composio project's key. Only the daemon reads it; it never enters a container. */
  composioApiKey: string | undefined;
  mcpServers: Record<string, McpServer>;
  /** The `permissions` list as the file has it, unchecked: PermissionRules reads it. */
  permissions: unknown[];
  /** The user's own yes to committing small approved project changes directly; empty means none may. */
  projectPublication: PublicationPolicy[];
  /** What the main chats and the workers run on, for each plan. */
  models: ModelSettings;
  /** What is to run the sessions of the Clots on a Claude plan. What runs them now is `engine:current` in the store. */
  engine: EngineName;
}

function secret(env: Record<string, string | undefined>, key: string): string {
  const value = env[key];
  if (!value) throw new Error(`${key} is not set in .env`);
  return value;
}

const values = (env: Record<string, string | undefined>, keys: Record<string, string>) => Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, secret(env, key)]));

/** What a failed parse of one Composio account says: the account, then each field and what is wrong with it. */
function composioIssues(index: number, error: z.ZodError): string {
  return error.issues.map((issue) => `sources.composio[${index}].${issue.path.join(".") || "(account)"}: ${issue.message}`).join("; ");
}

/** Composio's free plan allows this many tool calls a month on its own app: the calendars' polling and the Composio watches share it. */
export const MONTHLY_POLLING_CALLS = 10_000;

/** A month's polling calls at one interval, in minutes. */
export const callsPerMonth = (minutes: number): number => 43_200 / minutes;

/** The calendars' share of the month's polling calls. */
export const calendarPollingCalls = (accounts: ComposioAccount[]): number => accounts.filter(isCalendar).reduce((sum, a) => sum + callsPerMonth(a.pollMinutes), 0);

/** The .env keys the daemon uses for itself: no account's `apiKey`, `fields` or `oauthApp` may name one. */
const DAEMON_ENV_KEYS = ["COMPOSIO_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLOT_GITHUB_TOKEN", "GITHUB_WEBHOOK_SECRET", "CLOTS_UI_SECRET", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"];

/**
 * An entry for a toolkit without built-in support may name only `.env` keys that nothing else uses: not the
 * daemon's own, not a recipe's secret, and not a key another part of the configuration names. The keys of
 * the built-in toolkits, the mail accounts and the MCP servers are the parts of the file it is held against.
 */
function refuseSharedEnvKeys(file: z.infer<typeof FileSchema>, accounts: ComposioAccount[], entries: Record<string, any>[]): void {
  const owners = new Map<string, string>();
  const claim = (key: string | undefined, owner: string, generic: boolean) => {
    if (key === undefined) return;
    if (generic) {
      if (DAEMON_ENV_KEYS.includes(key)) throw new Error(`${owner}: ${key} is reserved for Clots itself`);
      if (key.startsWith("RECIPE_")) throw new Error(`${owner}: ${key} is for a recipe's secret`);
      const other = owners.get(key);
      if (other !== undefined) throw new Error(`${owner}: ${key} is already used by ${other}`);
    }
    if (!owners.has(key)) owners.set(key, owner);
  };
  for (const a of file.sources.email) claim(a.password, `email account ${a.account}`, false);
  for (const [name, server] of Object.entries(file.mcpServers)) for (const key of Object.values("command" in server ? server.env : server.headers)) claim(key, `the MCP server ${name}`, false);
  accounts.forEach((a, index) => {
    const entry = entries[index];
    const generic = !(a.toolkit in COMPOSIO_TOOLKITS);
    const owner = `${a.toolkit} account ${a.account}`;
    for (const key of [entry.apiKey, entry.verificationToken, ...Object.values<string>(entry.fields ?? {}), entry.oauthApp?.clientId, entry.oauthApp?.clientSecret]) claim(key, owner, generic);
  });
}

/**
 * What is wrong with one proposed `sources.composio` entry, by the same schemas the loader applies; undefined
 * when it fits. It cannot see `.env`, so a key it names is not checked to exist. `clots` are the configured Clot names.
 */
export function composioEntryProblems(entry: unknown, clots: string[]): string | undefined {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return "an entry is an object";
  const toolkit = (entry as { toolkit?: unknown }).toolkit;
  const legacy = legacyProblem(entry);
  if (legacy !== undefined) return legacy;
  const schema: z.ZodType = COMPOSIO_TOOLKITS[toolkit as keyof typeof COMPOSIO_TOOLKITS] ?? GENERIC_TOOLKIT;
  const parsed = schema.safeParse(entry);
  if (!parsed.success) return composioIssues(0, parsed.error).replaceAll("sources.composio[0].", "");
  const a = parsed.data as { clot?: string; shared?: true; triggers?: { slug: string }[] };
  if ((a.clot === undefined) === (a.shared === undefined)) return "give either clot or shared: true";
  if (a.clot !== undefined && !clots.includes(a.clot)) return `there is no Clot named ${a.clot} (the Clots are ${clots.join(", ") || "none"})`;
  const slugs = (a.triggers ?? []).map((t) => t.slug);
  const twice = slugs.find((slug, i) => slugs.indexOf(slug) !== i);
  if (twice !== undefined) return `the trigger ${twice} is listed twice`;
  return undefined;
}

/** A `sources.composio` entry the daemon left out because it is not usable, and why. */
export interface SkippedAccount {
  entry: string;
  problem: string;
}

/**
 * `loadConfig`, except that a bad `sources.composio` entry is left out and reported instead of stopping the
 * daemon: one integration's mistake must not take every Clot offline. Anything wrong outside those entries
 * still throws. Entries are tried in order, each on top of the ones kept, so a duplicate or a clash over a
 * `.env` key skips the later entry.
 */
export function loadConfigLeaving(json: unknown, env: Record<string, string | undefined>): { config: Config; skipped: SkippedAccount[] } {
  const done = (config: Config, skipped: SkippedAccount[]) => ({ config, skipped: [...skipped, ...strayServers(json, config)] });
  try {
    return done(loadConfig(json, env), []);
  } catch (error) {
    const root = json as { sources?: { composio?: unknown } } | null;
    const entries = root?.sources?.composio;
    if (!Array.isArray(entries) || entries.length === 0) throw error;
    const withEntries = (list: unknown[]) => ({ ...(json as object), sources: { ...root!.sources, composio: list } });
    // A problem that stays with no entries at all is not an entry's: it stops the daemon as before.
    loadConfig(withEntries([]), env);
    const kept: unknown[] = [];
    const skipped: SkippedAccount[] = [];
    for (const entry of entries) {
      try {
        loadConfig(withEntries([...kept, entry]), env);
        kept.push(entry);
      } catch (problem) {
        const e = entry as { toolkit?: unknown; account?: unknown } | null;
        skipped.push({ entry: `${String(e?.toolkit ?? "?")}:${String(e?.account ?? "?")}`, problem: problem instanceof Error ? problem.message : String(problem) });
      }
    }
    return done(loadConfig(withEntries(kept), env), skipped);
  }
}

/** The MCP servers left out because the Clot they name is not there. */
function strayServers(json: unknown, config: Config): SkippedAccount[] {
  const servers = (json as { mcpServers?: Record<string, { clot?: unknown }> } | null)?.mcpServers ?? {};
  return Object.entries(servers).flatMap(([name, server]) => (typeof server?.clot === "string" && !(name in config.mcpServers) ? [{ entry: `mcpServers.${name}`, problem: `there is no Clot named ${server.clot}` }] : []));
}

/**
 * Keys an earlier version wrote that no longer mean anything: `discord` (the chat moved to the web UI),
 * `sendReview` (every ask now has the one deadline), `sweep` (the claude.ai connectors are not read any more) and `engineTest` (every
 * Clot runs on the engine; the one it named keeps its ChatGPT plan, see `engineTestIn`).
 * They are ignored, so a file from before still loads, and the next save leaves `sweep` and `engineTest` out.
 */
export const LEGACY_KEYS = ["discord", "sendReview", "sweep", "engineTest"] as const;

/** The Clot the old `engineTest` key names. */
export function engineTestIn(json: unknown): string | undefined {
  const named = (json as { engineTest?: { clot?: unknown } | null } | null)?.engineTest?.clot;
  return typeof named === "string" ? named : undefined;
}

/** The legacy keys a configuration file still has, so the daemon can say so once. */
export function legacyKeysIn(json: unknown): string[] {
  if (typeof json !== "object" || json === null) return [];
  return LEGACY_KEYS.filter((key) => key in json);
}

/** The keys that were renamed and are still read under their old name, as [old, new] pairs, so the daemon can say so once. */
export function renamedKeysIn(json: unknown): [string, string][] {
  if (typeof json !== "object" || json === null) return [];
  return "choiceTimeoutMinutes" in json && !("askTimeoutMinutes" in json) ? [["choiceTimeoutMinutes", "askTimeoutMinutes"]] : [];
}

/**
 * `home: true` was the home Clot: it becomes the first Clot of the file, named `home`, with no repository (its container, volumes and
 * chat keep that name), and the key goes. The config store keeps the file in this form from the moment it reads it, so that a save writes
 * it so and a Clot deleted later is not brought back by the old key.
 */
export function migrateHome(json: unknown): unknown {
  if (typeof json !== "object" || json === null || !("home" in json || "sweep" in json || "engineTest" in json)) return json;
  const file = { ...(json as Record<string, unknown>) };
  delete file.sweep;
  delete file.engineTest;
  if (!("home" in file)) return file;
  const clots = Array.isArray(file.clots) ? (file.clots as unknown[]) : [];
  const has = clots.some((c) => typeof (c as { name?: unknown } | null)?.name === "string" && slugOf((c as { name: string }).name) === LEGACY_HOME.name);
  if (file.home === true && !has) file.clots = [{ ...LEGACY_HOME }, ...clots];
  delete file.home;
  return file;
}

/** `choiceTimeoutMinutes` is the old name of `askTimeoutMinutes`; the new one wins when both are there. The old `home` key is migrated too (see `migrateHome`). */
export function migrateLegacy(json: unknown): unknown {
  if (typeof json !== "object" || json === null) return json;
  const file = migrateHome(json) as Record<string, unknown>;
  if ("choiceTimeoutMinutes" in file) {
    const next = { ...file };
    if (!("askTimeoutMinutes" in next)) next.askTimeoutMinutes = next.choiceTimeoutMinutes;
    delete next.choiceTimeoutMinutes;
    return next;
  }
  return file;
}

export function loadConfig(json: unknown, env: Record<string, string | undefined>): Config {
  const raw = (json as { sources?: Record<string, unknown> } | null)?.sources;
  for (const name of MOVED_SOURCES) {
    if (raw !== undefined && raw !== null && typeof raw === "object" && name in raw) throw new Error(`sources.${name} moved to sources.composio in stage 2e; see clots.config.example.json`);
  }
  const file = FileSchema.parse(migrateLegacy(json));

  const clotNames = new Set(file.clots.map((c) => c.name));
  const base = (source: string, a: { account: string; clot?: string; shared?: true }): AccountBase => {
    if ((a.clot === undefined) === (a.shared === undefined)) throw new Error(`${source} account ${a.account}: give either clot or shared: true`);
    if (a.clot !== undefined && !clotNames.has(a.clot)) throw new Error(`${source} account ${a.account}: there is no Clot named ${a.clot}`);
    return { account: a.account, clot: a.clot, shared: a.shared === true };
  };
  for (const [source, accounts] of Object.entries({ email: file.sources.email })) {
    const seen = new Set<string>();
    for (const a of accounts) {
      if (seen.has(a.account)) throw new Error(`${source} account ${a.account} is named twice`);
      seen.add(a.account);
    }
  }

  const composio: ComposioAccount[] = file.sources.composio.map((entry, index) => {
    const legacy = legacyProblem(entry);
    if (legacy !== undefined) throw new Error(`sources.composio[${index}]: ${legacy}`);
    const schema: z.ZodType = COMPOSIO_TOOLKITS[entry.toolkit as keyof typeof COMPOSIO_TOOLKITS] ?? GENERIC_TOOLKIT;
    const parsed = schema.safeParse(entry);
    if (!parsed.success) throw new Error(composioIssues(index, parsed.error));
    const a = parsed.data as Record<string, any>;
    const triggers: { slug: string; config: Record<string, unknown>; pollMinutes?: number }[] = a.triggers ?? [];
    const slugs = new Set<string>();
    for (const t of triggers) {
      if (slugs.has(t.slug)) throw new Error(`${a.toolkit} account ${a.account}: the trigger ${t.slug} is listed twice`);
      slugs.add(t.slug);
    }
    return {
      toolkit: a.toolkit,
      ...base(a.toolkit, a as { account: string; clot?: string; shared?: true }),
      audience: a.audience,
      selfIsUser: a.selfIsUser === true,
      ...(a.apiKey === undefined ? {} : { apiKey: secret(env, a.apiKey), apiKeyName: a.apiKey }),
      ...(a.fields === undefined ? {} : { fields: values(env, a.fields), fieldKeys: a.fields }),
      ...(a.scheme === undefined ? {} : { scheme: a.scheme }),
      ...(a.connect === undefined ? {} : { connect: a.connect }),
      ...(a.oauthApp === undefined ? {} : { oauthApp: a.oauthApp, oauthValues: { clientId: secret(env, a.oauthApp.clientId), clientSecret: secret(env, a.oauthApp.clientSecret) } }),
      ...(a.verificationToken === undefined ? {} : { verificationToken: secret(env, a.verificationToken) }),
      triggers,
      ...(a.leadTimes === undefined ? {} : { leadMinutes: a.leadTimes, pollMinutes: a.pollMinutes }),
      ...(a.checkoutCompleted === undefined ? {} : { checkoutCompleted: a.checkoutCompleted }),
    };
  });
  const seenComposio = new Set<string>();
  for (const a of composio) {
    const name = `${a.toolkit}:${a.account}`;
    if (seenComposio.has(name)) throw new Error(`${a.toolkit} account ${a.account} is named twice`);
    seenComposio.add(name);
  }
  refuseSharedEnvKeys(file, composio, file.sources.composio as Record<string, any>[]);
  const calendarCalls = calendarPollingCalls(composio);
  if (calendarCalls > MONTHLY_POLLING_CALLS) throw new Error(`the calendars would poll ${Math.round(calendarCalls).toLocaleString("en-US")} times a month; the limit across all calendars is ${MONTHLY_POLLING_CALLS.toLocaleString("en-US")} (raise pollMinutes)`);

  const sources: Sources = {
    email: file.sources.email.map((a) => {
      const gmail = a.address.toLowerCase().endsWith("@gmail.com");
      const imap = a.imap ?? (gmail ? { host: "imap.gmail.com", port: 993 } : undefined);
      const smtp = a.smtp ?? (gmail ? { host: "smtp.gmail.com", port: 465 } : undefined);
      if (imap === undefined || smtp === undefined) throw new Error(`email account ${a.account}: imap and smtp are needed for an address that is not a Gmail one`);
      return { ...base("email", a), address: a.address.toLowerCase(), addresses: a.addresses.map((x) => x.toLowerCase()), password: secret(env, a.password), imap, smtp, mailboxes: a.mailboxes, tellAddress: a.tellAddress };
    }),
    composio,
  };
  const composioApiKey = composio.length > 0 ? secret(env, "COMPOSIO_API_KEY") : env.COMPOSIO_API_KEY || undefined;

  const mcpServers: Record<string, McpServer> = Object.fromEntries(
    Object.entries(file.mcpServers)
      // A server of a Clot that is not there is left out (loadConfigLeaving says so), never the whole file.
      .filter(([, server]) => server.clot === undefined || clotNames.has(server.clot))
      .map(([name, server]) => {
        const shared = { ...(server.clot === undefined ? {} : { clot: server.clot }), callable: server.callable };
        return [
          name,
          "command" in server
            ? { kind: "stdio" as const, command: server.command, args: server.args, env: values(env, server.env), ...(server.container ? { container: true } : {}), ...shared }
            : { kind: "http" as const, url: server.url, headers: values(env, server.headers), oauth: server.oauth, ...shared },
        ];
      }),
  );

  // The setup chat can write this one, so a fresh install starts without it. A Clot with a repository cannot be cloned without it.
  if (file.clots.some((c) => c.repoUrl !== undefined)) secret(env, "CLOT_GITHUB_TOKEN");

  // The example's address names no machine, so it is no address. A file that still has it loads as it did.
  const publicUrl = isPlaceholderAddress(file.publicUrl ?? "") ? "" : (file.publicUrl ?? "").replace(/\/+$/, "");
  const reachedFromOutside = sources.composio.length > 0 || Object.values(mcpServers).some((server) => server.kind === "http" && server.oauth);
  if (reachedFromOutside && (file.publicUrl ?? "") === "") throw new Error("Set the public address under General settings. Other services and sign-in links reach Clots through it (the Tailscale Funnel address).");

  return {
    timeZone: file.timeZone,
    image: file.image,
    ui: file.ui ?? {},
    intakePort: file.intake.port,
    rulebookDir: file.rulebookDir,
    hold: { quietMs: file.hold.quietSeconds * 1000, capMs: file.hold.capSeconds * 1000 },
    clots: file.clots,
    claudeToken: secret(env, "CLAUDE_CODE_OAUTH_TOKEN"),
    webhookSecret: secret(env, "GITHUB_WEBHOOK_SECRET"),
    rolloverPercent: file.rolloverPercent,
    maxProposals: file.maxProposals,
    askTimeoutMinutes: file.askTimeoutMinutes,
    maxWorkers: file.maxWorkers,
    maxBrowsers: file.maxBrowsers,
    publicUrl,
    gates: file.gates,
    spend: file.spend,
    sources,
    composioApiKey,
    mcpServers,
    permissions: Array.isArray(file.permissions) ? file.permissions : file.permissions === undefined ? [] : [file.permissions],
    projectPublication: file.projectPublication,
    models: file.models,
    engine: file.engine,
  };
}
