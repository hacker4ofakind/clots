import { ADDRESS_UNREACHED, isTimeZone, ONBOARDING_KEYS, readableIssue, type KeyRow, type OnboardingKeyName } from "@clots/ui-api-schemas";
import { z } from "zod";
import type { Windows } from "../../gates.js";
import { WEEKDAYS } from "../../time.js";
import type { ConfigStore } from "../../config-store.js";
import type { KeyResult } from "../../onboarding/chat.js";
import type { PendingRestart } from "../../onboarding/keys.js";
import { ApiError, ApiResult, parseBody, type UiApi } from "../server.js";

const seconds = (what: string) => z.number(`${what} is a number of seconds.`).int(`${what} is a whole number of seconds.`).min(0, `${what} cannot be negative.`).max(3600, `${what} is at most 3600 seconds.`);

const generalSchema = z.object({
  timeZone: z.string().min(1).max(60).refine(isTimeZone, "That isn't a time zone, such as Europe/Zurich."),
  rolloverPercent: z.number().min(1).max(100),
  maxWorkers: z.number().int().min(1).max(20),
  maxProposals: z.number().int().min(1).max(50),
  askTimeoutMinutes: z.number().int().min(1).max(1440),
  publicUrl: z.union([z.literal(""), z.url()]),
  hold: z
    .object({ quietSeconds: seconds("The quiet wait"), capSeconds: seconds("The longest wait") })
    .refine((h) => h.capSeconds >= h.quietSeconds, { message: "The longest wait cannot be shorter than the quiet wait.", path: ["capSeconds"] }),
  sweep: z.object({
    enabled: z.boolean(),
    everyMinutes: z.number("The time between looks is a number of minutes.").int().min(15, "Look at most every 15 minutes.").max(10_080, "Look at least once a week."),
  }),
  /** `null`: no warning. */
  spend: z.object({ weeklyWarnUsd: z.number("The limit is a number of dollars.").min(1, "The limit is at least 1 dollar.").max(1_000_000, "The limit is at most 1,000,000 dollars.").nullable() }),
});
export type General = z.infer<typeof generalSchema>;

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_NAMES: Record<string, string> = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
const windowRow = z.object({ day: z.enum(WEEKDAYS), on: z.boolean(), from: z.string().regex(HH_MM, "Use a time like 15:00."), to: z.string().regex(HH_MM, "Use a time like 18:00.") });
const rows = z.array(windowRow).length(7).refine((r) => new Set(r.map((x) => x.day)).size === 7, "Give each day once.");
const scheduleSchema = z.object({ scarce: rows, leadIn: rows, leadInPercent: z.number("The share is a number.").int().min(1, "The share is at least 1%.").max(100, "The share is at most 100%.") });
export type Schedule = z.infer<typeof scheduleSchema>;

const SCARCE_DEFAULT = ["15:00", "18:00"] as const;
const LEAD_IN_DEFAULT = ["10:00", "15:00"] as const;
const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** A gate's windows as one row per weekday; a day with no window carries the section's default times, off. */
function rowsOf(windows: Windows, fallback: readonly [string, string]): Schedule["scarce"] {
  return WEEKDAYS.map((day) => {
    const span = windows[day];
    return span === undefined ? { day, on: false, from: fallback[0], to: fallback[1] } : { day, on: true, from: clock(span.start), to: clock(span.end) };
  });
}

/** Rows back to the file's form: "15:00-18:00" by weekday, only the days that are on. */
const windowsOf = (list: Schedule["scarce"]): Record<string, string> => Object.fromEntries(list.filter((r) => r.on).map((r) => [r.day, `${r.from}-${r.to}`]));

/** What is wrong with a gate's rows, by `<gate>.<day>`: a window must start before it ends (it cannot cross midnight). */
function windowProblems(gate: string, list: Schedule["scarce"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of list) if (r.on && r.from >= r.to) out[`${gate}.${r.day}`] = `${DAY_NAMES[r.day]}: the window must start before it ends.`;
  return out;
}

/** "Save anyway", for an address that did not reach this server when it was tried. */
const anywaySchema = z.object({ addressAnyway: z.boolean().optional() });
const valueSchema = z.object({ value: z.string().max(10_000) });
const orderSchema = z.object({ order: z.array(z.string().max(64)).max(200) });

