import { z } from "zod";

export * from "./github";
export * from "./unseen";
export * from "./import";
export * from "./onboarding";
export * from "./permissions";

/**
 * Request and response shapes of the daemon's UI API (/api/v1), shared by the daemon and the web app.
 * The daemon validates every request with them; the web app uses the types and validates what it forwards.
 */

export const UI_EVENT_TYPES = [
  "message.created",
  "message.delta",
  "message.done",
  /** A message's text was replaced (a widget rewritten after the checker's errors); the event carries the message as it now stands. */
  "message.updated",
  /** A widget's status changed (it was checked, rewritten or submitted); the event carries the block. */
  "widget.status",
  /** A Clapboard has a new version. */
  "clapboard.updated",
  /** A message and everything after it were removed from a Clot's chat (a rewind); the event carries { clot, from } with the first message gone. */
  "message.removed",
  "activity",
  "clot.state",
  /** A Clot's session began to close, moved on, or finished; carries { clot, closing }, null when none is under way. */
  "clot.closing",
  /** The engine under a Clot changed: ready, restarting, or failed and why. */
  "clot.engine",
  /** How much of a plan is used was read again; carries nothing. */
  "usage.changed",
  "ask.opened",
  "ask.updated",
  "ask.closed",
  "workers.updated",
  /** A Teach card changed (writing the skill, ready, saved, failed); the event carries { clot, card }. */
  "teach.updated",
  "config.changed",
  "clot.build",
  /** A Clot's browser changed: status, tabs, shown tab, control or recording. The event carries the whole BrowserState. */
  "browser.state",
  /** A new phone frame of a tab is available (fetch it); carries { clot, tabId, at } only. */
  "browser.frame",
  "integration.status",
  /** The onboarding chat moved on, began or ended; the event carries its OnboardingStatus. */
  "onboarding.changed",
  "resync",
] as const;
export type UiEventType = (typeof UI_EVENT_TYPES)[number];

/** Who may use the UI and where it is served; read by the web app's access check. */
export const identitySchema = z.object({
  owner: z.string().optional(),
  serveHost: z.string().optional(),
});
export type Identity = z.infer<typeof identitySchema>;

// ---------------------------------------------------------------- clots

export const CLOT_STATES = ["idle", "working", "paused", "failed"] as const;
export type ClotStateName = (typeof CLOT_STATES)[number];

/** A Clot's icon: a Phosphor icon (by component name) in one of eight colours, or an uploaded image. */
export const clotIconSchema = z.union([z.object({ phosphor: z.string().min(1).max(60), color: z.string().min(1).max(30) }), z.object({ upload: z.string().min(1).max(100) })]);
export type ClotIcon = z.infer<typeof clotIconSchema>;

/**
 * A session that is closing: how far it has got, and while it waits for the user's answers on memory cards, when it goes on
 * without them (ms).
 */
export const closingSchema = z.object({ phase: z.enum(["ready", "auditing", "waiting", "recap"]), deadline: z.number().nullable() });
export type Closing = z.infer<typeof closingSchema>;

/** The engine under a Clot whose sessions run on it. `restarting` is told once an outage has lasted some seconds; `switch-failed`: the Clot is still on the engine it was to leave. */
export const engineStateSchema = z.object({ state: z.enum(["off", "ready", "restarting", "failed", "signed-out", "switch-failed"]), reason: z.string().optional() });
export type EngineStateView = z.infer<typeof engineStateSchema>;

export const clotSummarySchema = z.object({
  name: z.string(),
  icon: clotIconSchema.optional(),
  state: z.enum(CLOT_STATES),
  reason: z.string().optional(),
  unread: z.number().int(),
  waiting: z.number().int(),
  /** The repository as owner/name; null for a Clot made without one. */
  repository: z.string().nullable(),
  /** The start of the Clot's newest reply, for the phone's Clots list; null before it has said anything. */
  preview: z.string().nullable(),
  /** Unix seconds a paused Clot resumes at, or null. */
  resumesAt: z.number().nullable(),
  /** Its container is still being built: the New Clot flow is not done. */
  building: z.boolean().optional(),
  /** Its session is closing. */
  closing: closingSchema.optional(),
  /** Absent for a Clot whose sessions Claude Code runs directly. */
  engine: engineStateSchema.optional(),
});
export type ClotSummary = z.infer<typeof clotSummarySchema>;

export const clotInfoSchema = z.object({
  name: z.string(),
  repository: z.string().nullable(),
  connections: z.array(z.object({ kind: z.enum(["email", "composio"]), account: z.string(), label: z.string(), toolkit: z.string().optional(), logo: z.string().optional(), shared: z.boolean() })),
});
export type ClotInfo = z.infer<typeof clotInfoSchema>;

// ---------------------------------------------------------------- messages

/** `onboarding` is a Clot's setup checklist; `setup` is a card of the scripted onboarding chat. */
export const MESSAGE_KINDS = ["user", "clot", "activity", "note", "ask", "workers", "teach", "onboarding", "setup"] as const;
export type MessageKindName = (typeof MESSAGE_KINDS)[number];

/** A diagnostic of the Claritee checker, as the UI shows it folded under a widget that could not be shown. */
export const diagnosticSchema = z.object({
  severity: z.enum(["error", "warning"]),
  message: z.string(),
  line: z.number().int(),
  column: z.number().int(),
  rule: z.string(),
  suggestion: z.string().optional(),
});

/** What was stored of a file a widget names: the id to download it by, and what its card shows. */
export const fileRefSchema = z.object({ path: z.string(), id: z.string(), name: z.string(), size: z.number().int() });
export type FileRefView = z.infer<typeof fileRefSchema>;

/**
 * One ```claritee fence of a message. The UI draws a block only when its status is `ok`: `retrying` is a skeleton (the Clot is being
 * asked to write it again), `failed` the "couldn't be shown" placeholder. A fence with no entry here is drawn as code.
 */
