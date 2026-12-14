import { describe, expect, it } from "vitest";
import { composioEntryProblems } from "../src/config.js";
import type { ToolkitInfo } from "../src/composio/auth.js";
import { buildEntry, instructionsProblem, keyNameFor, keyScheme, keySteps, setupView, triggerSettings, type EntryRequest, type TriggerType } from "../src/integrations/entry.js";
import { authFor } from "../src/integrations/jobs.js";
import { toolkitMeta } from "./fake-composio.js";

const info = (slug: string) => toolkitMeta(slug).info;
const types = (slug: string): TriggerType[] => toolkitMeta(slug).triggers.map((t) => ({ slug: t.slug, name: t.name ?? t.slug, description: t.description ?? "", type: t.type === "poll" ? "poll" : "webhook", config: t.config }));

/** A request as the jobs make it, from the recorded metadata of a toolkit. */
function request(toolkit: string, over: Partial<EntryRequest> = {}): EntryRequest {
  const i = over.info ?? info(toolkit);
  const auth = authFor(i);
  return { toolkit, info: i, account: "shared", audience: "team", selfIsUser: false, events: true, auth: typeof auth === "string" ? auth : "oauth", keyName: "THE_KEY", types: over.types ?? types(toolkit), clots: ["graphite"], ...over };
}
const entry = (req: EntryRequest) => {
  const built = buildEntry(req);
  if (!built.ok) throw new Error(built.error);
  return built.entry;
};
const problem = (req: EntryRequest) => {
  const built = buildEntry(req);
  return built.ok ? "built" : `${built.kind}: ${built.error}`;
};
const EVENT = { slug: "POSTHOG_EVENT_CAPTURED", config: { project_id: 12, event_names: ["signup"] } };

const field = (name: string, secret: boolean, over: { default?: string; label?: string; help?: string } = {}) => ({ name, label: over.label ?? name, secret, ...over });
const keyToolkit = (schemes: ToolkitInfo["schemes"]): ToolkitInfo => ({ slug: "acme", name: "Acme", managed: [], schemes });
const scheme = (name: string, fields: ReturnType<typeof field>[]) => ({ scheme: name, required: fields.map((f) => f.name), fields, optional: [], creationRequired: [] });

describe("the key scheme", () => {
  const secret = field("token", true);
  it("is API_KEY when it fits, else BEARER_TOKEN, else the first that takes exactly one secret", () => {
    expect(keyScheme(keyToolkit([scheme("BASIC", [secret]), scheme("BEARER_TOKEN", [secret]), scheme("API_KEY", [secret])]))?.scheme).toBe("API_KEY");
    expect(keyScheme(keyToolkit([scheme("BASIC", [secret]), scheme("BEARER_TOKEN", [secret])]))?.scheme).toBe("BEARER_TOKEN");
    expect(keyScheme(keyToolkit([scheme("API_KEY", [secret, field("other", true)]), scheme("BASIC", [secret, field("user", false)])]))?.scheme).toBe("BASIC");
    expect(keyScheme(keyToolkit([scheme("API_KEY", [secret, field("other", true)])]))).toBeUndefined();
  });

  it("counts a field Composio says nothing of as secret", () => {
    expect(keyScheme(keyToolkit([{ scheme: "API_KEY", required: ["a", "b"], optional: [], creationRequired: [] }]))).toBeUndefined();
  });
});

