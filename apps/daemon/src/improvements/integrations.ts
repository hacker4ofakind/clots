import { parseSettingValue, type Setting } from "@clots/ui-api-schemas";
import { labelOf } from "../clot-name.js";
import { sameConfig, type TriggerInstance } from "../composio/api.js";
import { MONTHLY_POLLING_CALLS, type ComposioAccount, type Config } from "../config.js";
import type { ConfigStore } from "../config-store.js";
import { isBuiltinToolkit } from "../events/kinds.js";
import { triggerSettings, type TriggerType } from "../integrations/entry.js";
import type { RuleWriter } from "../rule-writer.js";
import { holdsSecret } from "./screen.js";
import { digest, SHARED_LAYER, snapshot, step, type Destination, type Observed, type Part, type Refusal, type ResourceAdapter } from "./resources.js";
import type { ResourceKey, Scope, Step } from "./types.js";

/**
 * Changes to what already-connected services send in. A change patches only the reviewed trigger of the reviewed account,
 * the component brings the provider in step, and it counts as made only once the provider is seen to hold it. Nothing here
 * connects an account, collects a key or makes a new kind of polling.
 */

export interface SubscriptionValue {
  config: Record<string, unknown>;
  pollMinutes?: number;
  /** A recipe whole, and the file it is in: what is compared when it is changed, and what puts it back. */
  recipe?: object;
  file?: string;
}

/** What one account's trigger can be changed to, as last found. */
export interface Capability {
  /** `composio:<toolkit>:<account>:<SLUG>`, or `watch:<name>` and `webhook:<name>` for a recipe. */
  id: string;
  provider: "composio" | "watch" | "webhook";
  title: string;
  /** Who its events reach, in words. */
  recipients: string;
  /** The Clot they are bound to, or undefined when routing decides. */
  clot?: string;
  current: SubscriptionValue | null;
  settings: Setting[];
  polled: boolean;
  /** Why it cannot be changed from here. */
  unavailable?: string;
}

export interface SubscriptionDeps {
  /** The configuration as it is now. */
  config: () => Config;
  configStore: Pick<ConfigStore, "update">;
  composio: () =>
    | {
        accounts(): ComposioAccount[];
        statusOf(user: string): "active" | "waiting" | "failed" | "unknown";
        identityOfConnection(user: string): { connectionId?: string; identity?: string };
        triggerTypes(toolkit: string): Promise<TriggerType[]>;
        instances(user: string): Promise<TriggerInstance[]>;
        owned(user: string): { slug: string; triggerId: string }[];
        /** Keeps these instances from every cleanup until released. */
        protect(user: string, slug: string, ids: string[]): void;
        release(user: string, slug: string): void;
        /** Cuts off delivery of a trigger at once, whatever the provider still sends. */
        cut(user: string, slug: string, ids: string[]): void;
        uncut(user: string, slug: string, ids?: string[]): void;
        /** Runs the account's reconciliation, and then deletes what is meant to go. */
        settle(user: string, remove: string[]): Promise<void>;
      }
    | undefined;
  state: { getState(key: string): string | undefined; setState(key: string, value: string): void; deleteState(key: string): void };
  recipes: {
    watches(): { name: string; every: number; recipe: object; file: string }[];
    webhooks(): { name: string; recipe: object; file: string }[];
    /** Whether another recipe of the name would take over were the one in force removed. */
    shadowed?: (name: string) => boolean;
    writer: Pick<RuleWriter, "apply">;
  };
  /** The first Clot, which takes what routing gives to no other. */
  firstClot: () => string | undefined;
  log?: (line: string) => void;
}

const userOfId = (id: string) => id.split(":").slice(1, 3).join(":");
const slugOfId = (id: string) => id.split(":")[3]!;
const userKey = (a: Pick<ComposioAccount, "toolkit" | "account">) => `${a.toolkit}:${a.account}`;
const callsPerMonth = (minutes: number) => Math.round(43_200 / minutes);

const pendingKey = (opId: string) => `subscription:op:${opId}`;