export interface SettingsDeps {
  config: ConfigStore;
  /** Stops a Clot's container and forgets what is waiting for it. Its volumes and chat stay. */
  removeClot: (name: string) => Promise<void>;
  /** The names of the Clots that run, in the rail's order; changed when the order or the set changes. */
  reorder: (names: string[]) => void;
  /** Whether a Clot is being made or moved to another repository right now: it cannot be deleted until that ends. */
  building?: (name: string) => boolean;
  /** Why a Clot may not be deleted for now (the one setting the user up), or undefined. */
  locked?: (name: string) => string | undefined;
  /**
   * The account keys (`ONBOARDING_KEYS`): listed whether or not they are set, and set here after their own checks. Only this route
   * and the setup chat's write them; the general writing of keys refuses them.
   */
  accountKeys?: {
    save: (name: OnboardingKeyName, value: string) => Promise<KeyResult>;
    /** What a saved Composio key that is not in force waits for. */
    restart: () => PendingRestart | undefined;
  };
  /** Whether a newly typed public address reaches this server (`addressProbe`); without it none is tried. */
  reaches?: (address: string) => Promise<boolean>;
  /** What the rest of the daemon wants said when the configuration changes. */
  announce: (e: { applied: string[]; needsRestart: string[]; fromFile: boolean; error?: string }) => void;
}

const publicOf = (store: ConfigStore): General & { error?: string; needsRestart: string[] } => {
  const c = store.current;
  return {
    timeZone: c.timeZone,
    rolloverPercent: c.rolloverPercent,
    maxWorkers: c.maxWorkers,
    maxProposals: c.maxProposals,
    askTimeoutMinutes: c.askTimeoutMinutes,
    publicUrl: c.publicUrl,
    hold: { quietSeconds: c.hold.quietMs / 1000, capSeconds: c.hold.capMs / 1000 },
    sweep: { enabled: c.sweep.enabled, everyMinutes: c.sweep.everyMinutes },
    spend: { weeklyWarnUsd: c.spend.weeklyWarnUsd ?? null },
    needsRestart: [],
    ...(store.error === undefined ? {} : { error: store.error }),
  };
};

const scheduleOf = (store: ConfigStore): Schedule & { timeZone: string; error?: string } => {
  const c = store.current;
  return { timeZone: c.timeZone, scarce: rowsOf(c.gates.scarce, SCARCE_DEFAULT), leadIn: rowsOf(c.gates.leadIn, LEAD_IN_DEFAULT), leadInPercent: c.gates.leadInPercent, ...(store.error === undefined ? {} : { error: store.error }) };
};

/** A refusal in the form the pages read: the message beside each field, under `errors`, by the field's path. */
export const refused = (error: z.ZodError) => new ApiResult(400, { errors: Object.fromEntries(error.issues.map((i) => [i.path.join(".") || "config", readableIssue(i)]).reverse()) });

