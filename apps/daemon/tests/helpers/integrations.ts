import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IntegrationStatus } from "@clots/ui-api-schemas";
import { ConfigStore } from "../../src/config-store.js";
import { IntegrationJobs } from "../../src/integrations/jobs.js";
import { LiveEnv } from "../../src/live-env.js";
import { FakeComposioApi } from "../fake-composio.js";

export const COMPOSIO_KEY = "composio-test-key";

/** A configuration with the Clot `graphite`, on a temp folder, and an .env that holds what loading needs. */
export function makeConfigStore(o: { publicUrl?: boolean; extra?: Record<string, unknown>; env?: string } = {}): { config: ConfigStore; dir: string; envFile: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-integrations-"));
  const file = path.join(dir, "clots.config.json");
  const envFile = path.join(dir, ".env");
  fs.writeFileSync(envFile, `CLAUDE_CODE_OAUTH_TOKEN=c\nCLOT_GITHUB_TOKEN=ghp_secret123\nGITHUB_WEBHOOK_SECRET=w\nCOMPOSIO_API_KEY=${COMPOSIO_KEY}\n${o.env ?? ""}`);
  fs.writeFileSync(
    file,
    JSON.stringify({ timeZone: "UTC", image: "i", ui: { owner: "me" }, ...(o.publicUrl === false ? {} : { publicUrl: "https://box.example.ts.net" }), clots: [{ name: "graphite", repoUrl: "https://github.com/o/r.git" }], ...o.extra }),
  );
  return { config: new ConfigStore({ file, envFile, env: new LiveEnv(envFile, {}) }), dir, envFile, file };
}

/** Everything a jobs test needs: the jobs over a real config store and the fake Composio, and a fake clock. */
export function makeJobs(o: { publicUrl?: boolean; extra?: Record<string, unknown>; env?: string } = {}) {
  const made = makeConfigStore(o);
  const api = new FakeComposioApi();
  const clock = { now: Date.UTC(2026, 10, 24, 9, 0, 0) };
  const events: IntegrationStatus[] = [];
  const reconnected: string[] = [];
  const forgotten: string[] = [];
  let n = 0;
  const jobs = new IntegrationJobs({
    config: made.config,
    api,
    emit: (_type, data) => void events.push(data),
    now: () => clock.now,
    newId: () => `job-${++n}`,
    reconnected: async (id) => void reconnected.push(id),
    // What the component does: the tool's old connection is deleted at Composio.
    forget: async (id) => {
      forgotten.push(id);
      for (const [cid, connection] of [...api.connections]) if (connection.user === id) api.connections.delete(cid);
      return undefined;
    },
    log: () => undefined,
  });
  return { ...made, api, clock, events, reconnected, forgotten, jobs };
}

/** Lets what a call started in the background settle. */
export async function settle(times = 30): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** What the dialog sends for Slack (a sign-in) and for PostHog (a key), besides the options. */
export const SLACK = { triggers: [{ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", config: {} }] };
export const POSTHOG = { fields: { subdomain: "us" }, triggers: [{ slug: "POSTHOG_EVENT_CAPTURED", config: { project_id: 1, event_names: ["signup"] } }] };

export const OPTIONS = { audience: "private" as const, selfIsUser: false, events: true };