export const WIDGET_STATUSES = ["ok", "retrying", "failed"] as const;
export const widgetBlockSchema = z.object({
  /** Which ```claritee fence of the message, counting from 0 (a ```claritee-source fence does not count). */
  index: z.number().int(),
  status: z.enum(WIDGET_STATUSES),
  errors: z.array(diagnosticSchema).optional(),
  files: z.array(fileRefSchema).optional(),
  /** What was submitted, by input name, once it was: the widget then shows it, frozen, on every device. */
  submitted: z.record(z.string(), z.string()).optional(),
});
export type WidgetBlock = z.infer<typeof widgetBlockSchema>;

/**
 * What a hand-over note is drawn from (`data.handoff` of a `note` message): the Clot that sent, the Clot that got, which of the two
 * chats this note is in, and whether it is a task or the report on one. The note's text is what was sent.
 */
export const handoffNoteSchema = z.object({
  /** The Clot that sent what the note shows, and the Clot that got it. */
  from: z.string(),
  to: z.string(),
  /** Which of the two chats the note is in: "to" in the sender's, "from" in the receiver's. */
  side: z.enum(["to", "from"]),
  /** A task handed over, or the report that came back on one. Notes stored before reports existed are tasks. */
  kind: z.enum(["task", "report"]).default("task"),
});
export type HandoffNote = z.infer<typeof handoffNoteSchema>;

/** The hand-over a message is the note of, when it is one. */
export function handoffOf(message: { kind: string; data: Record<string, unknown> | null }): HandoffNote | undefined {
  if (message.kind !== "note") return undefined;
  const parsed = handoffNoteSchema.safeParse(message.data?.handoff);
  return parsed.success ? parsed.data : undefined;
}

/**
 * A message written about one memory card while its Clot's session was closing (`data.discuss` of a `user` message): the
 * card's proposal and revision, its title, and what became of the message.
 */
export const DISCUSSION_STATUSES = ["sent", "discussing", "answered", "revised", "queued"] as const;
export const discussionSchema = z.object({ proposal: z.number().int(), revision: z.number().int(), title: z.string(), status: z.enum(DISCUSSION_STATUSES) });
export type Discussion = z.infer<typeof discussionSchema>;

/** The card a message was written about, when it was. */
export function discussionOf(message: { kind: string; data: Record<string, unknown> | null }): Discussion | undefined {
  if (message.kind !== "user") return undefined;
  const parsed = discussionSchema.safeParse(message.data?.discuss);
  return parsed.success ? parsed.data : undefined;
}

export const messageViewSchema = z.object({
  id: z.string(),
  clot: z.string(),
  sessionId: z.string().nullable(),
  kind: z.enum(MESSAGE_KINDS),
  text: z.string(),
  ref: z.string().nullable(),
  data: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.number(),
  images: z.number().int(),
  /** The widgets of a Clot's reply, by fence; absent when it has none. */
  blocks: z.array(widgetBlockSchema).optional(),
});
export type MessageView = z.infer<typeof messageViewSchema>;

/** An image a message carries, as a data URL: the browser sends it as the user pasted or picked it, after shrinking it. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES = 6;

export const sendMessageSchema = z.object({
  /** Made by the client, and reused when a send is retried: the daemon stores a message ID once. */
  id: z.string().min(8).max(64),
  text: z.string().max(100_000),
  images: z.array(z.string().max(Math.ceil(MAX_IMAGE_BYTES * 1.4))).max(MAX_IMAGES).default([]),
  /** Set when the message is a widget's submit: which block of which message. It is never feedback to an open ask. */
  widget: z.object({ messageId: z.string().min(1).max(64), block: z.number().int().min(0).max(1000), /** What each input held, exactly: the text lines are only for the Clot. */ values: z.record(z.string().max(2000), z.string().max(100_000)).optional() }).optional(),
  /** Set when the message is a Clapboard's submit: the Clapboard's name. */
  clapboard: z.string().regex(/^[a-z0-9-]{1,48}$/).optional(),
  /** Set when the message is about one memory card, from the card's Discuss: its proposal and the revision shown. It is never feedback to an ask. */
  discuss: z.object({ proposal: z.number().int().positive(), revision: z.number().int().positive() }).optional(),
});
export type SendMessage = z.infer<typeof sendMessageSchema>;

// ---------------------------------------------------------------- asks

export const ASK_TIMERS = ["calm", "calling", "urgent"] as const;
export type AskTimerName = (typeof ASK_TIMERS)[number];

/** One path of a project change, exactly: null text says there is no such file on that side. */
export const projectFileSchema = z.object({
  op: z.enum(["add", "edit", "remove", "link"]),
  path: z.string(),
  movedFrom: z.string().optional(),
  movedTo: z.string().optional(),
  beforeMode: z.enum(["100644", "120000"]).nullable(),
  afterMode: z.enum(["100644", "120000"]).nullable(),
  before: z.string().nullable(),
  after: z.string().nullable(),
});
export type ProjectFile = z.infer<typeof projectFileSchema>;

/** What a card shows of a change to a repository besides the reasons, which are never published. */
export const projectCardSchema = z.object({
  repository: z.string(),
  target: z.string(),
  pull: z.object({ number: z.number().int(), title: z.string(), url: z.string(), reason: z.string() }).optional(),
  /** What happens in each case, in the order they are looked at. */
  conditions: z.array(z.string()),
  timing: z.string(),
  /** The owner has approved such a change before, so how it is published need not be spelled out. */
  familiar: z.boolean().optional(),
  files: z.array(projectFileSchema),
  /** Part of it looks like a secret now, so no file is shown. */
  withheld: z.boolean().optional(),
  labels: z.array(z.string()),
  audience: z.string(),
  notes: z.array(z.string()),
  /** Set when it takes an earlier change back, and how. */
  inverse: z.enum(["cancel", "compensate", "revert"]).optional(),
});
export type ProjectCard = z.infer<typeof projectCardSchema>;

