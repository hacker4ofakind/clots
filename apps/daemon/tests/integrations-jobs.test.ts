import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ABANDON_AFTER_MS, authFor, authOfEntry, JobError, OAUTH_READY_AFTER_MS, TOOLKIT_CACHE_MS } from "../src/integrations/jobs.js";
import { toolkitMeta } from "./fake-composio.js";
import { makeJobs, OPTIONS, POSTHOG, settle, SLACK } from "./helpers/integrations.js";

const composioEntries = (h: ReturnType<typeof makeJobs>) => ((h.config.json().sources as { composio?: Record<string, unknown>[] } | undefined)?.composio ?? []) as Record<string, unknown>[];
const states = (h: ReturnType<typeof makeJobs>, jobId: string) => h.events.filter((e) => e.jobId === jobId).map((e) => e.state);

/** Starts a Slack connection for the shared scope and waits until its sign-in link is shown. */
async function slackToOAuth(h: ReturnType<typeof makeJobs>, extra: Record<string, unknown> = {}) {
  const jobId = await h.jobs.configure({ toolkit: "slack", ...SLACK, ...OPTIONS, ...extra } as never);
  await settle();
  return jobId;
}

describe("the toolkit list", () => {
  it("is read from Composio once a day, filtered by name or slug, at most 60", async () => {
    const h = makeJobs();
    h.api.toolkitList = Array.from({ length: 80 }, (_, i) => ({ slug: `app${i}`, name: `App ${i}`, auth: "oauth" as const }));
    h.api.toolkitList.push({ slug: "linear", name: "Linear", auth: "oauth" });
    expect(await h.jobs.toolkits()).toHaveLength(60);
    expect((await h.jobs.toolkits("LINE")).map((t) => t.slug)).toEqual(["linear"]);
    expect((await h.jobs.toolkits("app7")).map((t) => t.slug)).toContain("app7");
    expect(h.api.of("listToolkits")).toHaveLength(1);
    h.clock.now += TOOLKIT_CACHE_MS - 1;
    await h.jobs.toolkits();
    expect(h.api.of("listToolkits")).toHaveLength(1);
    h.clock.now += 2;
    await h.jobs.toolkits();
    expect(h.api.of("listToolkits")).toHaveLength(2);
  });

  it("shows every toolkit, built in or not, with the way Composio says it connects", async () => {
    const h = makeJobs();
    h.api.toolkitList = [
      { slug: "linear", name: "Linear", auth: "oauth" },
      { slug: "posthog", name: "PostHog", auth: "key" },
    ];
    expect((await h.jobs.toolkits()).map((t) => t.auth)).toEqual(["oauth", "key"]);
  });

  it("does not keep a failed read", async () => {
    const h = makeJobs();
    h.api.failNext.set("listToolkits", new Error("down"));
    await expect(h.jobs.toolkits()).rejects.toThrow("down");
    h.api.toolkitList = [{ slug: "slack", name: "Slack", auth: "oauth" }];
    expect(await h.jobs.toolkits()).toHaveLength(1);
  });
});

