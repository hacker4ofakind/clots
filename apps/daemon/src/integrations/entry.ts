import { parseSettingValue, type ConfigureBody, type Setting, type SetupTrigger, type SetupView } from "@clots/ui-api-schemas";
import { chooseAuth, type ConnectionField, type ToolkitInfo } from "../composio/auth.js";
import { composioEntryProblems } from "../config.js";
import { isBuiltinToolkit } from "../events/kinds.js";

/**
 * What the dialog asks for a toolkit and the `sources.composio` entry its answers make, both from Composio's metadata. No model
 * is asked: a choice the metadata does not allow is refused, and what the dialog cannot set up is left to a Clot.
 */

/** How a toolkit is connected, decided by the daemon from what Composio says of it. */
export type ConnectAuth = "oauth" | "key" | "none";

/** A trigger type as Composio lists it. */
export interface TriggerType {
  slug: string;
  name: string;
  description: string;
  type: "webhook" | "poll";
  /** The JSON schema of its settings. */
  config: unknown;
}

/** The longest the step-by-step text for a key may be: it has to fit the dialog. */
export const MAX_INSTRUCTIONS = 1200;

/** A polled trigger's interval when the user gave none: 2,880 calls a month. */
export const DEFAULT_POLL_MINUTES = 15;

/** What a toolkit's key needs beyond what Composio says of it. */
const KEY_NOTES: Record<string, string> = { posthog: "Give the key the hog_function:write scope, or events cannot be set up." };

/** The `.env` key the daemon names for a toolkit's account: `<TOOLKIT>_<ACCOUNT>_KEY`, made safe for a key name. */
export function keyNameFor(toolkit: string, account: string, taken: (name: string) => boolean = () => false): string {
  const part = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const base = `${part(toolkit)}_${part(account)}_KEY`;
  let name = base;
  for (let n = 2; taken(name); n++) name = `${base}_${n}`;
  return name;
}

/** Why a piece of instruction text cannot be shown, or undefined when it can. Plain text only, and no link but an https one. */
export function instructionsProblem(text: string): string | undefined {
  if (text.length > MAX_INSTRUCTIONS) return `the instructions are ${text.length} characters; at most ${MAX_INSTRUCTIONS}`;
  if (/(javascript|data|vbscript|file|blob):/i.test(text)) return "the instructions hold a link that is not https";
  const links = text.match(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi) ?? [];
  const bad = links.find((link) => !/^https:\/\//i.test(link));
  if (bad !== undefined) return `the instructions link to ${bad.slice(0, 60)}; only https:// links are allowed`;
  if (/<[a-z/][^>]*>/i.test(text)) return "the instructions are plain text: no HTML";
  return undefined;
}

/** Composio's help texts point to its own tools (`POSTHOG_LIST_…`), which the person cannot run: each such sentence is left out. */
function personHelp(toolkit: string, help: string): string {
  const tool = new RegExp(`\\b${toolkit.toUpperCase()}_[A-Z0-9_]+\\b`);
  return help
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !tool.test(sentence))
    .join(" ");
}

/** The thing asked, with its help as a person reads it. */
function forPerson<T extends { help?: string }>(toolkit: string, { help, ...asked }: T): Omit<T, "help"> & { help?: string } {
  const text = help === undefined ? "" : personHelp(toolkit, help);
  return { ...asked, ...(text === "" ? {} : { help: text }) };
}

type Scheme = ToolkitInfo["schemes"][number];

const isOAuth = (s: Scheme) => s.scheme.startsWith("OAUTH");
/** A required field of a scheme. One Composio says nothing of counts as secret, so its value is never written to an entry. */
const fieldOf = (scheme: Scheme, name: string): ConnectionField => scheme.fields?.find((f) => f.name === name) ?? { name, label: labelOf(name), secret: true };
const secretFields = (scheme: Scheme) => scheme.required.map((name) => fieldOf(scheme, name)).filter((f) => f.secret);
const plainFields = (scheme: Scheme) => scheme.required.map((name) => fieldOf(scheme, name)).filter((f) => !f.secret);

/** The scheme a new key connection uses: the dialog takes one secret, so exactly one required field of it must be secret. */
export function keyScheme(info: ToolkitInfo): Scheme | undefined {
  const fitting = info.schemes.filter((s) => !isOAuth(s) && secretFields(s).length === 1);
  return fitting.find((s) => s.scheme === "API_KEY") ?? fitting.find((s) => s.scheme === "BEARER_TOKEN") ?? fitting[0];
}