export class Subscriptions {
  private types = new Map<string, TriggerType[]>();
  /** By `<toolkit>:<account>:<SLUG>`: whether the service says how often it checks. */
  private readable = new Map<string, boolean>();

  constructor(private d: SubscriptionDeps) {}

  private gated = false;
  private held = false;

  /** For a daemon starting up: changes of subscriptions wait until `open`, and until their service's triggers are read. */
  hold(): void {
    this.gated = this.held = true;
  }

  /** The live handler of `sources` is in place. */
  open(): void {
    this.held = false;
  }

  ready(id: string): boolean {
    if (!this.gated) return true;
    if (this.held) return false;
    const user = userOfId(id);
    // With no provider or no such account nothing more will be read: the change goes on, to fail or be shown anew.
    if (!id.startsWith("composio:") || !this.d.composio()?.accounts().some((a) => userKey(a) === user)) return true;
    return this.types.has(user.split(":")[0]!);
  }

  /**
   * A stop between a save and its cut-off leaves the old trigger delivering: what the configuration already says is cut
   * again from what was written down, with nothing asked of the service.
   */
  recut(s: Step, opId: string): void {
    const composio = this.d.composio();
    const kept = this.d.state.getState(pendingKey(opId));
    if (!composio || kept === undefined || !s.key.id.startsWith("composio:")) return;
    const user = userOfId(s.key.id);
    const slug = slugOfId(s.key.id);
    const entry = composio.accounts().find((a) => userKey(a) === user)?.triggers.find((t) => t.slug === slug);
    const now = entry ? { config: entry.config, ...(entry.pollMinutes === undefined ? {} : { pollMinutes: entry.pollMinutes }) } : null;
    // Before the save there is nothing to cut.
    if (snapshot(s.key, now).revision !== s.after.revision) return;
    composio.cut(user, slug, (JSON.parse(kept) as { predecessors?: string[] }).predecessors ?? []);
  }