/** Where an approved project change stands, on its folded card and on the messages about it. */
export const publicationViewSchema = z.object({
  proposal: z.number().int(),
  revision: z.number().int(),
  title: z.string(),
  phase: z.string(),
  label: z.string(),
  text: z.string(),
  tone: z.enum(["waiting", "done", "attention"]),
  pull: z.object({ number: z.number().int(), url: z.string() }).optional(),
  action: z.string().optional(),
});
export type PublicationView = z.infer<typeof publicationViewSchema>;

export const askViewSchema = z.object({
  heading: z.string(),
  shortHeading: z.string(),
  rows: z.array(z.object({ label: z.string(), value: z.string(), href: z.string().optional() })),
  previous: z.string().optional(),
  body: z.string().optional(),
  /** The body is words to read, not code. */
  bodyProse: z.boolean().optional(),
  bodyEditable: z.boolean().optional(),
  labels: z.object({ allow: z.string(), block: z.string() }).optional(),
  /** A choice's questions, each with its options and the Clot's picks (by index), and how a pick is labelled ("Nadia's pick"). */
  questions: z.array(z.object({ question: z.string(), multiSelect: z.boolean(), options: z.array(z.object({ punchline: z.string(), description: z.string().optional() })), picks: z.array(z.number().int()) })).optional(),
  pickLabel: z.string().optional(),
  warning: z.string().optional(),
  image: z.object({ file: z.string(), alt: z.string() }).optional(),
  openBrowser: z.boolean().optional(),
  /** A memory proposal: why, whom it is recommended for, and what each choice would write and do, shown before it is made. */
  proposal: z
    .object({
      revision: z.number().int(),
      reason: z.string(),
      recommended: z.enum(["clot", "all", "project"]),
      recommendedWhy: z.string(),
      /** Part of the change is already written (a move made halfway): declining leaves that as it is. */
      partly: z.boolean().optional(),
      /** Which proposal the card is of, and the memory's name, for a message about it. */
      id: z.number().int(),
      title: z.string(),
      /** What declining leaves, when it is not what declining any proposal does. */
      deny: z.string().optional(),
      project: projectCardSchema.optional(),
      choices: z
        .array(
          z.object({
            scope: z.enum(["clot", "all", "project"]),
            label: z.string(),
            consequence: z.string(),
            file: z.string(),
            listed: z.string(),
            body: z.string(),
            previous: z.string().optional(),
            /** A change across formats, one entry for each thing it writes: its full before and after. `code`: commands and scripts, not words. */
            changes: z.array(z.object({ title: z.string(), where: z.string().optional(), before: z.string().optional(), after: z.string().optional(), code: z.boolean().optional() })).optional(),
            /** Which calls a permission change covers, and which reach the same thing another way. */
            coverage: z.object({ covered: z.array(z.string()), uncovered: z.array(z.string()) }).optional(),
            /** When it takes effect, when that is not at once. */
            activation: z.string().optional(),
          }),
        )
        .min(1),
    })
    .optional(),
});
export type AskView = z.infer<typeof askViewSchema>;

export const askSnapshotSchema = z.object({
  id: z.number().int(),
  clot: z.string(),
  kind: z.string(),
  summary: z.string(),
  view: askViewSchema,
  /** Unix milliseconds; null for an ask that waits for the user however long that takes. */
  deadline: z.number().nullable(),
  timer: z.enum(ASK_TIMERS),
  state: z.enum(["open", "busy"]),
  openedAt: z.number(),
  outsider: z.boolean(),
  /** The ID of the chat message that holds its card, so Open in chat can scroll to it. */
  messageId: z.string().nullable().optional(),
});
export type AskSnapshot = z.infer<typeof askSnapshotSchema>;

/** The answer to an ask. A choice's is the options taken in each of its questions, by index. */
export const askAnswerSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("allow") }),
  z.object({ action: z.literal("block") }),
  z.object({ action: z.literal("edit"), body: z.string().max(200_000) }),
  z.object({ action: z.literal("pick"), picks: z.array(z.array(z.number().int().min(0).max(9)).max(10)).min(1).max(10) }),
  // A memory proposal's answers name the revision they were given to.
  z.object({ action: z.literal("apply"), scope: z.enum(["clot", "all", "project"]), revision: z.number().int().min(1) }),
  z.object({ action: z.literal("deny"), revision: z.number().int().min(1) }),
]);
export type AskAnswerBody = z.infer<typeof askAnswerSchema>;

export const answerRequestSchema = z.object({ answer: askAnswerSchema, key: z.string().min(1).max(64).optional() });
export type AnswerRequest = z.infer<typeof answerRequestSchema>;

/**
 * How an ask ended, as a type of its own so the card's icon never depends on the outcome's words:
 * approved (also with the user's edits, and a choice the user picked), declined (by the user),
 * timed_out (nobody answered; a choice goes with the Clot's pick), failed (approved but not carried
 * out, unclear, or the daemon stopped meanwhile), feedback (the user's reply was passed on instead
 * of an answer) and withdrawn (what it would act on changed).
 */
export const askResultSchema = z.enum(["approved", "declined", "timed_out", "failed", "feedback", "withdrawn"]);
export type AskResult = z.infer<typeof askResultSchema>;

export const answerResponseSchema = z.object({ outcome: z.string().nullable(), result: askResultSchema.nullable().optional() });
export type AnswerResponse = z.infer<typeof answerResponseSchema>;