const tooMuch = (info: ToolkitInfo) => `${info.name} needs more than this dialog can ask for. Ask a Clot to set it up for you.`;
const needs = (info: ToolkitInfo, label: string) => `${info.name} needs its ${label}. Set it up in Settings, Integrations.`;

/** The scheme an entry connects with: the one it names, else the toolkit's only key scheme, else the one a new connection takes. */
function schemeOf(entry: Record<string, unknown> | undefined, info: ToolkitInfo): Scheme | undefined {
  const keys = info.schemes.filter((s) => !isOAuth(s));
  if (entry === undefined) return keyScheme(info);
  return keys.find((s) => s.scheme === entry.scheme) ?? (keys.length === 1 ? keys[0] : keyScheme(info));
}

const labelOf = (name: string) => name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const oneLine = (text: unknown) => (typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "");
const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** The type the dialog asks a setting as, or undefined for one it cannot. */
function settingType(schema: Record<string, unknown>): Setting["type"] | undefined {
  if (schema.type === "string") return Array.isArray(schema.enum) && schema.enum.every((v) => typeof v === "string") ? "choice" : "text";
  if (schema.type === "integer" || schema.type === "number") return schema.type;
  if (schema.type === "boolean") return "switch";
  if (schema.type !== "array") return undefined;
  const items = record(schema.items).type;
  return items === "string" ? "text-list" : items === "integer" ? "integer-list" : undefined;
}

/** The settings a trigger requires, from its config schema. Optional ones are left to Composio's defaults. */
export function triggerSettings(config: unknown): { settings: Setting[]; unsupported?: true } {
  const schema = record(config);
  const properties = record(schema.properties);
  const required = Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : [];
  const settings: Setting[] = [];
  for (const name of required) {
    const property = record(properties[name]);
    const type = settingType(property);
    if (type === undefined) return { settings: [], unsupported: true };
    const help = oneLine(property.description);
    const value = property.default;
    settings.push({
      name,
      label: oneLine(property.title) || labelOf(name),
      type,
      ...(help === "" ? {} : { help }),
      ...(value === undefined || value === null ? {} : { default: Array.isArray(value) ? value.join(", ") : String(value) }),
      ...(type === "choice" ? { options: property.enum as string[] } : {}),
    });
  }
  return { settings };
}

type Entry = Record<string, unknown>;
interface SavedTrigger {
  slug: string;
  config?: Record<string, unknown>;
  pollMinutes?: number;
}
const triggersOf = (entry: Entry | undefined): SavedTrigger[] => (Array.isArray(entry?.triggers) ? (entry.triggers as SavedTrigger[]) : []);

/**
 * What the Options step asks. `entry` is the saved one of a tool being edited. A built-in toolkit's entry is fixed, so it has no
 * fields or triggers of its own.
 */
export function setupView(o: { toolkit: string; info: ToolkitInfo; auth: ConnectAuth | { error: string }; types: TriggerType[]; entry?: Entry }): SetupView {
  const builtin = isBuiltinToolkit(o.toolkit);
  const auth = typeof o.auth === "string" ? o.auth : "oauth";
  const view: SetupView = { auth, builtin, fields: [], triggers: [], ...(typeof o.auth === "string" ? {} : { problem: o.auth.error }) };
  if (builtin || typeof o.auth !== "string") return view;

  if (auth === "key") {
    const scheme = schemeOf(o.entry, o.info);
    // A tool that exists keeps the way it connects, whatever a new one would take.
    if (scheme === undefined) {
      if (o.entry === undefined) view.problem = tooMuch(o.info);
    } else {
      const named = Object.keys(record(o.entry?.fields));
      view.fields = plainFields(scheme)
        .filter((f) => !named.includes(f.name))
        .map((f) => forPerson(o.toolkit, { name: f.name, label: f.label, type: "text" as const, help: f.help, ...(f.default === undefined ? {} : { default: f.default }) }));
    }
  }

  view.triggers = o.types.map((t): SetupTrigger => {
    const { settings, unsupported } = triggerSettings(t.config);
    return { slug: t.slug, name: t.name, description: oneLine(t.description), polled: t.type === "poll", settings: settings.map((s) => forPerson(o.toolkit, s)), ...(unsupported ? { unsupported } : {}) };
  });
  // One the saved entry has and Composio no longer lists stays as it is.
  for (const t of triggersOf(o.entry)) {
    if (!o.types.some((type) => type.slug === t.slug)) view.triggers.push({ slug: t.slug, name: t.slug, description: "", polled: t.pollMinutes !== undefined, settings: [], unsupported: true });
  }
  if (o.entry !== undefined) {
    view.current = {
      fields: record(o.entry.connect) as Record<string, string>,
      triggers: Object.fromEntries(triggersOf(o.entry).map((t) => [t.slug, t.config ?? {}])),
    };
  }
  return view;
}

