"use client";

import { parseSettingValue, type McpServerView, type Setting, type SettingValue, type SetupView } from "@clots/ui-api-schemas";
import { useEffect, useState } from "react";
import { composioLogo } from "@/components/clots/connection-icon";
import { api } from "@/lib/api-client";
import { labelOfName } from "@/lib/clots";
import { useAppState } from "@/components/clots/app-state";
import { useLoad, type UseLoad } from "@/lib/use-load";

export type Audience = "private" | "team" | "public";

/** One toolkit in Composio's list. `webhooks` says whether it has a webhook trigger type; absent means unknown. The polling time is asked either way, as a fallback. */
export interface Toolkit {
  slug: string;
  name: string;
  logo?: string;
  description?: string;
  auth: "oauth" | "key" | "none";
  webhooks?: boolean;
}

/** A connected Composio tool. The options it was set up with are returned when the daemon knows them. */
export interface ToolRow {
  id: string;
  toolkit: string;
  account: string;
  clot: string | null;
  shared: boolean;
  audience: Audience;
  logo?: string;
  status?: "active" | "waiting" | "failed" | "unknown";
  restartNeeded?: boolean;
  selfIsUser?: boolean;
  events?: boolean;
  pollMinutes?: number;
  leadTimes?: string[];
  checkoutCompleted?: boolean;
}

export interface InboxRow {
  account: string;
  address: string;
  clot: string | null;
  shared: boolean;
  provider: string;
  mailboxes?: string[];
  imap?: { host: string; port: number };
  smtp?: { host: string; port: number };
  /** Other addresses delivered into the inbox. */
  addresses?: string[];
  /** Whether the Clots are told the address. */
  tellAddress?: boolean;
}

export interface Overview {
  inboxes: InboxRow[];
  tools: ToolRow[];
  mcpServers?: McpServerView[];
}

export type JobState = "working" | "oauth" | "key" | "active" | "failed";

/** One connection attempt of one toolkit, as the daemon reports it (and as the `integration.status` event carries it). */
export interface Job {
  jobId: string;
  toolkit: string;
  name?: string;
  clot?: string | null;
  state: JobState;
  link?: string;
  instructions?: string;
  keyName?: string;
  error?: string;
  /** It failed for a value the options step can give. */
  needsOptions?: boolean;
  oauthReadyAt?: number;
  /** The tool is saved, but only a restart of the daemon finishes wiring it. */
  needsRestart?: boolean;
}

/** What the options step collects. */
export interface ToolOptions {
  audience: Audience;
  selfIsUser: boolean;
  /** Shared with every Clot; off means only the Clot the dialog was opened for. */
  shared: boolean;
  events: boolean;
  pollMinutes: number;
  /** Google Calendar: how long before an event each reminder comes, as written ("24h, 1h"). */
  leadTimes: string;
  /** Stripe: also tell the Clot when a customer finishes paying at checkout. */
  checkoutCompleted: boolean;
  /** The connection fields, as typed. */
  fields: Record<string, string>;
  /** The chosen triggers, each with its settings as typed. Absent: as the tool has them, or none for a new one. */
  triggers?: Record<string, TypedSettings>;
}

export type TypedSettings = Record<string, string | boolean>;

export const DEFAULT_OPTIONS: ToolOptions = { audience: "team", selfIsUser: true, shared: false, events: true, pollMinutes: 30, leadTimes: "24h", checkoutCompleted: false, fields: {} };

/** What a setting holds before anything is typed. */
const starting = (setting: Setting): string | boolean => (setting.type === "switch" ? setting.default === "true" : (setting.default ?? ""));
const asTyped = (value: unknown): string | boolean => (typeof value === "boolean" ? value : Array.isArray(value) ? value.join(", ") : String(value ?? ""));

/** The options with every field and every chosen trigger's setting filled: with what was typed, else what the tool has, else the default. */
export function withSetup(options: ToolOptions, view: SetupView): ToolOptions {
  const fields = Object.fromEntries(view.fields.map((f) => [f.name, options.fields[f.name] ?? view.current?.fields[f.name] ?? f.default ?? ""]));
  const chosen = options.triggers ?? Object.fromEntries(Object.entries(view.current?.triggers ?? {}).map(([slug, config]) => [slug, Object.fromEntries(Object.entries(config).map(([name, value]) => [name, asTyped(value)]))]));
  const triggers = Object.fromEntries(
    Object.entries(chosen).map(([slug, typed]) => {
      const settings = view.triggers.find((t) => t.slug === slug)?.settings ?? [];
      return [slug, Object.fromEntries(settings.map((s) => [s.name, typed[s.name] ?? starting(s)]))];
    }),
  );
  return { ...options, fields, triggers };
}