/** What a chat's `ask` message shows: the open ask, or how a closed one ended. */
export const askCardSchema = z.object({
  id: z.number().int(),
  state: z.enum(["open", "busy", "closed"]),
  snapshot: askSnapshotSchema.optional(),
  /** For a closed one. */
  view: askViewSchema.optional(),
  summary: z.string().optional(),
  outcome: z.string().optional(),
  /** How it ended; absent on rows closed before it was kept (shown as approved). */
  result: askResultSchema.optional(),
});
export type AskCard = z.infer<typeof askCardSchema>;

export const messagePageSchema = z.object({
  /** Newest first. */
  messages: z.array(messageViewSchema.extend({ ask: askCardSchema.optional(), workers: z.array(z.lazy(() => workerViewSchema)).optional(), teach: z.lazy(() => teachCardSchema).optional() })),
  hasMore: z.boolean(),
});
export type MessagePage = z.infer<typeof messagePageSchema>;

// ---------------------------------------------------------------- commands, workers, preferences

export const commandSchema = z.object({
  /** What follows the slash: "close", "calendar undo". */
  name: z.string(),
  /** The arguments it takes, in plain English: "low or medium". Empty when it takes none. */
  options: z.string(),
  /** The command does nothing without the options text (an effort level, an account): the menu completes it instead of running it. */
  required: z.boolean(),
  description: z.string(),
});
export type CommandInfo = z.infer<typeof commandSchema>;

export const WORKER_STATUSES = ["queued", "running", "pr-open", "done", "stopped", "failed"] as const;
export type WorkerStatusName = (typeof WORKER_STATUSES)[number];

export const workerViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  brief: z.string(),
  /** "Sonnet 5.6" */
  model: z.string(),
  effort: z.string(),
  status: z.enum(WORKER_STATUSES),
  pr: z.string().optional(),
});
export type WorkerView = z.infer<typeof workerViewSchema>;

export const workersResponseSchema = z.object({ turnId: z.string(), clot: z.string(), workers: z.array(workerViewSchema) });
export type WorkersResponse = z.infer<typeof workersResponseSchema>;

/** What a rewind leaves done, listed for the confirm dialog: an ask that was carried out, or a pull request a removed turn's worker opened. */
export const irreversibleSchema = z.object({ kind: z.enum(["ask", "pull-request"]), text: z.string() });
export type Irreversible = z.infer<typeof irreversibleSchema>;

/** The dry run of a rewind: what would stay done. */
export const rewindPlanSchema = z.object({ irreversible: z.array(irreversibleSchema) });
export type RewindPlan = z.infer<typeof rewindPlanSchema>;

/** A rewind's answer: the message's text and pictures (as data URLs), to put back in the composer. */
export const rewindResponseSchema = z.object({ text: z.string(), images: z.array(z.string()) });
export type RewindResponse = z.infer<typeof rewindResponseSchema>;

export const THEMES = ["system", "light", "dark"] as const;
export const CONTENT_WIDTHS = ["wide", "medium", "narrow"] as const;

/** The UI's own preferences: kept by the daemon so they follow the user from one device to the next. */
export const uiPrefsSchema = z.object({
  theme: z.enum(THEMES).default("system"),
  contentWidth: z.enum(CONTENT_WIDTHS).default("wide"),
  /** The side pane's width per Clot, as a fraction of the window (0 to 1). */
  paneWidths: z.record(z.string(), z.number().min(0).max(1)).default({}),
  notificationsDismissed: z.boolean().default(false),
});
export type UiPrefs = z.infer<typeof uiPrefsSchema>;
/** Part of the preferences: only what is given changes. */
export const uiPrefsPatchSchema = z.object({
  theme: z.enum(THEMES).optional(),
  contentWidth: z.enum(CONTENT_WIDTHS).optional(),
  paneWidths: z.record(z.string(), z.number().min(0).max(1)).optional(),
  notificationsDismissed: z.boolean().optional(),
});

// ---------------------------------------------------------------- integrations (connecting services)

export const AUDIENCE_NAMES = ["private", "team", "public"] as const;
export type AudienceName = (typeof AUDIENCE_NAMES)[number];

/** How a toolkit connects: Composio's own sign-in (oauth), a key the user pastes, or not at all. */
export const TOOLKIT_AUTH = ["oauth", "key", "none"] as const;
export type ToolkitAuth = (typeof TOOLKIT_AUTH)[number];

export const toolkitSummarySchema = z.object({
  slug: z.string(),
  name: z.string(),
  logo: z.string().optional(),
  description: z.string().optional(),
  auth: z.enum(TOOLKIT_AUTH),
  /** Whether Composio has a webhook trigger type for it (the polling time is used only when it has none). Absent when not known yet. */
  webhooks: z.boolean().optional(),
});
export type ToolkitSummaryView = z.infer<typeof toolkitSummarySchema>;
export const toolkitListSchema = z.object({ toolkits: z.array(toolkitSummarySchema) });

export const SETTING_TYPES = ["text", "integer", "number", "switch", "choice", "text-list", "integer-list"] as const;
/** One thing the dialog asks for: a connection field that is not a secret, or a setting a trigger requires. */
export const settingSchema = z.object({
  name: z.string(),
  label: z.string(),
  help: z.string().optional(),
  default: z.string().optional(),
  type: z.enum(SETTING_TYPES),
  /** The values a `choice` takes. */
  options: z.array(z.string()).optional(),
});
export type Setting = z.infer<typeof settingSchema>;
export type SettingValue = string | number | boolean | string[] | number[];

/**
 * What a setting holds, from what was typed (or sent), in the type the service takes; or why it cannot be. Every setting is
 * required. A list is given as text with commas, or as a list already.
 */