/** What the person chose, and what the daemon already settled. */
export interface EntryRequest {
  toolkit: string;
  info: ToolkitInfo;
  /** The name of the account in `sources.composio`, chosen by the daemon. */
  account: string;
  /** The Clot the tool is for, or undefined for one shared with every Clot. May not exist yet (New Clot). */
  clot?: string;
  audience: ConfigureBody["audience"];
  selfIsUser: boolean;
  events: boolean;
  pollMinutes?: number;
  leadTimes?: string[];
  checkoutCompleted?: boolean;
  /** Undefined when nothing was chosen (the import): the defaults then. */
  fields?: ConfigureBody["fields"];
  triggers?: ConfigureBody["triggers"];
  auth: ConnectAuth;
  /** The `.env` key the daemon writes the user's key to, for a new key connection. */
  keyName?: string;
  /** The saved entry, when its settings are being edited. */
  current?: Entry;
  types: TriggerType[];
  /** The names of the Clots that exist, plus the one this tool is for. */
  clots: string[];
}

/**
 * The entry, and for a new key the steps to get it. `refused`: the request names something that is not there to choose.
 * `failed`: the toolkit cannot be connected from what was given; `needsOptions` when the dialog's options step can give what is missing.
 */
export type EntryResult = { ok: true; entry: Entry; instructions?: string } | { ok: false; kind: "refused" | "failed"; error: string; needsOptions?: true };

const refused = (error: string): EntryResult => ({ ok: false, kind: "refused", error });
const failed = (error: string): EntryResult => ({ ok: false, kind: "failed", error });

/** The entry's triggers: what was chosen, checked against Composio's metadata, on top of what the saved entry holds. */
function chosenTriggers(req: EntryRequest): { triggers: SavedTrigger[] } | { problem: string } {
  const saved = triggersOf(req.current);
  if (!req.events) return { triggers: [] };
  if (req.triggers === undefined) return { triggers: saved };
  const out: SavedTrigger[] = [];
  const poll = (slug: string, before: SavedTrigger | undefined) => (req.types.find((t) => t.slug === slug)?.type === "poll" ? { pollMinutes: req.pollMinutes ?? before?.pollMinutes ?? DEFAULT_POLL_MINUTES } : {});
  for (const choice of req.triggers) {
    const before = saved.find((t) => t.slug === choice.slug);
    const type = req.types.find((t) => t.slug === choice.slug);
    const shape = type === undefined ? undefined : triggerSettings(type.config);
    if (shape === undefined || shape.unsupported) {
      // Shown checked and fixed: it is kept below, whatever was sent for it.
      if (before !== undefined) continue;
      return { problem: shape === undefined ? `${choice.slug} is not a trigger of ${req.info.name}.` : `${type!.name} needs more than this dialog can ask for. Ask a Clot to set it up for you.` };
    }
    if (out.some((t) => t.slug === choice.slug)) return { problem: `${type!.name} is chosen twice.` };
    const unknown = Object.keys(choice.config).find((name) => !shape.settings.some((s) => s.name === name));
    if (unknown !== undefined) return { problem: `${type!.name} has no setting ${unknown}.` };
    // Settings the dialog does not show, such as an optional one a Clot set, stay as they are.
    const config: Record<string, unknown> = { ...before?.config };
    for (const setting of shape.settings) {
      const given = choice.config[setting.name];
      if (given === undefined) {
        if (setting.default === undefined) return { problem: needs(req.info, setting.label) };
        delete config[setting.name];
        continue;
      }
      const value = parseSettingValue(setting, given);
      if (!value.ok) return { problem: `${setting.label} of ${type!.name}: ${value.error}` };
      config[setting.name] = value.value;
    }
    out.push({ slug: choice.slug, config, ...poll(choice.slug, before) });
  }
  for (const before of saved) {
    const type = req.types.find((t) => t.slug === before.slug);
    if (type !== undefined && !triggerSettings(type.config).unsupported) continue;
    out.push(type?.type === "poll" && req.pollMinutes !== undefined ? { ...before, pollMinutes: req.pollMinutes } : before);
  }
  return { triggers: out };
}

