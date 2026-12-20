import { describe, expect, it, vi } from "vitest";
import { sdkComposioApi } from "../src/composio/api.js";

// The real wrapper over scripted SDK responses: which instance it takes for a trigger, and what it leaves alone.
const listed: Record<string, unknown>[] = [];
const calls: string[] = [];
vi.mock("@composio/core", () => ({
  Composio: class {
    triggers = {
      listActive: async () => ({ items: listed }),
      create: async (_user: string, slug: string, o: { pollingInterval?: number }) => (calls.push(`create ${slug} ${o.pollingInterval ?? ""}`), { triggerId: "new" }),
      delete: async (id: string) => void calls.push(`delete ${id}`),
    };
  },
}));
const instance = (id: string, every?: number, config: Record<string, unknown> = {}) => ({ id, triggerName: "ACME_POLL", connectedAccountId: "c", triggerConfig: config, ...(every === undefined ? {} : { pollingInterval: every }) });

describe("the trigger taken for an entry", () => {
  it("is the one with the same settings and interval, and no other is deleted", async () => {
    listed.splice(0, listed.length, instance("five", 5), instance("sixty", 60), instance("twin", 60), instance("other", 60, { team: "x" }));
    calls.length = 0;
    const api = sdkComposioApi("key");
    expect(await api.upsertTrigger("u", "c", "ACME_POLL", {}, 60)).toBe("sixty");
    expect(calls).toEqual([]);
    expect(await api.upsertTrigger("u", "c", "ACME_POLL", {}, 15)).toBe("new");
    expect(calls).toEqual(["create ACME_POLL 15"]);
    expect((await api.listTriggers("c")).map((i) => i.pollMinutes)).toEqual([5, 60, 60, 60]);
  });
});