  /**
   * Reads what each connected account could send, and whether its polled triggers report how often they are checked. What
   * a review reads is only ever this: no call to the service is made from one. Never throws.
   */
  async refresh(): Promise<void> {
    const composio = this.d.composio();
    for (const a of composio?.accounts() ?? []) {
      try {
        this.types.set(a.toolkit, await composio!.triggerTypes(a.toolkit));
        if (a.triggers.some((t) => t.pollMinutes !== undefined)) {
          const instances = await composio!.instances(userKey(a));
          for (const t of a.triggers) {
            const known = instances.filter((i) => i.slug === t.slug);
            this.readable.set(`${userKey(a)}:${t.slug}`, known.length > 0 && known.every((i) => i.pollMinutes !== undefined));
          }
        }
      } catch (error) {
        (this.d.log ?? console.warn)(`[subscriptions] reading ${a.toolkit}'s triggers failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private unavailable(a: ComposioAccount): string | undefined {
    if (isBuiltinToolkit(a.toolkit)) return `${a.toolkit} is set up by the daemon itself; change it in Settings, Integrations`;
    const composio = this.d.composio();
    if (!composio) return "there is no Composio key; set one up in Settings, Integrations";
    if (composio.statusOf(userKey(a)) !== "active" || composio.identityOfConnection(userKey(a)).connectionId === undefined) return `${a.toolkit} (${a.account}) is not signed in; connect it in Settings, Integrations`;
    return undefined;
  }

  private recipients(clot: string | undefined): string {
    return clot === undefined ? `wherever your routing rules send them${this.d.firstClot() ? `, ${labelOf(this.d.firstClot()!)} by default` : ""}` : labelOf(clot);
  }

  private composioCapability(a: ComposioAccount, type: TriggerType | undefined, slug: string): Capability {
    const entry = a.triggers.find((t) => t.slug === slug);
    const { settings, unsupported } = triggerSettings(type?.config);
    const clot = a.shared ? undefined : a.clot;
    const several = a.triggers.filter((t) => t.slug === slug).length > 1 ? "it is set up more than once for this account; change it in the configuration" : undefined;
    const unavailable = this.unavailable(a) ?? several ?? (type === undefined ? "the service does not list that trigger now" : unsupported ? "its settings are of a kind that cannot be set from here" : undefined);
    return {
      id: `composio:${userKey(a)}:${slug}`,
      provider: "composio",
      title: `${type?.name ?? slug} (${a.toolkit}, ${a.account})`,
      recipients: this.recipients(clot),
      ...(clot === undefined ? {} : { clot }),
      current: entry ? { config: entry.config, ...(entry.pollMinutes === undefined ? {} : { pollMinutes: entry.pollMinutes }) } : null,
      settings,
      polled: type?.type === "poll",
      ...(unavailable === undefined ? {} : { unavailable }),
    };
  }

  /** Every capability, from what is cached and the configuration as it is now. */
  catalog(): Capability[] {
    const out: Capability[] = [];
    const accounts = this.d.composio()?.accounts() ?? this.d.config().sources.composio;
    for (const a of accounts) {
      const types = this.types.get(a.toolkit) ?? [];
      const slugs = [...new Set([...types.map((t) => t.slug), ...a.triggers.map((t) => t.slug)])].sort();
      for (const slug of slugs) out.push(this.composioCapability(a, types.find((t) => t.slug === slug), slug));
    }
    const recipe = (provider: "watch" | "webhook", name: string, file: string, current: SubscriptionValue): Capability => {
      const clot = file === "global" ? undefined : file;
      const unavailable = this.d.recipes.shadowed?.(name) ? "another recipe has that name too and would take over; change them in the rulebook" : undefined;
      return { id: `${provider}:${name}`, provider, title: `${name} (${provider === "watch" ? "watched" : "webhook"} recipe)`, recipients: this.recipients(clot), ...(clot === undefined ? {} : { clot }), current, settings: [], polled: provider === "watch", ...(unavailable === undefined ? {} : { unavailable }) };
    };
    for (const w of this.d.recipes.watches()) out.push(recipe("watch", w.name, w.file, { config: {}, pollMinutes: w.every, recipe: w.recipe, file: w.file }));
    for (const w of this.d.recipes.webhooks()) out.push(recipe("webhook", w.name, w.file, { config: {}, recipe: w.recipe, file: w.file }));
    return out;
  }

  find(id: string): Capability | undefined {
    return this.catalog().find((c) => c.id === id);
  }

  /** What a capability id stands for: the account, the connection and the recipients a choice was reviewed against. */
  private binding(id: string): unknown {
    const c = this.find(id);
    if (!c) return null;
    const user = userOfId(id);
    const connection = c.provider === "composio" ? this.d.composio()?.identityOfConnection(user) : undefined;
    const taken = c.provider === "composio" || c.unavailable === undefined ? {} : { unavailable: c.unavailable };
    return { provider: c.provider, recipients: c.recipients, settings: c.settings.map((s) => [s.name, s.type]), polled: c.polled, ...taken, ...(connection ?? {}) };
  }

  /** Who may be offered which choice: a shared account does not mean every Clot gets its events. */
  private offered(clot: string, scope: Scope, c: Capability): Refusal | boolean {
    if (c.clot !== undefined && c.clot !== clot) return { refused: `those events are ${labelOf(c.clot)}'s; only it can suggest changing them` };
    return c.clot === clot ? scope === "clot" : scope === "all";
  }

  private budget(id: string, minutes: number): string | undefined {
    let calls = callsPerMonth(minutes);
    for (const a of this.d.config().sources.composio) {
      for (const t of a.triggers) if (t.pollMinutes !== undefined && `composio:${userKey(a)}:${t.slug}` !== id) calls += callsPerMonth(t.pollMinutes);
      if (a.toolkit === "googlecalendar") calls += callsPerMonth((a as ComposioAccount & { pollMinutes: number }).pollMinutes);
    }
    return calls > MONTHLY_POLLING_CALLS ? `checking that often would make ${calls.toLocaleString("en-US")} calls a month with the others, over the limit of ${MONTHLY_POLLING_CALLS.toLocaleString("en-US")}` : undefined;
  }

  private async part(clot: string, scope: Scope, c: Capability, value: SubscriptionValue | null): Promise<Part | Refusal | undefined> {
    const offered = this.offered(clot, scope, c);
    if (offered !== true) return offered === false ? undefined : offered;
    if (c.unavailable !== undefined) return { refused: c.unavailable };
    const before = await this.adapter.inspect({ family: "subscription", authority: "subscription", id: c.id, layer: c.clot ?? SHARED_LAYER });
    const made = step(before, value);
    if (!made) return { steps: [], previews: [], notes: [] };
    const words = (v: SubscriptionValue | null) => (v === null ? undefined : [Object.entries(v.config).map(([k, x]) => `${k}: ${JSON.stringify(x)}`).join("\n"), v.pollMinutes === undefined ? "" : `checked every ${v.pollMinutes} minutes (about ${callsPerMonth(v.pollMinutes).toLocaleString("en-US")} calls a month)`].filter(Boolean).join("\n") || "These events arrive");
    const notes = [`${value === null ? "These events stop arriving" : before.presence === "present" ? "Its settings change" : "These events start arriving"}. They reach ${c.recipients}.`];
    if (value !== null && before.presence === "present") notes.push("Delivery is interrupted until the service has the new settings.");
    notes.push("The account stays connected and its other events are untouched.");
    const bound = await this.adapter.inspect({ family: "subscription", authority: "subscription", id: `cap:${c.id}`, layer: c.clot ?? SHARED_LAYER });
    return {
      steps: [made],
      reads: [{ key: bound.key, revision: bound.revision }],
      previews: [{ title: c.title, where: c.id, ...(words(before.value as SubscriptionValue | null) === undefined ? {} : { before: words(before.value as SubscriptionValue | null)! }), ...(words(value) === undefined ? {} : { after: words(value)! }) }],
      notes,
      ...(c.clot === undefined ? { label: "Shared account" } : {}),
      activation: value === null ? "Removed at once here; the service is told next." : "Starts once the service has taken it.",
    };
  }

  readonly adapter: ResourceAdapter = {
    authority: "subscription",
    inspect: async (key: ResourceKey) => snapshot(key, key.id.startsWith("cap:") ? this.binding(key.id.slice(4)) : this.find(key.id)?.current),
    apply: async (s: Step, opId: string, clot: string) => {
      if (s.key.id.startsWith("composio:")) return this.applyComposio(s, opId);
      const [kind, name] = s.key.id.split(":") as ["watch" | "webhook", string];
      const before = s.before.value as SubscriptionValue | null;
      const after = s.after.value as SubscriptionValue | null;
      // One that is being put back is not in the catalog: the reviewed value says where it lives.
      const file = (after ?? before)!.file!;
      const scope = file === "global" ? "global" : "own";
      const owner = file === "global" ? clot : file;
      const was = (before?.recipe ?? null) as never;
      const edit =
        after === null
          ? { op: kind === "watch" ? ("remove_watch" as const) : ("remove_webhook" as const), name, was }
          : { op: kind === "watch" ? ("set_watch" as const) : ("set_webhook" as const), recipe: after.recipe as never, was };
      const done = this.d.recipes.writer.apply(owner, scope, edit);
      if (!done.ok) throw new Error(done.reason);
    },
    observe: async (s: Step, opId: string): Promise<Observed> => {
      const now = await this.adapter.inspect(s.key);
      if (now.revision === s.before.revision) return "before";
      if (now.revision !== s.after.revision) return "conflict";
      if (!s.key.id.startsWith("composio:")) return "after";
      return this.verify(s, opId);
    },
  };

  /** Patches only the reviewed trigger, against the file as it stands when its turn comes. */
  private async applyComposio(s: Step, opId: string): Promise<void> {
    const composio = this.d.composio();
    if (!composio) throw new Error("there is no Composio key");
    const user = userOfId(s.key.id);
    const slug = slugOfId(s.key.id);
    const after = s.after.value as SubscriptionValue | null;
    // What is there now is written down before anything changes: it is what may be deleted, and nothing else.
    const predecessors = composio.owned(user).filter((t) => t.slug === slug).map((t) => t.triggerId);
    this.d.state.setState(pendingKey(opId), JSON.stringify({ predecessors, connectionId: composio.identityOfConnection(user).connectionId }));
    composio.protect(user, slug, predecessors);
    const forget = () => {
      composio.release(user, slug);
      this.d.state.deleteState(pendingKey(opId));
    };
    const save = this.d.configStore.update<string>((raw) => {
      const sources = (raw.sources ?? {}) as { composio?: Record<string, unknown>[] };
      const list = sources.composio ?? [];
      const at = list.findIndex((e) => `${String(e.toolkit)}:${String(e.account)}` === user);
      if (at < 0) return { refuse: "the account is not in the configuration any more" };
      const entry = list[at]!;
      const triggers = (entry.triggers ?? []) as { slug: string; config?: Record<string, unknown>; pollMinutes?: number }[];
      const current = triggers.find((t) => t.slug === slug);
      const value = current ? { config: current.config ?? {}, ...(current.pollMinutes === undefined ? {} : { pollMinutes: current.pollMinutes }) } : null;
      if (digest([value === null ? "absent" : "present", value]) !== s.before.revision) return { refuse: "the subscription changed meanwhile" };
      const rest = triggers.filter((t) => t.slug !== slug);
      const next = after === null ? rest : [...rest, { slug, config: after.config, ...(after.pollMinutes === undefined ? {} : { pollMinutes: after.pollMinutes }) }];
      return { patch: { sources: { ...sources, composio: list.map((e, i) => (i === at ? { ...e, triggers: next } : e)) } } };
    });
    const done = await save.catch(async (error: unknown) => {
      // Kept only if the file did take it: then there is something to recover from.
      if ((await this.adapter.inspect(s.key)).revision === s.before.revision) forget();
      throw error;
    });
    const unsaved = "refused" in done ? done.refused : done.saved.ok ? undefined : (Object.values(done.saved.errors)[0] ?? "the configuration could not be saved");
    if (unsaved !== undefined) {
      forget();
      throw new Error(unsaved);
    }
    // Access taken away or narrowed is cut at this commit, however long the provider takes; what is new is let through once
    // the provider is seen to hold it.
    composio.cut(user, slug, predecessors);
  }

  /** Whether the provider holds what the configuration now says. Anything that cannot be established is waiting. */
  private async verify(s: Step, opId: string): Promise<Observed> {
    const composio = this.d.composio();
    if (!composio) return "waiting";
    const user = userOfId(s.key.id);
    const slug = slugOfId(s.key.id);
    const after = s.after.value as SubscriptionValue | null;
    const kept = this.d.state.getState(pendingKey(opId));
    const { predecessors = [], connectionId } = kept === undefined ? {} : (JSON.parse(kept) as { predecessors?: string[]; connectionId?: string });
    const now = composio.identityOfConnection(user).connectionId;
    if (connectionId !== undefined && now !== connectionId) return { failed: "the account was connected anew meanwhile" };
    const account = composio.accounts().find((a) => userKey(a) === user);
    if (!account) return { failed: "the account is not in the configuration any more" };
    // A stop between the save and the cut-off would leave deliveries coming in: it is made again, which changes nothing twice.
    if (kept !== undefined) composio.cut(user, slug, predecessors);
    try {
      let wanted: string[] = [];
      await composio.settle(user, after === null ? predecessors : []);
      const instances = (await composio.instances(user)).filter((i) => i.slug === slug);
      if (after === null) {
        // Absent: neither what was there when it was approved nor anything the daemon has made of it since.
        const ours = new Set([...predecessors, ...composio.owned(user).filter((t) => t.slug === slug).map((t) => t.triggerId)]);
        if (instances.some((i) => ours.has(i.id))) return "waiting";
      } else {
        const want = instances.find((i) => !i.disabled && sameConfig(i.config, after.config) && (after.pollMinutes === undefined || i.pollMinutes === after.pollMinutes));
        if (!want) return "waiting";
        wanted = [want.id];
        const old = predecessors.filter((id) => id !== want.id);
        if (old.length > 0) {
          await composio.settle(user, old);
          if ((await composio.instances(user)).some((i) => old.includes(i.id))) return "waiting";
        }
      }
      if (after !== null) composio.uncut(user, slug, wanted);
    } catch (error) {
      (this.d.log ?? console.warn)(`[subscriptions] checking ${user} failed: ${error instanceof Error ? error.message : String(error)}`);
      // A refusal the service states will not come right by itself; anything else is tried again.
      const status = Number((error as { status?: unknown } | null)?.status);
      if (status >= 400 && status < 500 && status !== 429) return { failed: "the configuration holds it, and the service refused it" };
      return "waiting";
    }
    composio.release(user, slug);
    this.d.state.deleteState(pendingKey(opId));
    return "after";
  }

  destination(): Destination {
    return {
      family: "subscription",
      adapter: this.adapter,
      save: async (clot, scope, id, content) => {
        const c = content as { settings?: Record<string, unknown>; pollMinutes?: number };
        const capability = this.find(id);
        if (!capability) return { refused: "there is no subscription by that id; setup_inspect lists them" };
        if (capability.unavailable !== undefined && (capability.clot === undefined || capability.clot === clot)) return { refused: capability.unavailable };
        if (capability.provider === "webhook") return { refused: "a webhook recipe can only be removed from here" };
        const current = capability.current;
        const config: Record<string, unknown> = { ...(current?.config ?? {}) };
        for (const [name, value] of Object.entries(c.settings ?? {})) {
          const setting = capability.settings.find((x) => x.name === name);
          if (!setting) return { refused: `${name} is not a setting of it that can be changed from here` };
          const parsed = parseSettingValue(setting, value as never);
          if ("error" in parsed) return { refused: `${name}: ${parsed.error}` };
          config[name] = parsed.value;
        }
        const missing = current ? undefined : capability.settings.find((x) => config[x.name] === undefined && x.default === undefined);
        if (missing) return { refused: `it needs the setting ${missing.name}` };
        for (const setting of capability.settings) if (config[setting.name] === undefined && setting.default !== undefined) config[setting.name] = setting.default;
        const minutes = capability.polled ? (c.pollMinutes ?? current?.pollMinutes ?? 15) : undefined;
        if (!capability.polled && c.pollMinutes !== undefined) return { refused: "it is delivered by webhook: there is no interval to set" };
        if (minutes !== undefined) {
          const over = this.budget(id, minutes);
          if (over) return { refused: over };
          // An interval that cannot be read back cannot be verified, so it is not offered.
          if (capability.provider === "composio" && current && this.readable.get(`${userOfId(id)}:${slugOfId(id)}`) !== true) return { refused: "the service does not report how often it checks, so a change to it could not be verified" };
        }
        const kept = current?.recipe === undefined ? {} : { recipe: { ...current.recipe, every: minutes }, file: current.file! };
        return this.part(clot, scope, capability, { config, ...(minutes === undefined ? {} : { pollMinutes: minutes }), ...kept });
      },
      remove: async (clot, scope, id) => {
        const capability = this.find(id);
        if (!capability || capability.current === null) return { refused: "there is no subscription by that id to remove" };
        return this.part(clot, scope, capability, null);
      },
      read: async () => undefined,
    };
  }

  /** The catalog as a session or a review reads it. */
  describe(): string {
    // Names and settings come from the service: anything that looks like a secret is left out.
    const all = this.catalog().filter((c) => !holdsSecret(JSON.stringify([c.title, c.current, c.settings.map((s) => s.name)]), []));
    if (all.length === 0) return "No connected service offers a subscription. A service is connected in Settings, Integrations.";
    return all
      .map((c) => {
        const settings = c.settings.map((s) => `${s.name} (${s.type})`).join(", ");
        const now = c.current === null ? "off" : `on ${JSON.stringify(c.current.config)}${c.current.pollMinutes === undefined ? "" : ` every ${c.current.pollMinutes} min`}`;
        return `- ${c.id} | ${c.title} | ${c.unavailable ? `unavailable: ${c.unavailable}` : now} | reaches ${c.recipients}${c.polled ? " | polled" : ""}${settings ? ` | settings: ${settings}` : ""}`;
      })
      .join("\n");
  }
}