export function parseSettingValue(setting: Setting, raw: unknown): { ok: true; value: SettingValue } | { ok: false; error: string } {
  const ok = (value: SettingValue) => ({ ok: true as const, value });
  const no = (error: string) => ({ ok: false as const, error });
  const text = typeof raw === "string" ? raw.trim() : undefined;
  const whole = setting.type === "integer" || setting.type === "integer-list";
  const numberOf = (item: unknown): number | undefined => {
    const n = typeof item === "number" ? item : typeof item === "string" && item.trim() !== "" ? Number(item.trim()) : NaN;
    return (whole ? Number.isSafeInteger(n) : Number.isFinite(n)) ? n : undefined;
  };
  switch (setting.type) {
    case "text":
      return text ? ok(text) : no("Enter a value.");
    case "choice":
      return text !== undefined && (setting.options ?? []).includes(text) ? ok(text) : no("Choose one of the options.");
    case "switch":
      return typeof raw === "boolean" ? ok(raw) : no("Turn it on or off.");
    case "integer":
    case "number": {
      const n = numberOf(raw);
      return n === undefined ? no(whole ? "Enter a whole number." : "Enter a number.") : ok(n);
    }
    default: {
      const items = (Array.isArray(raw) ? raw : (text ?? "").split(",")).map((item) => (typeof item === "string" ? item.trim() : item)).filter((item) => item !== "");
      if (items.length === 0) return no("Enter at least one value.");
      if (setting.type === "text-list") return items.every((item) => typeof item === "string") ? ok(items as string[]) : no("Enter words, separated by commas.");
      const numbers = items.map(numberOf);
      return numbers.every((n) => n !== undefined) ? ok(numbers as number[]) : no("Enter whole numbers, separated by commas.");
    }
  }
}

export const setupTriggerSchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  /** Composio checks for it on a schedule, rather than the service telling it. */
  polled: z.boolean(),
  settings: z.array(settingSchema),
  /** The dialog cannot ask for what it needs: a Clot can set it up. */
  unsupported: z.literal(true).optional(),
});
export type SetupTrigger = z.infer<typeof setupTriggerSchema>;

/** `GET /integrations/toolkits/:slug/setup`: what the Options step asks for a toolkit, with what a tool being edited holds now. */
export const setupViewSchema = z.object({
  auth: z.enum(TOOLKIT_AUTH),
  /** One of the daemon's own toolkits, whose entry and options are fixed: it has no fields or triggers here. */
  builtin: z.boolean(),
  /** Why the dialog cannot set it up. */
  problem: z.string().optional(),
  fields: z.array(settingSchema),
  triggers: z.array(setupTriggerSchema),
  current: z.object({ fields: z.record(z.string(), z.string()), triggers: z.record(z.string(), z.record(z.string(), z.unknown())) }).optional(),
});
export type SetupView = z.infer<typeof setupViewSchema>;

/** One connection attempt: what the dialog's Options step sends when Finish is pressed. `clot` absent = shared with every Clot. */
export const configureBodySchema = z.object({
  toolkit: z.string().regex(/^[a-z][a-z0-9_]*$/).max(64),
  clot: z.string().min(1).max(80).optional(),
  audience: z.enum(AUDIENCE_NAMES),
  selfIsUser: z.boolean(),
  events: z.boolean(),
  pollMinutes: z.number().int().min(1).max(1440).optional(),
  /** Google Calendar: how long before an event each reminder comes ("24h", "90m", "2d"). */
  leadTimes: z.array(z.string().regex(/^\d{1,4}[mhd]$/)).min(1).max(10).optional(),
  /** Stripe: also tell the Clot when a customer finishes paying at checkout. */
  checkoutCompleted: z.boolean().optional(),
  /** The values of the connection fields that are not secrets, by Composio's names. An omitted one takes Composio's default. */
  fields: z.record(z.string().max(120), z.string().max(500)).optional(),
  /** The triggers chosen, each with the settings it requires. */
  triggers: z.array(z.object({ slug: z.string().max(120), config: z.record(z.string().max(120), z.unknown()) })).max(200).optional(),
  /** The same job again, after Back: it is updated, never doubled. */
  jobId: z.string().min(1).max(64).optional(),
  /** `<toolkit>:<account>` of the tool whose settings are being edited. */
  replaces: z.string().min(1).max(120).optional(),
});
export type ConfigureBody = z.infer<typeof configureBodySchema>;

export const INTEGRATION_STATES = ["working", "oauth", "key", "active", "failed"] as const;
export type IntegrationState = (typeof INTEGRATION_STATES)[number];

/** The data of an `integration.status` event. */
export const integrationStatusSchema = z.object({
  jobId: z.string(),
  toolkit: z.string(),
  state: z.enum(INTEGRATION_STATES),
  link: z.string().optional(),
  /** How to get the API key: plain text, at most 1,200 characters. */
  instructions: z.string().optional(),
  keyName: z.string().optional(),
  error: z.string().optional(),
  /** It failed for a value the options step can give. */
  needsOptions: z.boolean().optional(),
  /** Milliseconds since the epoch at which Done may be enabled (the link's time plus 5 s). */
  oauthReadyAt: z.number().optional(),
  /** The tool is saved, but only a restart of the daemon finishes wiring it (a built-in toolkit's own handlers). */
  needsRestart: z.boolean().optional(),
});
export type IntegrationStatus = z.infer<typeof integrationStatusSchema>;

/** `GET /integrations/jobs/:jobId`: the status, with the toolkit's name and the Clot it is for. */
export const integrationJobSchema = integrationStatusSchema.extend({
  name: z.string(),
  clot: z.string().nullable(),
  /** The entry is held until the Clot it names is created (New Clot's Tools step). */
  held: z.boolean().optional(),
});
export type IntegrationJob = z.infer<typeof integrationJobSchema>;

export const jobKeyBodySchema = z.object({ value: z.string().min(1).max(4000) });