describe("how a toolkit connects", () => {
  const info = (slug: string) => toolkitMeta(slug).info;

  it("is a sign-in for a toolkit whose sign-in Composio manages and that asks for nothing first, whether or not the daemon built it in", () => {
    for (const slug of ["linear", "notion", "stripe", "googlecalendar", "slack"]) expect(authFor(info(slug)), slug).toBe("oauth");
  });

  it("is a key for a toolkit that has only key schemes", () => {
    expect(authFor(info("posthog"))).toBe("key");
  });

  it("is nothing for a toolkit that needs no connection, and a refusal for one that needs an OAuth app of its own", () => {
    expect(authFor({ slug: "hackernews", name: "Hacker News", managed: [], schemes: [], noAuth: true })).toBe("none");
    expect(authFor({ slug: "x", name: "X", managed: [], schemes: [{ scheme: "OAUTH2", required: [], optional: [], creationRequired: ["client_id", "client_secret"] }] })).toEqual({ error: expect.stringContaining("needs an app of your own") });
  });

  it("leaves a tool that exists the way its entry connects", () => {
    expect(authOfEntry({ toolkit: "linear", apiKey: "LINEAR_PROTON_KEY" }, info("linear"))).toBe("key");
    expect(authOfEntry({ toolkit: "posthog", fields: { generic_api_key: "POSTHOG_SHARED_KEY" } }, info("posthog"))).toBe("key");
    expect(authOfEntry({ toolkit: "linear" }, info("linear"))).toBe("oauth");
  });

  it("takes Linear, added from the dialog, to the sign-in step, with a link from Composio and no key", async () => {
    const h = makeJobs();
    const jobId = await h.jobs.configure({ toolkit: "linear", ...OPTIONS } as never);
    await settle();
    expect(states(h, jobId)).toEqual(["working", "oauth"]);
    expect(h.jobs.get(jobId)).toMatchObject({ state: "oauth", link: expect.stringContaining("https://connect.example/link/") });
    expect(h.api.of("linkManaged")).toEqual(["linkManaged:linear:shared"]);
    expect(composioEntries(h)).toHaveLength(0);

    [...h.api.connections.values()][0]!.status = "active";
    await h.jobs.tick();
    expect(h.jobs.get(jobId).state).toBe("active");
    expect(composioEntries(h)).toEqual([{ toolkit: "linear", account: "shared", audience: "private", shared: true }]);
  });

  it("keeps PostHog on the key step", async () => {
    const h = makeJobs();
    const jobId = await h.jobs.configure({ toolkit: "posthog", ...POSTHOG, ...OPTIONS });
    await settle();
    expect(h.jobs.get(jobId).state).toBe("key");
    expect(h.api.of("linkManaged")).toEqual([]);
  });

  it("does not change how a Linear tool that uses a key connects when its settings are edited", async () => {
    const h = makeJobs({ env: "LINEAR_PROTON_KEY=lin_secret\n", extra: { sources: { composio: [{ toolkit: "linear", account: "proton", shared: true, audience: "team", apiKey: "LINEAR_PROTON_KEY" }] } } });
    const jobId = await h.jobs.configure({ toolkit: "linear", ...OPTIONS, replaces: "linear:proton" } as never);
    await settle();
    expect(h.api.of("linkManaged")).toEqual([]);
    expect(h.jobs.get(jobId).state).toBe("active");
    expect(composioEntries(h)).toEqual([{ toolkit: "linear", account: "proton", audience: "private", shared: true, apiKey: "LINEAR_PROTON_KEY" }]);
  });
});