describe("a trigger's settings", () => {
  const config = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties).filter((k) => k !== "optional") });

  it("are the required ones, typed from the schema", () => {
    const got = triggerSettings(
      config({
        a: { type: "string", title: "A", description: "Some\n help" },
        b: { type: "string", enum: ["x", "y"], default: "x" },
        c: { type: "integer" },
        d: { type: "number" },
        e: { type: "boolean", default: false },
        f: { type: "array", items: { type: "string" }, default: ["p", "q"] },
        g: { type: "array", items: { type: "integer" } },
        optional: { type: "object" },
      }),
    );
    expect(got.unsupported).toBeUndefined();
    expect(got.settings).toEqual([
      { name: "a", label: "A", type: "text", help: "Some help" },
      { name: "b", label: "B", type: "choice", default: "x", options: ["x", "y"] },
      { name: "c", label: "C", type: "integer" },
      { name: "d", label: "D", type: "number" },
      { name: "e", label: "E", type: "switch", default: "false" },
      { name: "f", label: "F", type: "text-list", default: "p, q" },
      { name: "g", label: "G", type: "integer-list" },
    ]);
  });

  it("make the trigger unsupported when any one is something else", () => {
    for (const property of [{ type: "object" }, { type: "array", items: { type: "object" } }, { anyOf: [{ type: "string" }] }, undefined]) {
      expect(triggerSettings(config({ a: property })), JSON.stringify(property)).toEqual({ settings: [], unsupported: true });
    }
  });

  it("are none for a trigger that requires nothing", () => {
    expect(triggerSettings(undefined)).toEqual({ settings: [] });
  });
});