export const TOOL_STATUSES = ["active", "waiting", "failed", "unknown"] as const;
export const toolViewSchema = z.object({
  /** `<toolkit>:<account>` */
  id: z.string(),
  toolkit: z.string(),
  account: z.string(),
  clot: z.string().nullable(),
  shared: z.boolean(),
  audience: z.enum(AUDIENCE_NAMES),
  /** How the tool was set up, for Edit settings. */
  selfIsUser: z.boolean(),
  events: z.boolean(),
  pollMinutes: z.number().int().optional(),
  /** Google Calendar: the lead times of its reminders, as given ("24h"). */
  leadTimes: z.array(z.string()).optional(),
  /** Stripe: whether completed checkouts are told. */
  checkoutCompleted: z.boolean().optional(),
  logo: z.string().optional(),
  status: z.enum(TOOL_STATUSES),
  restartNeeded: z.literal(true).optional(),
});
export type ToolView = z.infer<typeof toolViewSchema>;

/** An MCP server in Settings, Integrations. Its keys are never given: only what runs or where it is. */
export const mcpServerViewSchema = z.object({
  name: z.string(),
  url: z.string().optional(),
  command: z.array(z.string()).optional(),
  clot: z.string().nullable(),
  status: z.enum(["connected", "starting", "needs login", "failing", "not connected"]),
  reason: z.string().optional(),
  /** A command server that runs in a container of its own. */
  container: z.boolean(),
  /** Whether Clots may run its tools with mcp_call; otherwise it is only watched. */
  callable: z.boolean(),
});
export type McpServerView = z.infer<typeof mcpServerViewSchema>;

export const inboxBodySchema = z.object({
  address: z.email().max(200),
  account: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/).optional(),
  /** Needed to add an inbox; optional when editing one (left out, the saved password stays). */
  password: z.string().min(1).max(500).optional(),
  mailboxes: z.array(z.string().min(1).max(100)).min(1).max(10).default(["INBOX"]),
  clot: z.string().optional(),
  imap: z.object({ host: z.string().min(1).max(200), port: z.number().int().min(1).max(65535) }).optional(),
  smtp: z.object({ host: z.string().min(1).max(200), port: z.number().int().min(1).max(65535) }).optional(),
  /** Other addresses delivered into this inbox. Given, it replaces the saved list (empty clears it). */
  addresses: z.array(z.email().max(200)).max(20).optional(),
  /** Whether the Clots are told the inbox's address, or only its name. */
  tellAddress: z.boolean().optional(),
});
export type InboxBody = z.infer<typeof inboxBodySchema>;

/**
 * What a person reads when something fails, worded in one place for the daemon and the web app alike: text that came from the
 * network, Composio, GitHub, Docker, git or a validator is shown only as a sentence for people, or as a plain line for the kind of failure.
 */

/** What an unknown failure says when there is nothing more specific. */
export const GENERIC_ERROR = "Something went wrong. Try again in a moment.";