/** Makes the entry from the saved one (when editing) and what was chosen, and checks it as any entry is checked. */
export function buildEntry(req: EntryRequest): EntryResult {
  const builtin = isBuiltinToolkit(req.toolkit);
  const e: Entry = { ...req.current, toolkit: req.toolkit, account: req.account, audience: req.audience };
  delete e.clot;
  delete e.shared;
  if (req.clot === undefined) e.shared = true;
  else e.clot = req.clot;

  if (builtin) {
    if (req.triggers !== undefined && req.triggers.length > 0) return refused(`${req.info.name}'s events are fixed: it takes no triggers.`);
    if (req.toolkit === "googlecalendar" && req.pollMinutes !== undefined) e.pollMinutes = req.pollMinutes;
    if (req.toolkit === "googlecalendar" && req.leadTimes !== undefined) e.leadTimes = req.leadTimes;
    if (req.toolkit === "stripe" && req.checkoutCompleted !== undefined) e.checkoutCompleted = req.checkoutCompleted;
  } else {
    e.selfIsUser = req.selfIsUser;
    const chosen = chosenTriggers(req);
    if ("problem" in chosen) return refused(chosen.problem);
    e.triggers = chosen.triggers;
  }

  // ---- the key
  const hasKey = req.current?.apiKey !== undefined || req.current?.fields !== undefined;
  const scheme = req.auth === "key" ? schemeOf(hasKey ? req.current : undefined, req.info) : undefined;
  if (req.auth === "key" && !hasKey) {
    if (scheme === undefined) return refused(tooMuch(req.info));
    e.apiKey = req.keyName;
    if (!builtin && req.info.schemes.filter((s) => !isOAuth(s)).length > 1) e.scheme = scheme.scheme;
  }
  const plain = scheme === undefined || builtin ? [] : plainFields(scheme).filter((f) => !(f.name in record(req.current?.fields)));
  const unknown = Object.keys(req.fields ?? {}).find((name) => !plain.some((f) => f.name === name));
  if (unknown !== undefined) return refused(`${unknown} is not a setting of ${req.info.name}.`);
  if (plain.length > 0) {
    const connect: Record<string, unknown> = { ...record(req.current?.connect) };
    for (const field of plain) {
      const value = parseSettingValue({ name: field.name, label: field.label, type: "text" }, req.fields?.[field.name] ?? connect[field.name] ?? field.default);
      if (!value.ok) return { ok: false, kind: "failed", error: needs(req.info, field.label), needsOptions: true };
      connect[field.name] = value.value;
    }
    e.connect = connect;
  }

  const problem = composioEntryProblems(e, req.clots);
  if (problem !== undefined) return failed(problem);
  const choice = chooseAuth({ toolkit: req.toolkit, account: req.account, apiKeyName: e.apiKey as string | undefined, fieldKeys: e.fields as Record<string, string> | undefined, scheme: e.scheme as string | undefined, oauthApp: e.oauthApp as { clientId: string; clientSecret: string } | undefined, connect: e.connect as Record<string, string> | undefined }, req.info);
  if ("error" in choice) return failed(choice.error);

  return { ok: true, entry: e, ...(scheme === undefined ? {} : { instructions: keySteps(req.toolkit, req.info, scheme) }) };
}

/** How to get the key: what Composio says of the secret field, then the daemon's own note for the toolkit. */
export function keySteps(toolkit: string, info: ToolkitInfo, scheme: Scheme): string {
  const secret = secretFields(scheme)[0];
  const help = personHelp(toolkit, secret?.help ?? "");
  const note = KEY_NOTES[toolkit];
  const text = [help, note].filter((line): line is string => line !== undefined && line !== "").join("\n");
  if (help !== "" && instructionsProblem(text) === undefined) return text;
  return [`Create the ${secret?.label ?? "key"} in ${info.name} and paste it above.`, ...(note === undefined ? [] : [note])].join("\n");
}