describe("the setup answer", () => {
  it("has a key toolkit's plain fields with their defaults, and its triggers with what they require", () => {
    const view = setupView({ toolkit: "posthog", info: info("posthog"), auth: "key", types: types("posthog") });
    expect(view).toMatchObject({ auth: "key", builtin: false, fields: [{ name: "subdomain", label: "Sub Domain", type: "text", default: "us" }] });
    expect(view.fields).toHaveLength(1);
    expect(view.current).toBeUndefined();
    const captured = view.triggers.find((t) => t.slug === "POSTHOG_EVENT_CAPTURED")!;
    expect(captured.settings.map((s) => [s.name, s.type])).toEqual([["project_id", "integer"], ["event_names", "text-list"]]);
  });

  it("leaves out each sentence that names one of the toolkit's tools, which the person cannot run", () => {
    const view = setupView({ toolkit: "posthog", info: info("posthog"), auth: "key", types: types("posthog") });
    const project = view.triggers.find((t) => t.slug === "POSTHOG_EVENT_CAPTURED")!.settings.find((s) => s.name === "project_id")!;
    expect(project.help).toBe("The PostHog project (PostHog calls it a Team) to watch. A personal API key can span projects and the connection names none, so this is required.");

    const help = "Your region. Call ACME_LIST_REGIONS to see them.";
    const acme = keyToolkit([scheme("API_KEY", [field("token", true, { help: "Run `ACME_CREATE_TOKEN` first." }), field("region", false, { help })])]);
    expect(setupView({ toolkit: "acme", info: acme, auth: "key", types: [] }).fields).toEqual([{ name: "region", label: "region", type: "text", help: "Your region." }]);
    // Nothing left of the key's own help: the daemon's line stands in for it.
    expect(keySteps("acme", acme, keyScheme(acme)!)).toBe("Create the token in Acme and paste it above.");
  });

  it("asks a sign-in toolkit for no field, and lists none for one with no triggers", () => {
    expect(setupView({ toolkit: "slack", info: info("slack"), auth: "oauth", types: types("slack") })).toMatchObject({ auth: "oauth", fields: [], triggers: expect.arrayContaining([expect.objectContaining({ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", polled: false, settings: [] })]) });
    expect(setupView({ toolkit: "reddit", info: info("reddit"), auth: "oauth", types: types("reddit") }).triggers).toEqual([]);
  });

  it("marks a trigger that requires something the dialog cannot ask, and one that is polled", () => {
    const view = setupView({ toolkit: "acme", info: keyToolkit([scheme("API_KEY", [field("token", true)])]), auth: "key", types: [{ slug: "ACME_DEEP", name: "Deep", description: "", type: "poll", config: { properties: { a: { type: "object" } }, required: ["a"] } }] });
    expect(view.triggers).toEqual([{ slug: "ACME_DEEP", name: "Deep", description: "", polled: true, settings: [], unsupported: true }]);
  });

  it("says why the dialog cannot set up a key toolkit with two secrets", () => {
    const view = setupView({ toolkit: "acme", info: keyToolkit([scheme("BASIC", [field("user", true), field("password", true)])]), auth: "key", types: [] });
    expect(view.problem).toBe("Acme needs more than this dialog can ask for. Ask a Clot to set it up for you.");
    expect(view.fields).toEqual([]);
  });

  it("is fixed for a built-in toolkit", () => {
    for (const toolkit of ["linear", "notion", "stripe", "googlecalendar"]) {
      expect(setupView({ toolkit, info: info(toolkit), auth: "oauth", types: types(toolkit) })).toEqual({ auth: "oauth", builtin: true, fields: [], triggers: [] });
    }
  });

  it("holds what a tool being edited has now, with a trigger Composio no longer lists shown fixed", () => {
    const saved = { toolkit: "posthog", account: "shared", apiKey: "K", connect: { subdomain: "eu" }, triggers: [{ slug: "POSTHOG_EVENT_CAPTURED", config: { project_id: 4 } }, { slug: "POSTHOG_GONE", config: {} }] };
    const view = setupView({ toolkit: "posthog", info: info("posthog"), auth: "key", types: types("posthog"), entry: saved });
    expect(view.current).toEqual({ fields: { subdomain: "eu" }, triggers: { POSTHOG_EVENT_CAPTURED: { project_id: 4 }, POSTHOG_GONE: {} } });
    expect(view.triggers.at(-1)).toMatchObject({ slug: "POSTHOG_GONE", unsupported: true });
  });
});

describe("the entry", () => {
  it("of a generic key toolkit names the daemon's key, the plain fields and the chosen triggers", () => {
    const e = entry(request("posthog", { fields: { subdomain: " eu " }, triggers: [EVENT] }));
    expect(e).toEqual({ toolkit: "posthog", account: "shared", audience: "team", shared: true, selfIsUser: false, apiKey: "THE_KEY", connect: { subdomain: "eu" }, triggers: [{ slug: "POSTHOG_EVENT_CAPTURED", config: { project_id: 12, event_names: ["signup"] } }] });
    expect(composioEntryProblems(e, [])).toBeUndefined();
  });

  it("takes Composio's default for an omitted field, and fails without one, naming it", () => {
    expect(entry(request("posthog")).connect).toEqual({ subdomain: "us" });
    const bare = keyToolkit([scheme("API_KEY", [field("token", true), field("region", false, { label: "Region" })])]);
    expect(problem(request("acme", { info: bare, types: [] }))).toBe("failed: Acme needs its Region. Set it up in Settings, Integrations.");
    expect(entry(request("acme", { info: bare, types: [], fields: { region: "us" } })).connect).toEqual({ region: "us" });
  });

  it("names the scheme when the toolkit has several key schemes", () => {
    const two = keyToolkit([scheme("BEARER_TOKEN", [field("token", true)]), scheme("API_KEY", [field("generic_api_key", true)])]);
    expect(entry(request("acme", { info: two, types: [] }))).toMatchObject({ scheme: "API_KEY", apiKey: "THE_KEY" });
  });

  it("of a generic sign-in toolkit has no key, and a polled trigger gets the poll interval", () => {
    const e = entry(request("slack", { triggers: [{ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", config: {} }], clot: "graphite", selfIsUser: true }));
    expect(e).toEqual({ toolkit: "slack", account: "shared", audience: "team", clot: "graphite", selfIsUser: true, triggers: [{ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", config: {} }] });
    const polled: TriggerType[] = [{ slug: "SLACK_POLLED", name: "Polled", description: "", type: "poll", config: undefined }];
    expect(entry(request("slack", { types: polled, triggers: [{ slug: "SLACK_POLLED", config: {} }] })).triggers).toEqual([{ slug: "SLACK_POLLED", config: {}, pollMinutes: 15 }]);
    expect(entry(request("slack", { types: polled, pollMinutes: 30, triggers: [{ slug: "SLACK_POLLED", config: {} }] })).triggers).toEqual([{ slug: "SLACK_POLLED", config: {}, pollMinutes: 30 }]);
  });

  it("has no triggers with events off, and none for a connection made with no choices", () => {
    expect(entry(request("slack", { events: false, triggers: [{ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", config: {} }] })).triggers).toEqual([]);
    expect(entry(request("slack", { events: false })).triggers).toEqual([]);
    expect(entry(request("posthog", { events: false })).connect).toEqual({ subdomain: "us" });
  });

  it("of each built-in is its fixed shape", () => {
    expect(entry(request("linear"))).toEqual({ toolkit: "linear", account: "shared", audience: "team", shared: true });
    expect(entry(request("notion"))).toEqual({ toolkit: "notion", account: "shared", audience: "team", shared: true });
    expect(entry(request("stripe", { checkoutCompleted: true }))).toEqual({ toolkit: "stripe", account: "shared", audience: "team", shared: true, checkoutCompleted: true });
    expect(entry(request("googlecalendar", { pollMinutes: 10, leadTimes: ["24h"] }))).toEqual({ toolkit: "googlecalendar", account: "shared", audience: "team", shared: true, pollMinutes: 10, leadTimes: ["24h"] });
    expect(problem(request("linear", { triggers: [{ slug: "LINEAR_ISSUE_CREATED", config: {} }] }))).toContain("takes no triggers");
  });

  it("refuses a trigger of another toolkit, an unknown setting, a wrong type and a secret field", () => {
    expect(problem(request("posthog", { triggers: [{ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", config: {} }] }))).toBe("refused: SLACK_CHANNEL_MESSAGE_RECEIVED is not a trigger of PostHog.");
    expect(problem(request("posthog", { triggers: [{ ...EVENT, config: { ...EVENT.config, filter_test_accounts: true } }] }))).toContain("has no setting filter_test_accounts");
    expect(problem(request("posthog", { triggers: [{ ...EVENT, config: { ...EVENT.config, project_id: "twelve" } }] }))).toContain("refused: Project Id of Event Captured: Enter a whole number.");
    expect(problem(request("posthog", { triggers: [{ ...EVENT, config: { project_id: 1 } }] }))).toContain("needs its Event Names");
    expect(problem(request("posthog", { triggers: [EVENT, EVENT] }))).toContain("chosen twice");
    expect(problem(request("posthog", { fields: { generic_api_key: "phx_secret" } }))).toBe("refused: generic_api_key is not a setting of PostHog.");
    expect(problem(request("slack", { fields: { generic_id: "x" } }))).toContain("not a setting");
  });
});

describe("editing", () => {
  const saved = {
    toolkit: "posthog",
    account: "prod",
    clot: "graphite",
    audience: "team",
    selfIsUser: false,
    apiKey: "POSTHOG_PROD_KEY",
    connect: { subdomain: "eu" },
    scheme: "API_KEY",
    triggers: [
      { slug: "POSTHOG_EVENT_CAPTURED", config: { project_id: 1, event_names: ["a"], filter_test_accounts: true } },
      { slug: "POSTHOG_DEEP", config: { rules: [{}] }, pollMinutes: 20 },
    ],
  };
  const deep: TriggerType = { slug: "POSTHOG_DEEP", name: "Deep", description: "", type: "poll", config: { properties: { rules: { type: "array", items: { type: "object" } } }, required: ["rules"] } };
  const edit = (over: Partial<EntryRequest> = {}) => request("posthog", { account: "prod", clot: "graphite", current: structuredClone(saved), keyName: "POSTHOG_PROD_KEY", types: [...types("posthog"), deep], ...over });

  it("keeps what the dialog does not show: other keys, a trigger it cannot render, a kept trigger's other settings", () => {
    const e = entry(edit({ audience: "private", triggers: [{ slug: "POSTHOG_EVENT_CAPTURED", config: { project_id: 2, event_names: ["b"] } }, { slug: "POSTHOG_DEEP", config: {} }] }));
    expect(e).toMatchObject({ audience: "private", apiKey: "POSTHOG_PROD_KEY", scheme: "API_KEY", connect: { subdomain: "eu" } });
    expect(e.triggers).toEqual([
      { slug: "POSTHOG_EVENT_CAPTURED", config: { project_id: 2, event_names: ["b"], filter_test_accounts: true } },
      { slug: "POSTHOG_DEEP", config: { rules: [{}] }, pollMinutes: 20 },
    ]);
  });

  it("drops an unchecked trigger, and every one with events off", () => {
    expect(entry(edit({ triggers: [] })).triggers).toEqual([saved.triggers[1]]);
    expect(entry(edit({ events: false, triggers: [] })).triggers).toEqual([]);
  });

  it("keeps the saved triggers and fields when none were chosen", () => {
    expect(entry(edit()).triggers).toEqual(saved.triggers);
    expect(entry(edit()).connect).toEqual(saved.connect);
  });

  it("keeps an entry's several keys without asking for one", () => {
    const current = { toolkit: "acme", account: "shared", shared: true, audience: "team", scheme: "BASIC", fields: { user: "ACME_USER", password: "ACME_PASSWORD" }, triggers: [] };
    const info = keyToolkit([scheme("BASIC", [field("user", true), field("password", true)])]);
    const built = buildEntry(request("acme", { info, types: [], current, auth: "key", keyName: undefined }));
    expect(built).toMatchObject({ ok: true, entry: { fields: current.fields, scheme: "BASIC" } });
    expect((built as { entry: object }).entry).not.toHaveProperty("apiKey");
  });

  it("keeps an optional connection field a Clot set", () => {
    const info = keyToolkit([{ ...scheme("API_KEY", [field("token", true), field("region", false)]), optional: ["host"] }]);
    const current = { toolkit: "acme", account: "shared", shared: true, audience: "team", apiKey: "ACME_KEY", connect: { region: "eu", host: "x" }, triggers: [] };
    expect(entry(request("acme", { info, types: [], current, auth: "key", fields: { region: "us" } })).connect).toEqual({ region: "us", host: "x" });
  });

  it("keeps an entry's own OAuth app", () => {
    const current = { toolkit: "slack", account: "shared", shared: true, audience: "team", oauthApp: { clientId: "A", clientSecret: "B" }, triggers: [] };
    expect(entry(request("slack", { current, auth: "oauth" }))).toMatchObject({ oauthApp: current.oauthApp });
  });
});

describe("the key steps", () => {
  it("are what Composio says of the secret field, then the daemon's note", () => {
    const built = buildEntry(request("posthog", { triggers: [EVENT] }));
    expect(built).toMatchObject({ ok: true, instructions: expect.stringContaining("phx_") });
    const lines = (built as { instructions: string }).instructions.split("\n");
    expect(lines.at(-1)).toBe("Give the key the hog_function:write scope, or events cannot be set up.");
    expect(instructionsProblem((built as { instructions: string }).instructions)).toBeUndefined();
  });

  it("are one line naming the field and the service when Composio's text cannot be shown, or there is none", () => {
    const steps = (help: string | undefined) => keySteps("acme", keyToolkit([]), scheme("API_KEY", [field("token", true, { label: "Token", ...(help === undefined ? {} : { help }) })]));
    expect(steps(undefined)).toBe("Create the Token in Acme and paste it above.");
    expect(steps("See http://example.com")).toBe("Create the Token in Acme and paste it above.");
    expect(steps("x".repeat(1300))).toBe("Create the Token in Acme and paste it above.");
    expect(steps("Settings, Tokens.")).toBe("Settings, Tokens.");
  });

  it("name the key from the toolkit and account, and number one that is taken", () => {
    expect(keyNameFor("posthog", "my-team")).toBe("POSTHOG_MY_TEAM_KEY");
    expect(keyNameFor("google_sheets", "shared", (n) => n === "GOOGLE_SHEETS_SHARED_KEY")).toBe("GOOGLE_SHEETS_SHARED_KEY_2");
  });

  it("accept plain numbered steps with https links, and nothing else", () => {
    expect(instructionsProblem("1. Open https://example.com/settings\n2. Copy the key.")).toBeUndefined();
    expect(instructionsProblem("see http://example.com")).toContain("https");
    expect(instructionsProblem("see ftp://example.com")).toContain("https");
    expect(instructionsProblem("javascript:alert(1)")).toContain("not https");
    expect(instructionsProblem("<img src=x>")).toContain("plain text");
    expect(instructionsProblem("a".repeat(1201))).toContain("1201");
  });
});