/** Text that is a raw status, class, code or stack in a sentence's clothes. */
const RAW = /\b(?:HTTP|status|code)\s*[:=]?\s*[1-5]\d\d\b|\b[45]\d\d\s+[A-Z][a-z]|\bE[A-Z]{4,}\b|[{}]|\bat\s+\S+:\d+|\n|\bundefined\b|\[object|\bnull\b/;

/**
 * Whether text can be shown as it is: a sentence the daemon wrote for a person ("There is a Clot named Home already."), not a code,
 * a status line, a stack or a library's message ("invalid request", "Failed with 500", "TypeError: x", "Too small: expected...").
 */
export function isSentence(text: string): boolean {
  if (text.length < 8 || text.length > 240) return false;
  if (!/^[A-Z0-9]/.test(text) || !/[.?!"')]$/.test(text)) return false;
  if (/^Failed with \d+/.test(text) || /^\w*Error\b/.test(text) || RAW.test(text)) return false;
  // The words of a validator, not of a person.
  if (/^(Invalid|Required|Expected|Too (small|big)|Unrecognized|String must|Number must)\b/.test(text)) return false;
  return true;
}

/** Known failures that arrive as raw text (from Composio, GitHub, Docker, git, the network, a validator), and what to tell a person. First match wins. */
const KNOWN: [RegExp, string][] = [
  [/cannot connect to the docker|docker daemon|docker_engine|dockerDesktop|error during connect|docker.*not running/i, "Docker isn't responding. Open Docker Desktop, then try again."],
  [/could not read from remote|repository not found|authentication failed for|fatal: |remote: /i, "The repository could not be downloaded. Check its name and that the Clots account can reach it."],
  [/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ENETUNREACH|socket hang up|fetch failed|network|offline/i, "The connection failed. Check the internet connection and try again."],
  [/ETIMEDOUT|timed? ?out|timeout|aborted/i, "The service took too long to answer. Try again."],
  [/\b429\b|rate.?limit|too many requests|quota/i, "The service is limiting requests right now. Wait a few minutes and try again."],
  [/\b401\b|unauthori[sz]ed|bad credentials|invalid[ _-]?(api[ _-]?)?(key|token|credentials)|authentication|expired token|revoked/i, "The service did not accept the sign-in. Connect it again and try once more."],
  [/\b403\b|forbidden|permission denied|access denied|not permitted/i, "That account isn't allowed to do that. Check its access and try again."],
  [/\b404\b|not found|no such/i, "That could not be found. It may have been removed."],
  [/\b5\d\d\b|bad gateway|service unavailable|gateway time-?out|internal server error|overloaded/i, "The service is having trouble right now. Try again in a moment."],
  [/^(Invalid|Required|Expected|Too (small|big)|Unrecognized|String must|Number must)\b|\bexpected .+ received\b|\bzod\b|\bschema\b/i, "That value isn't allowed. Check it and try again."],
];

/**
 * What to tell a person about text that came from somewhere else (a job's failure, a field's reason, a config file's error): the text
 * itself when it is a sentence for people, a plain line for a kind of failure it names, otherwise `fallback`. Never the raw text.
 */
export function readableText(text: unknown, fallback: string): string {
  if (typeof text !== "string") return fallback;
  const trimmed = text.trim();
  if (isSentence(trimmed)) return trimmed;
  for (const [pattern, sentence] of KNOWN) if (pattern.test(trimmed)) return sentence;
  return fallback;
}

/** What a failed build says above its log, by what the log shows. The log is for troubleshooting; this line says what to do. */
export function readableBuildFailure(log: string | undefined): string {
  // The command that failed is not why it failed: `docker run --network …` is no network trouble.
  const said = (log ?? "").replace(/^.*Command failed:.*$/gm, "");
  const known = KNOWN.slice(0, 5).find(([pattern]) => pattern.test(said));
  return known === undefined ? "The build did not finish. The log below shows where it stopped." : `${known[1]} The log below has the details.`;
}


/** The part of a validator's issue this reads: zod's issues have these fields. */
export interface IssueLike {
  code: string;
  message: string;
  minimum?: unknown;
  maximum?: unknown;
  origin?: unknown;
  format?: unknown;
}

/** A validator's refusal of one value, in words a person reads beside a field ("That must be at least 1."). */
export function readableIssue(issue: IssueLike): string {
  const count = issue.origin === "string" || issue.origin === "array" ? " characters or items" : "";
  if (issue.code === "too_small" && issue.minimum !== undefined) return issue.origin === "string" && issue.minimum === 1 ? "A value is needed." : `That must be at least ${String(issue.minimum)}${count === "" ? "" : " long"}.`;
  if (issue.code === "too_big" && issue.maximum !== undefined) return `That must be at most ${String(issue.maximum)}${count === "" ? "" : " long"}.`;
  if (issue.code === "invalid_format" && (issue.format === "url" || issue.format === "email")) return issue.format === "url" ? "That isn't a valid web address." : "That isn't a valid email address.";
  if (issue.code === "invalid_type") return "That isn't the kind of value this needs. Check it and try again.";
  return readableText(issue.message, "That value isn't allowed. Check it and try again.");
}

/** A part of a widget that failed while it was drawn (a missing variable, a step limit): the Clot is told in a note, once. */
export const widgetErrorSchema = z.object({ block: z.number().int().min(0).max(1000), message: z.string().min(1).max(300) });
export type WidgetError = z.infer<typeof widgetErrorSchema>;

/** The same for a Clapboard: a part failed while the browser drew its newest version. */
export const clapboardErrorSchema = z.object({ version: z.number().int().min(0), message: z.string().min(1).max(300) });
export type ClapboardError = z.infer<typeof clapboardErrorSchema>;

// ---------------------------------------------------------------- clapboards

export const clapboardSummarySchema = z.object({ slug: z.string(), title: z.string(), version: z.number().int(), updatedAt: z.number() });
export type ClapboardSummary = z.infer<typeof clapboardSummarySchema>;

/** A Clapboard as the web app draws it: its newest source, and the stored copies of the files it names. */
export const clapboardViewSchema = clapboardSummarySchema.extend({ source: z.string(), files: z.array(fileRefSchema) });
export type ClapboardView = z.infer<typeof clapboardViewSchema>;

/** What the user's devices saved in a Clapboard, by variable. */
export const clapboardStateSchema = z.object({ values: z.record(z.string(), z.unknown()) });
export type ClapboardState = z.infer<typeof clapboardStateSchema>;

/** Values changed on a device, each with the time it changed there: the newest write of a variable wins. */
export const putClapboardStateSchema = z.object({
  changes: z
    .array(z.object({ name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), value: z.unknown(), at: z.number() }))
    .min(1)
    .max(50),
});
export type PutClapboardState = z.infer<typeof putClapboardStateSchema>;

// The browser (stage 5).

/** Who has the browser: the Clot, or the user (taking over, answering an intervention, or teaching). */
export const controlViewSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("clot") }),
  z.object({
    mode: z.literal("user"),
    via: z.enum(["takeover", "intervention", "teach"]),
    instruction: z.string().optional(),
    askId: z.string().optional(),
  }),
]);
export type ControlView = z.infer<typeof controlViewSchema>;

export const browserTabViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  favicon: z.string().optional(),
  /** "main" or a worker's id. */
  owner: z.string(),
  /** "Main", or the worker's title. */
  ownerLabel: z.string(),
});
export type BrowserTabView = z.infer<typeof browserTabViewSchema>;

export const browserStateSchema = z.object({
  clot: z.string(),
  status: z.enum(["stopped", "starting", "waiting", "running"]),
  /** While waiting: how many browsers are running on the machine. */
  waitingFor: z.number().int().optional(),
  tabs: z.array(browserTabViewSchema),
  shownTabId: z.string().optional(),
  control: controlViewSchema,
  recording: z.object({ startedAt: z.number() }).optional(),
});
export type BrowserState = z.infer<typeof browserStateSchema>;

export const browserFrameEventSchema = z.object({ clot: z.string(), tabId: z.string(), at: z.number() });
export type BrowserFrameEvent = z.infer<typeof browserFrameEventSchema>;

// Teach and taught skills (stage 5).

export const TEACH_SCOPES = ["clot", "all"] as const;
export const teachStartSchema = z.object({ scope: z.enum(TEACH_SCOPES) });
export type TeachStart = z.infer<typeof teachStartSchema>;

export const TEACH_STATUSES = ["recording", "writing", "ready", "failed", "saved", "discarded", "redone", "lost"] as const;
export type TeachStatusName = (typeof TEACH_STATUSES)[number];