export function registerSettingsRoutes(api: UiApi, d: SettingsDeps): void {
  api.route("GET", "/settings/general", () => publicOf(d.config));

  api.route("PUT", "/settings/general", async (req) => {
    // A value the page's own limits refuse is answered as the store's refusals are: the error beside the field, under `errors`.
    const parsed = generalSchema.partial().safeParse(req.body);
    if (!parsed.success) return refused(parsed.error);
    const { spend, publicUrl, ...rest } = parsed.data;
    // A new address is tried before anything of the form is saved; the one in force, or an emptied field, needs no try.
    const bare = (address: string) => address.replace(/\/+$/, "");
    if (publicUrl && bare(publicUrl) !== bare(d.config.current.publicUrl) && !parseBody(anywaySchema, req.body).addressAnyway && d.reaches && !(await d.reaches(publicUrl))) {
      return new ApiResult(400, { errors: { publicUrl: ADDRESS_UNREACHED }, unreached: true });
    }
    // No warning is an explicit empty `spend` (an absent one means the default of 50 dollars).
    // An emptied address is left out of the file, which takes no empty one.
    const patch = { ...rest, ...(publicUrl === undefined ? {} : { publicUrl: publicUrl === "" ? undefined : publicUrl }), ...(spend === undefined ? {} : { spend: spend.weeklyWarnUsd === null ? {} : { weeklyWarnUsd: spend.weeklyWarnUsd } }) };
    const result = await d.config.save(patch);
    if (!result.ok) return new ApiResult(400, { errors: result.errors });
    d.announce({ applied: result.applied, needsRestart: result.needsRestart, fromFile: false });
    return { ...publicOf(d.config), applied: result.applied, needsRestart: result.needsRestart };
  });

  api.route("GET", "/settings/schedule", () => scheduleOf(d.config));

  api.route("PUT", "/settings/schedule", async (req) => {
    const parsed = scheduleSchema.partial().safeParse(req.body);
    if (!parsed.success) return refused(parsed.error);
    const current = scheduleOf(d.config);
    const next = { scarce: parsed.data.scarce ?? current.scarce, leadIn: parsed.data.leadIn ?? current.leadIn, leadInPercent: parsed.data.leadInPercent ?? current.leadInPercent };
    const problems = { ...windowProblems("scarce", next.scarce), ...windowProblems("leadIn", next.leadIn) };
    if (Object.keys(problems).length > 0) return new ApiResult(400, { errors: problems });
    const result = await d.config.save({ gates: { scarce: windowsOf(next.scarce), leadIn: windowsOf(next.leadIn), leadInPercent: next.leadInPercent } });
    if (!result.ok) return new ApiResult(400, { errors: result.errors });
    d.announce({ applied: result.applied, needsRestart: result.needsRestart, fromFile: false });
    return { ...scheduleOf(d.config), applied: result.applied, needsRestart: result.needsRestart };
  });

  const accountKey = (name: string): OnboardingKeyName | undefined => (d.accountKeys === undefined ? undefined : ONBOARDING_KEYS.find((key) => key === name));

  /** The keys of `.env`, the account keys first. */
  const keyRows = (): KeyRow[] => {
    const stored = d.config.keys();
    if (d.accountKeys === undefined) return stored;
    const accounts = ONBOARDING_KEYS.map((name): KeyRow => ({
      name,
      last4: stored.find((k) => k.name === name)?.last4 ?? "",
      protected: false,
      account: true,
      ...(name === "COMPOSIO_API_KEY" ? d.accountKeys!.restart() : {}),
    }));
    return [...accounts, ...stored.filter((k) => accountKey(k.name) === undefined)];
  };

  api.route("GET", "/keys", () => keyRows());

  api.route("PUT", "/keys/:name", async (req) => {
    const { value } = parseBody(valueSchema, req.body);
    const name = req.params.name!;
    const account = accountKey(name);
    if (account !== undefined) {
      const saved = await d.accountKeys!.save(account, value);
      if (!saved.ok) throw new ApiError(400, saved.error);
    } else {
      const res = d.config.setKey(name, value);
      if (!res.ok) throw new ApiError(400, res.error);
    }
    // An entry that waited for this key loads now; an account that uses it reconnects with the new value.
    await d.config.reapply();
    return keyRows().find((k) => k.name === name);
  });

  api.route("DELETE", "/keys/:name", async (req) => {
    const res = d.config.removeKey(req.params.name!);
    if (!res.ok) throw new ApiError(409, res.error);
    await d.config.reapply();
    return { ok: true };
  });

  // The rail's order is the order of the Clots in the file: dragging in the rail writes it.
  api.route("POST", "/clots/order", async (req) => {
    const { order } = parseBody(orderSchema, req.body);
    const clots = d.config.current.clots;
    const sorted = [...clots].sort((a, b) => (order.indexOf(a.name) === -1 ? 999 : order.indexOf(a.name)) - (order.indexOf(b.name) === -1 ? 999 : order.indexOf(b.name)));
    const result = await d.config.save({ clots: sorted });
    if (!result.ok) throw new ApiError(400, "The new order could not be saved. Try again.");
    d.reorder(sorted.map((c) => c.name));
    return { ok: true };
  });

  // Deleting a Clot: the name is typed in, the last Clot is refused, an account scoped to it must go first.
  api.route("DELETE", "/clots/:clot", async (req) => {
    const name = req.params.clot!;
    if (req.query.get("confirm") !== name) throw new ApiError(400, "Type the Clot's name to delete it.");
    const config = d.config.current;
    if (!config.clots.some((c) => c.name === name)) throw new ApiError(404, "That Clot could not be found.");
    const locked = d.locked?.(name);
    if (locked !== undefined) throw new ApiError(409, locked);
    if (config.clots.length === 1) throw new ApiError(409, "This is the only Clot. Make another one before deleting it.");
    // These sentences start with "The Clot", not the name: a name can be lower case, and the web app only shows a sentence that opens with a capital.
    if (d.building?.(name)) throw new ApiError(409, `The Clot ${name} is being set up right now. Wait for that to finish.`);
    // From the file itself: an entry the loader left out as unusable still names the Clot, and would break once the Clot is gone.
    const sources = (d.config.json().sources ?? {}) as { email?: { account?: string; clot?: string }[]; composio?: { toolkit?: string; account?: string; clot?: string }[] };
    const servers = (d.config.json().mcpServers ?? {}) as Record<string, { clot?: string }>;
    const users = [
      ...(sources.email ?? []).filter((a) => a.clot === name).map((a) => `the inbox ${a.account}`),
      ...(sources.composio ?? []).filter((a) => a.clot === name).map((a) => `the tool ${a.toolkit}:${a.account}`),
      ...Object.entries(servers).filter(([, s]) => s?.clot === name).map(([server]) => `the MCP server ${server}`),
    ];
    if (users.length > 0) {
      // Kept short enough (the web app shows only sentences up to 240 characters); the full list is in `users`.
      const shown = users.length > 3 ? [...users.slice(0, 3), `${users.length - 3} more`] : users;
      throw new ApiError(409, `The Clot ${name} still has ${shown.join(", ")}. Remove ${users.length === 1 ? "it" : "them"} first.`, { users });
    }
    const result = await d.config.save({ clots: config.clots.filter((c) => c.name !== name) });
    if (!result.ok) throw new ApiError(400, "The Clot could not be removed. Try again.");
    await d.removeClot(name);
    return { ok: true };
  });
}