describe("a sign-in connection", () => {
  it("shows the link, writes nothing until Composio says the connection is active, then writes the entry the person's choices shaped", async () => {
    const h = makeJobs();
    const jobId = await slackToOAuth(h);
    expect(states(h, jobId)).toEqual(["working", "oauth"]);
    const view = h.jobs.get(jobId);
    expect(view).toMatchObject({ jobId, toolkit: "slack", name: "Slack", clot: null, state: "oauth", link: expect.stringContaining("https://connect.example/link/") });
    expect(view.oauthReadyAt).toBe(h.clock.now + OAUTH_READY_AFTER_MS);
    expect(composioEntries(h)).toHaveLength(0);
    // The link is made for the account the entry will have, so the entry adopts the connection later.
    expect(h.api.of("linkManaged")).toEqual(["linkManaged:slack:shared"]);

    await h.jobs.tick();
    expect(h.jobs.get(jobId).state).toBe("oauth");
    expect(composioEntries(h)).toHaveLength(0);

    [...h.api.connections.values()][0]!.status = "active";
    await h.jobs.tick();
    expect(h.jobs.get(jobId).state).toBe("active");
    expect(states(h, jobId)).toEqual(["working", "oauth", "active"]);
    expect(composioEntries(h)).toEqual([{ toolkit: "slack", account: "shared", audience: "private", shared: true, selfIsUser: false, triggers: [{ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", config: {} }] }]);
  });

  it("makes no sign-in link for a connection that is already active when the entry is edited", async () => {
    const h = makeJobs();
    const first = await slackToOAuth(h);
    [...h.api.connections.values()][0]!.status = "active";
    await h.jobs.tick();
    expect(h.jobs.get(first).state).toBe("active");

    const jobId = await h.jobs.configure({ toolkit: "slack", ...OPTIONS, audience: "team", events: false, replaces: "slack:shared" });
    await settle();
    expect(h.jobs.get(jobId).state).toBe("active");
    expect(h.api.of("linkManaged")).toHaveLength(1);
    // Replaced in place, under the same account, never added.
    const entries = composioEntries(h);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ account: "shared", audience: "team", triggers: [] });
  });

  it("removes a sign-in that was not finished in an hour, from Composio, and keeps the failure for the dialog", async () => {
    const h = makeJobs();
    const jobId = await slackToOAuth(h);
    const connection = [...h.api.connections.keys()][0]!;
    h.clock.now += ABANDON_AFTER_MS - 1;
    await h.jobs.tick();
    expect(h.jobs.get(jobId).state).toBe("oauth");
    h.clock.now += 1;
    await h.jobs.tick();
    expect(h.api.of("deleteConnection")).toEqual([`deleteConnection:${connection}`]);
    expect(h.api.connections.size).toBe(0);
    expect(h.jobs.get(jobId)).toMatchObject({ state: "failed", error: "The sign-in was not finished in an hour." });
    expect(composioEntries(h)).toHaveLength(0);
    // The job itself is dropped an hour after that.
    h.clock.now += ABANDON_AFTER_MS;
    await h.jobs.tick();
    expect(() => h.jobs.get(jobId)).toThrow(JobError);
  });

  it("does not remove the connection of a sign-in that finished just before the hour", async () => {
    const h = makeJobs();
    const jobId = await slackToOAuth(h);
    [...h.api.connections.values()][0]!.status = "active";
    h.clock.now += ABANDON_AFTER_MS - 1000;
    await h.jobs.tick();
    expect(h.jobs.get(jobId).state).toBe("active");
    expect(h.api.of("deleteConnection")).toHaveLength(0);
  });

  it("abandoning from the connect step removes the connection and the job, and writes nothing", async () => {
    const h = makeJobs();
    const jobId = await slackToOAuth(h);
    await h.jobs.abandon(jobId);
    expect(h.api.connections.size).toBe(0);
    expect(() => h.jobs.get(jobId)).toThrow(JobError);
    expect(composioEntries(h)).toHaveLength(0);
    await h.jobs.abandon(jobId);
  });

  it("finishing again after Back updates the same job: the sign-in is kept while it is valid, and the entry is written once", async () => {
    const h = makeJobs();
    const jobId = await slackToOAuth(h);
    const link = h.jobs.get(jobId).link;
    const again = await h.jobs.configure({ toolkit: "slack", ...OPTIONS, audience: "team", jobId, triggers: [] });
    expect(again).toBe(jobId);
    await settle();
    expect(h.jobs.get(jobId)).toMatchObject({ state: "oauth", link });
    expect(h.api.of("linkManaged")).toHaveLength(1);
    expect(h.api.of("deleteConnection")).toHaveLength(0);

    [...h.api.connections.values()][0]!.status = "active";
    await h.jobs.tick();
    expect(composioEntries(h)).toHaveLength(1);
    expect(composioEntries(h)[0]).toMatchObject({ audience: "team", triggers: [] });

    // Even after the entry is written, one more Finish replaces it.
    const third = await h.jobs.configure({ toolkit: "slack", ...OPTIONS, audience: "public", jobId });
    await settle();
    expect(third).toBe(jobId);
    expect(composioEntries(h)).toHaveLength(1);
    expect(composioEntries(h)[0]).toMatchObject({ audience: "public" });
  });

  it("makes a new sign-in when the one kept has gone", async () => {
    const h = makeJobs();
    const jobId = await slackToOAuth(h);
    h.api.connections.clear();
    await h.jobs.configure({ toolkit: "slack", ...OPTIONS, jobId });
    await settle();
    expect(h.api.of("linkManaged")).toHaveLength(2);
    expect(h.jobs.get(jobId).state).toBe("oauth");
  });

  it("is not fooled by a leftover connection of a removed tool of the same name: it is replaced by a fresh sign-in", async () => {
    const h = makeJobs();
    h.api.connections.set("old", { id: "old", status: "active", user: "slack:shared", toolkit: "slack" });
    const jobId = await slackToOAuth(h);
    expect(h.api.of("deleteConnection")).toEqual(["deleteConnection:old"]);
    expect(h.jobs.get(jobId).state).toBe("oauth");
  });

  it("names a second account of the same toolkit apart, and a Clot's account after the Clot", async () => {
    const h = makeJobs();
    await slackToOAuth(h);
    [...h.api.connections.values()][0]!.status = "active";
    await h.jobs.tick();
    await slackToOAuth(h, { clot: "graphite" });
    [...h.api.connections.values()][1]!.status = "active";
    await h.jobs.tick();
    await slackToOAuth(h);
    expect(h.api.of("linkManaged")).toEqual(["linkManaged:slack:shared", "linkManaged:slack:graphite", "linkManaged:slack:shared-2"]);
    expect(composioEntries(h).map((e) => `${e.account}/${e.clot ?? "shared"}`)).toEqual(["shared/shared", "graphite/graphite"]);
  });
});

describe("a toolkit that needs no connection", () => {
  it("writes its entry at once", async () => {
    const h = makeJobs();
    const jobId = await h.jobs.configure({ toolkit: "hackernews", ...OPTIONS });
    await settle();
    expect(states(h, jobId)).toEqual(["working", "active"]);
    expect(composioEntries(h)).toHaveLength(1);
  });
});

describe("a key connection", () => {
  it("asks for the key with the steps for getting it, writes the key to .env first, then the entry", async () => {
    const h = makeJobs();
    const jobId = await h.jobs.configure({ toolkit: "posthog", ...POSTHOG, ...OPTIONS, clot: "graphite" });
    await settle();
    const view = h.jobs.get(jobId);
    expect(view).toMatchObject({ state: "key", keyName: "POSTHOG_GRAPHITE_KEY", instructions: expect.stringContaining("hog_function:write") });
    expect(fs.readFileSync(h.envFile, "utf8")).not.toContain("POSTHOG_GRAPHITE_KEY");
    expect(composioEntries(h)).toHaveLength(0);

    const SECRET = "phx_SUPER_SECRET_VALUE_123";
    // At the moment the entry is saved, the key it names is already in .env: loadConfig needs it.
    const real = h.config.save.bind(h.config);
    let keyThere: boolean | undefined;
    vi.spyOn(h.config, "save").mockImplementation(async (patch) => {
      keyThere = fs.readFileSync(h.envFile, "utf8").includes(`POSTHOG_GRAPHITE_KEY=${SECRET}`);
      return real(patch);
    });
    await h.jobs.putKey(jobId, SECRET);
    expect(keyThere).toBe(true);
    expect(h.jobs.get(jobId).state).toBe("active");
    expect(composioEntries(h)[0]).toMatchObject({ toolkit: "posthog", account: "graphite", clot: "graphite", apiKey: "POSTHOG_GRAPHITE_KEY", connect: { subdomain: "us" } });
    expect(JSON.stringify(composioEntries(h))).not.toContain(SECRET);

    expect(JSON.stringify(h.events)).not.toContain(SECRET);
  });

  it("refuses a value it cannot write, and keeps waiting", async () => {
    const h = makeJobs();
    const jobId = await h.jobs.configure({ toolkit: "posthog", ...POSTHOG, ...OPTIONS });
    await settle();
    await expect(h.jobs.putKey(jobId, "two\nlines")).rejects.toMatchObject({ status: 400 });
    expect(h.jobs.get(jobId).state).toBe("key");
    await expect(h.jobs.putKey("nope", "x")).rejects.toMatchObject({ status: 404 });
  });

  it("takes the key out of .env again when the entry is refused", async () => {
    const h = makeJobs({ publicUrl: false });
    const jobId = await h.jobs.configure({ toolkit: "posthog", ...POSTHOG, ...OPTIONS });
    await settle();
    await h.jobs.putKey(jobId, "phx_value");
    expect(h.jobs.get(jobId)).toMatchObject({ state: "failed", error: expect.stringContaining("public address") });
    expect(fs.readFileSync(h.envFile, "utf8")).not.toContain("POSTHOG_SHARED_KEY");
    expect(composioEntries(h)).toHaveLength(0);
  });

  it("does not ask again for the key of a tool being edited", async () => {
    const h = makeJobs();
    const first = await h.jobs.configure({ toolkit: "posthog", ...POSTHOG, ...OPTIONS });
    await settle();
    await h.jobs.putKey(first, "phx_value");
    const edit = await h.jobs.configure({ toolkit: "posthog", ...POSTHOG, ...OPTIONS, audience: "team", replaces: "posthog:shared" });
    await settle();
    expect(h.jobs.get(edit).state).toBe("active");
    expect(composioEntries(h)).toHaveLength(1);
    expect(composioEntries(h)[0]).toMatchObject({ audience: "team", apiKey: "POSTHOG_SHARED_KEY" });
  });

  it("removes the key an abandoned or expired job wrote, when nothing names it", async () => {
    const h = makeJobs();
    const jobId = await h.jobs.configure({ toolkit: "posthog", ...POSTHOG, ...OPTIONS, clot: "newclot" });
    await settle();
    // The Clot does not exist yet: the key is written, the entry is held.
    await h.jobs.putKey(jobId, "phx_value");
    expect(h.jobs.get(jobId)).toMatchObject({ state: "active", held: true });
    expect(fs.readFileSync(h.envFile, "utf8")).toContain("POSTHOG_NEWCLOT_KEY=phx_value");
    h.clock.now += ABANDON_AFTER_MS;
    await h.jobs.tick();
    expect(fs.readFileSync(h.envFile, "utf8")).not.toContain("POSTHOG_NEWCLOT_KEY");
    expect(h.jobs.get(jobId).state).toBe("failed");
  });

  it("gives up a key nobody entered in an hour", async () => {
    const h = makeJobs();
    const jobId = await h.jobs.configure({ toolkit: "posthog", ...POSTHOG, ...OPTIONS });
    await settle();
    h.clock.now += ABANDON_AFTER_MS;
    await h.jobs.tick();
    expect(h.jobs.get(jobId)).toMatchObject({ state: "failed" });
    await expect(h.jobs.putKey(jobId, "late")).rejects.toMatchObject({ status: 409 });
  });
});

describe("what was chosen", () => {
  it("is refused at once, with no job, when it names what is not there to choose", async () => {
    const h = makeJobs();
    for (const extra of [
      { triggers: [{ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", config: {} }] },
      { triggers: [{ slug: "POSTHOG_EVENT_CAPTURED", config: { project_id: "twelve", event_names: ["a"] } }] },
      { fields: { generic_api_key: "phx_value" } },
    ]) {
      await expect(h.jobs.configure({ toolkit: "posthog", ...OPTIONS, ...extra })).rejects.toMatchObject({ status: 400 });
    }
    expect(h.events).toEqual([]);
    expect(composioEntries(h)).toHaveLength(0);
  });

  it("is the whole of the entry: audience, scope, selfIsUser, the account's name, and the poll interval of polled triggers", async () => {
    const h = makeJobs();
    h.api.triggerTypes.set("slack", [{ slug: "SLACK_POLLED", type: "poll" }, { slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", type: "webhook" }]);
    await h.jobs.configure({ toolkit: "slack", ...OPTIONS, clot: "graphite", pollMinutes: 30, triggers: [{ slug: "SLACK_POLLED", config: {} }, { slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", config: {} }] });
    await settle();
    [...h.api.connections.values()][0]!.status = "active";
    await h.jobs.tick();
    expect(composioEntries(h)).toEqual([{ toolkit: "slack", account: "graphite", audience: "private", clot: "graphite", selfIsUser: false, triggers: [{ slug: "SLACK_POLLED", config: {}, pollMinutes: 30 }, { slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", config: {} }] }]);
  });

  it("can be nothing, as from the import: events off and the default fields", async () => {
    const h = makeJobs();
    const jobId = await h.jobs.configure({ toolkit: "posthog", audience: "team", selfIsUser: true, events: false, clot: "graphite" });
    await settle();
    expect(h.jobs.get(jobId).state).toBe("key");
    await h.jobs.putKey(jobId, "phx_value");
    expect(composioEntries(h)).toEqual([{ toolkit: "posthog", account: "graphite", audience: "team", clot: "graphite", selfIsUser: true, triggers: [], apiKey: "POSTHOG_GRAPHITE_KEY", connect: { subdomain: "us" } }]);
  });

  it("fails the job, naming the field, when a required one has no default", async () => {
    const h = makeJobs();
    h.api.meta.set("acme", { slug: "acme", name: "Acme", managed: [], schemes: [{ scheme: "API_KEY", required: ["token", "region"], fields: [{ name: "token", label: "Token", secret: true }, { name: "region", label: "Region", secret: false }], optional: [], creationRequired: [] }] });
    h.api.triggerTypes.set("acme", []);
    const jobId = await h.jobs.configure({ toolkit: "acme", audience: "team", selfIsUser: true, events: false });
    await settle();
    expect(h.jobs.get(jobId)).toMatchObject({ state: "failed", error: "Acme needs its Region. Set it up in Settings, Integrations.", needsOptions: true });
    expect(composioEntries(h)).toHaveLength(0);
  });

  it("is refused when the toolkit takes more than one secret", async () => {
    const h = makeJobs();
    h.api.meta.set("acme", { slug: "acme", name: "Acme", managed: [], schemes: [{ scheme: "BASIC", required: ["user", "password"], optional: [], creationRequired: [] }] });
    h.api.triggerTypes.set("acme", []);
    await expect(h.jobs.configure({ toolkit: "acme", ...OPTIONS })).rejects.toMatchObject({ status: 400, message: "Acme needs more than this dialog can ask for. Ask a Clot to set it up for you." });
  });

  it("for a toolkit that needs an OAuth app of its own, says so at once", async () => {
    const h = makeJobs();
    h.api.meta.set("custom", { slug: "custom", name: "Custom", managed: [], schemes: [{ scheme: "OAUTH2", required: [], optional: [], creationRequired: ["client_id", "client_secret"] }] });
    h.api.triggerTypes.set("custom", []);
    await expect(h.jobs.configure({ toolkit: "custom", ...OPTIONS })).rejects.toMatchObject({ status: 400, message: expect.stringContaining("app of your own") });
  });
});

describe("changes while Composio is read, and tools the dialog must not disturb", () => {
  it("does not bring back a job abandoned while its retry was reading Composio", async () => {
    const h = makeJobs();
    const jobId = await slackToOAuth(h);
    const retry = h.jobs.configure({ toolkit: "slack", ...SLACK, ...OPTIONS, jobId } as never);
    await h.jobs.abandon(jobId);
    await expect(retry).rejects.toThrow("cancelled");
    await settle();
    expect(() => h.jobs.get(jobId)).toThrow(JobError);
    expect(composioEntries(h)).toEqual([]);
  });

  it("does not let an older retry, still reading Composio, replace a newer one's settings", async () => {
    const h = makeJobs();
    const jobId = await slackToOAuth(h);
    const older = h.jobs.configure({ toolkit: "slack", ...SLACK, ...OPTIONS, audience: "team", jobId } as never);
    // Events off reads no trigger list, so this one is accepted first.
    const newer = h.jobs.configure({ toolkit: "slack", ...OPTIONS, events: false, jobId } as never);
    await expect(older).rejects.toThrow("Newer settings");
    await expect(newer).resolves.toBe(jobId);
  });

  it("does not read the trigger list when events are off", async () => {
    const h = makeJobs();
    h.api.failNext.set("toolkitTriggers", new Error("down"));
    const jobId = await h.jobs.configure({ toolkit: "slack", ...OPTIONS, events: false } as never);
    await settle();
    expect(h.jobs.get(jobId).state).toBe("oauth");
    expect(h.api.of("toolkitTriggers")).toEqual([]);
  });

  it("edits a tool with its own OAuth app without touching its sign-in", async () => {
    const h = makeJobs({ env: "APP_ID=a\nAPP_SECRET=b\n", extra: { sources: { composio: [{ toolkit: "slack", account: "shared", shared: true, audience: "team", oauthApp: { clientId: "APP_ID", clientSecret: "APP_SECRET" } }] } } });
    const jobId = await h.jobs.configure({ toolkit: "slack", ...OPTIONS, events: false, replaces: "slack:shared" } as never);
    await settle();
    expect(h.jobs.get(jobId).state).toBe("active");
    expect(h.api.of("linkManaged")).toEqual([]);
    expect(h.api.of("deleteConnection")).toEqual([]);
    expect(composioEntries(h)[0]).toMatchObject({ audience: "private", oauthApp: { clientId: "APP_ID", clientSecret: "APP_SECRET" } });
  });
});

describe("the setup of a toolkit", () => {
  it("is what the options step asks, with what the tool being edited has", async () => {
    const h = makeJobs({ env: "POSTHOG_SHARED_KEY=phx\n", extra: { sources: { composio: [{ toolkit: "posthog", account: "shared", shared: true, audience: "team", apiKey: "POSTHOG_SHARED_KEY", connect: { subdomain: "eu" }, triggers: [] }] } } });
    expect(await h.jobs.setup("posthog")).toMatchObject({ auth: "key", fields: [{ name: "subdomain", default: "us" }] });
    expect(await h.jobs.setup("posthog", "posthog:shared")).toMatchObject({ current: { fields: { subdomain: "eu" }, triggers: {} } });
    await expect(h.jobs.setup("posthog", "posthog:none")).rejects.toMatchObject({ status: 404 });
    await expect(h.jobs.setup("slack", "posthog:shared")).rejects.toMatchObject({ status: 409 });
    h.api.failNext.set("toolkitTriggers", new Error("down"));
    await expect(h.jobs.setup("slack")).rejects.toMatchObject({ status: 404 });
  });
});

describe("a Clot that does not exist yet", () => {
  it("holds the entry once the connection is ready, hands it over for the Clot, and drops it after an hour otherwise", async () => {
    const h = makeJobs();
    const jobId = await slackToOAuth(h, { clot: "Fresh" });
    [...h.api.connections.values()][0]!.status = "active";
    await h.jobs.tick();
    expect(h.jobs.get(jobId)).toMatchObject({ state: "active", held: true, clot: "Fresh" });
    expect(composioEntries(h)).toHaveLength(0);

    expect(h.jobs.claim([jobId], "graphite")).toMatchObject({ ok: false });
    const claimed = h.jobs.claim([jobId], "fresh");
    expect(claimed).toMatchObject({ ok: true, entries: [{ toolkit: "slack", account: "fresh", clot: "fresh" }] });
    h.jobs.committed([jobId]);
    expect(h.jobs.claim([jobId], "fresh")).toMatchObject({ ok: false });
    // The connection stays: the tool uses it now.
    h.clock.now += 2 * ABANDON_AFTER_MS;
    await h.jobs.tick();
    expect(h.api.of("deleteConnection")).toHaveLength(0);
  });

  it("removes the connection of a Clot that was never made", async () => {
    const h = makeJobs();
    const jobId = await slackToOAuth(h, { clot: "ghost" });
    [...h.api.connections.values()][0]!.status = "active";
    await h.jobs.tick();
    h.clock.now += ABANDON_AFTER_MS;
    await h.jobs.tick();
    expect(h.api.connections.size).toBe(0);
    expect(h.jobs.get(jobId)).toMatchObject({ state: "failed", error: "The Clot was not created in an hour." });
    expect(h.jobs.claim([jobId], "ghost")).toMatchObject({ ok: false });
  });
});

describe("reconnecting a tool", () => {
  it("deletes the old connection, shows a new link, and tells the component when it is active, without touching the configuration", async () => {
    const h = makeJobs();
    const first = await slackToOAuth(h);
    [...h.api.connections.values()][0]!.status = "active";
    await h.jobs.tick();
    expect(h.jobs.get(first).state).toBe("active");
    const save = vi.spyOn(h.config, "save");

    const jobId = await h.jobs.reconnect("slack:shared");
    await settle();
    expect(h.forgotten).toEqual(["slack:shared"]);
    expect(h.jobs.get(jobId)).toMatchObject({ state: "oauth", link: expect.stringContaining("https://") });
    [...h.api.connections.values()].at(-1)!.status = "active";
    await h.jobs.tick();
    expect(h.jobs.get(jobId).state).toBe("active");
    expect(h.reconnected).toEqual(["slack:shared"]);
    expect(save).not.toHaveBeenCalled();
    expect(composioEntries(h)).toHaveLength(1);
  });

  it("goes straight to the key field for a key tool, and the new key goes to .env", async () => {
    const h = makeJobs();
    const first = await h.jobs.configure({ toolkit: "posthog", ...POSTHOG, ...OPTIONS });
    await settle();
    await h.jobs.putKey(first, "old_value");
    const jobId = await h.jobs.reconnect("posthog:shared");
    await settle();
    expect(h.jobs.get(jobId)).toMatchObject({ state: "key", keyName: "POSTHOG_SHARED_KEY" });
    await h.jobs.putKey(jobId, "new_value");
    expect(fs.readFileSync(h.envFile, "utf8")).toContain("POSTHOG_SHARED_KEY=new_value");
    expect(h.reconnected).toEqual(["posthog:shared"]);
    expect(h.jobs.get(jobId).state).toBe("active");
  });

  it("says so for a tool that is not there", async () => {
    const h = makeJobs();
    await expect(h.jobs.reconnect("slack:none")).rejects.toMatchObject({ status: 404 });
  });

  it("a reconnect abandoned at the link removes the new connection", async () => {
    const h = makeJobs();
    await slackToOAuth(h);
    [...h.api.connections.values()][0]!.status = "active";
    await h.jobs.tick();
    const jobId = await h.jobs.reconnect("slack:shared");
    await settle();
    expect(h.api.connections.size).toBe(1);
    await h.jobs.abandon(jobId);
    expect(h.api.connections.size).toBe(0);
  });
});