/** What Finish sends of the choices a toolkit's setup asks for, or undefined while a value is missing or not of its type. */
export function choicesOf(options: ToolOptions, view: SetupView): { events: boolean; fields?: Record<string, string>; triggers?: { slug: string; config: Record<string, SettingValue> }[]; polled: boolean } | undefined {
  // The daemon's own toolkits keep their fixed entries: nothing of theirs is chosen here.
  if (view.builtin) return { events: options.events, polled: options.events };
  const filled = withSetup(options, view);
  const fields: Record<string, string> = {};
  for (const field of view.fields) {
    const value = parseSettingValue(field, filled.fields[field.name]);
    if (!value.ok) return undefined;
    fields[field.name] = String(value.value);
  }
  const events = options.events && view.triggers.length > 0;
  const triggers: { slug: string; config: Record<string, SettingValue> }[] = [];
  let polled = false;
  for (const trigger of view.triggers) {
    const typed = events ? filled.triggers![trigger.slug] : undefined;
    if (typed === undefined) continue;
    const config: Record<string, SettingValue> = {};
    for (const setting of trigger.settings) {
      const value = parseSettingValue(setting, typed[setting.name]);
      if (!value.ok) return undefined;
      config[setting.name] = value.value;
    }
    triggers.push({ slug: trigger.slug, config });
    polled ||= trigger.polled;
  }
  return { events, fields, triggers, polled };
}

/** Lead times typed as "24h, 90m" to a list, or undefined when one of them is not a number with m, h or d. */
export function parseLeadTimes(text: string): string[] | undefined {
  const parts = text.split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);
  return parts.length > 0 && parts.length <= 10 && parts.every((p) => /^\d{1,4}[mhd]$/.test(p)) ? parts : undefined;
}

/** A toolkit slug as a name: "microsoft_teams" is "Microsoft Teams". */
export const toolkitName = (slug: string): string => slug.replace(/(^|[_-])(\w)/g, (_m, sep: string, ch: string) => (sep ? " " : "") + ch.toUpperCase());

export const logoUrl = (toolkit: string, logo?: string): string => logo ?? composioLogo(toolkit);

/** Where a tool or inbox is used: "Shared", or "Truecast only". */
export const scopeLabel = (x: { shared: boolean; clot: string | null }): string => (x.shared || x.clot === null ? "Shared" : `${labelOfName(x.clot)} only`);

/**
 * The connected tools and inboxes, kept up to date: it loads again when a connection becomes active (and, as every `useLoad` does, when
 * the stream resyncs or the tab comes back). `overview` is undefined until the first answer; `status` and `failure` say whether that
 * is still on its way or failed, and `retry` tries again.
 */
export function useIntegrations(): Omit<UseLoad<Overview>, "data" | "setData" | "poll"> & { overview: Overview | undefined } {
  const { subscribe } = useAppState();
  const { data: overview, reload, status, failure, retrying, retry } = useLoad(() => api<Overview>("/integrations"));
  useEffect(() => subscribe((event) => event.type === "integration.status" && event.data?.state === "active" && void reload()), [subscribe, reload]);
  return { overview, reload, status, failure, retrying, retry };
}

const knownNames = new Map<string, string>();
const lookedUp = new Set<string>();

/**
 * Toolkit names as Composio spells them ("PostHog", "GitHub"), which a slug cannot give. The tools list only has slugs, so each is
 * looked up once in the toolkit list (the daemon caches it); until then the name is the slug in title case.
 */
export function useToolkitNames(slugs: string[]): (slug: string) => string {
  const [, bump] = useState(0);
  const wanted = slugs.join(",");
  useEffect(() => {
    let live = true;
    for (const slug of wanted.split(",").filter((s) => s !== "" && !lookedUp.has(s))) {
      lookedUp.add(slug);
      void api<{ toolkits: Toolkit[] }>(`/integrations/toolkits?q=${encodeURIComponent(slug)}`)
        .then((res) => {
          const found = res.toolkits.find((t) => t.slug === slug);
          if (found) knownNames.set(slug, found.name);
          if (live) bump((n) => n + 1);
        })
        .catch(() => lookedUp.delete(slug));
    }
    return () => {
      live = false;
    };
  }, [wanted]);
  return (slug) => knownNames.get(slug) ?? toolkitName(slug);
}