/** What a chat's `teach` message shows: where a taught task stands, and once it is ready, the skill the Teach worker wrote. */
export const teachCardSchema = z.object({
  id: z.string(),
  clot: z.string(),
  scope: z.enum(TEACH_SCOPES),
  status: z.enum(TEACH_STATUSES),
  /** The skill's name, once the worker has written it. */
  skillName: z.string().optional(),
  summary: z.string().optional(),
  /** The actual SKILL.md. */
  skillMd: z.string().optional(),
  /** What the writer said when it finished: the dry run's outcome. */
  report: z.string().optional(),
  /** Why it cannot be saved, or why the recording failed. */
  problem: z.string().optional(),
  steps: z.number().int(),
});
export type TeachCard = z.infer<typeof teachCardSchema>;

export const teachUpdatedEventSchema = z.object({ clot: z.string(), card: teachCardSchema });
export type TeachUpdatedEvent = z.infer<typeof teachUpdatedEventSchema>;

/** A skill, agent or command in settings, taught or imported: one Clot's own (`clot` names it) or every Clot's. */
export const skillViewSchema = z.object({
  scope: z.enum(TEACH_SCOPES),
  clot: z.string().optional(),
  name: z.string(),
  description: z.string(),
  source: z.enum(["taught", "imported"]),
  type: z.enum(["skill", "agent", "command"]),
});
export type SkillView = z.infer<typeof skillViewSchema>;
export const skillsResponseSchema = z.object({ skills: z.array(skillViewSchema) });
export type SkillsResponse = z.infer<typeof skillsResponseSchema>;

// Signing in to Claude from the web UI (onboarding stage 1): one sign-in, which every Clot uses.

/** What Settings shows for the Claude sign-in. `email` is empty when the CLI left a login but not whose. */
export const claudeAccountStateSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("signed-in"), email: z.string() }),
  z.object({ state: z.literal("expired") }),
  z.object({ state: z.literal("signed-out") }),
]);
export type ClaudeAccountState = z.infer<typeof claudeAccountStateSchema>;

/** One sign-in attempt, as the Sign-in card shows it. The URL is only ever a claude.ai or console.anthropic.com one. */
export const claudeLoginAttemptSchema = z.discriminatedUnion("state", [
  z.object({ id: z.string(), state: z.literal("starting") }),
  z.object({ id: z.string(), state: z.literal("waiting"), url: z.string() }),
  z.object({ id: z.string(), state: z.literal("checking") }),
  z.object({ id: z.string(), state: z.literal("done"), email: z.string().optional() }),
  z.object({ id: z.string(), state: z.literal("failed"), error: z.string() }),
]);
export type ClaudeLoginAttempt = z.infer<typeof claudeLoginAttemptSchema>;

export const claudeLoginStatusSchema = z.object({ account: claudeAccountStateSchema, attempt: claudeLoginAttemptSchema.nullable(), /** What a sign-out could not finish. */ notice: z.string().optional() });
export type ClaudeLoginStatus = z.infer<typeof claudeLoginStatusSchema>;

/** The code claude.ai shows after sign-in. It goes to the login's stdin and nowhere else: never logged, stored or put in an event. */
export const claudeLoginCodeSchema = z.object({ attemptId: z.string().min(1), code: z.string().trim().min(1).max(2000) });
export type ClaudeLoginCode = z.infer<typeof claudeLoginCodeSchema>;

export const claudeLoginCancelSchema = z.object({ attemptId: z.string().min(1) });
export type ClaudeLoginCancel = z.infer<typeof claudeLoginCancelSchema>;

/** One sign-in to ChatGPT, as its dialog shows it: the person types the code at the page, which is only ever one of auth.openai.com. */
export const chatGptLoginAttemptSchema = z.discriminatedUnion("state", [
  z.object({ id: z.string(), state: z.literal("starting") }),
  z.object({ id: z.string(), state: z.literal("waiting"), url: z.string(), code: z.string() }),
  z.object({ id: z.string(), state: z.literal("done") }),
  z.object({ id: z.string(), state: z.literal("failed"), error: z.string() }),
]);
export type ChatGptLoginAttempt = z.infer<typeof chatGptLoginAttemptSchema>;

/** One window of a plan's usage. `minutes` is its length; `resetsAt` is in Unix seconds. */
export const usageWindowSchema = z.object({ minutes: z.number().optional(), percent: z.number(), resetsAt: z.number() });
export type UsageWindowView = z.infer<typeof usageWindowSchema>;

/** The ChatGPT plan: `unused` when no Clot runs on it, `starting` while its engine is on its way. */
export const chatGptStatusSchema = z.object({
  state: z.enum(["unused", "starting", "failed", "signed-in", "signed-out"]),
  /** The Clot that runs on it. */
  clot: z.string().optional(),
  /** Whose sign-in it is, when that is known. */
  email: z.string().optional(),
  reason: z.string().optional(),
  windows: z.array(usageWindowSchema),
  attempt: chatGptLoginAttemptSchema.nullable(),
});
export type ChatGptStatus = z.infer<typeof chatGptStatusSchema>;

export const modelChoiceSchema = z.object({ model: z.string(), effort: z.string() });
export type ModelChoiceView = z.infer<typeof modelChoiceSchema>;
export const roleChoicesSchema = z.object({ main: modelChoiceSchema, everyday: modelChoiceSchema, light: modelChoiceSchema, hard: modelChoiceSchema });
export type RoleChoicesView = z.infer<typeof roleChoicesSchema>;
export const planModelsSchema = z.object({ claude: roleChoicesSchema, chatgpt: roleChoicesSchema });
export type PlanModels = z.infer<typeof planModelsSchema>;

/** Settings, Models. `main` in the catalogue: the model may run a main chat. */
export const modelsPageSchema = z.object({
  models: planModelsSchema,
  catalog: z.array(z.object({ id: z.string(), plan: z.enum(["claude", "chatgpt"]), name: z.string(), main: z.boolean() })),
  efforts: z.array(z.string()),
  claudeWindows: z.array(usageWindowSchema),
  chatgpt: chatGptStatusSchema,
  error: z.string().optional(),
});
export type ModelsPage = z.infer<typeof modelsPageSchema>;
