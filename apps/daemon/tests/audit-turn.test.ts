import { beforeEach, describe, expect, it } from "vitest";
import type { MainTurnRequest, TurnRequest } from "../src/agent/runner.js";
import { Inventory } from "../src/audit/inventory.js";
import { permitted, type ConfinedDeps } from "../src/audit/tools.js";
import { Store } from "../src/store.js";
import type { Clot, ClotDeps } from "../src/clot.js";
import { auditHarness, type AuditHarness } from "./helpers/audit.js";

const NOTE = "Before we roll over, I'm going to see what we can improve in your setup. I'll ask you before changing anything.";
const CLOSE_NOTE = "Before we close, I'm going to see what we can improve in your setup. I'll ask you before changing anything.";

let h: AuditHarness;
let clot: Clot;

const confined = (req: TurnRequest) => (req as MainTurnRequest).confined!;
const notes = () => h.conv.posts.filter((p) => p.kind === "note").map((p) => p.text);
/** What the Clot says in its own voice: the audit's note is one of its messages, not a notice. */
const said = () => h.conv.posts.filter((p) => p.kind === "clot").map((p) => p.text);
const active = () => h.store.activeSession("graphite")!;
const audits = () => h.runner.calls.filter((c) => (c as MainTurnRequest).confined?.tools);
const audit = () => audits()[0] as MainTurnRequest;
const finished = () => h.store.audit.get("s-graphite")!;

async function started(o: Parameters<typeof auditHarness>[0] = {}) {
  h = auditHarness(o);
  clot = h.build();
  await clot.init();
  await clot.onMessage(h.msg("do the thing"));
}

beforeEach(() => started());

describe("one audit before the recap", () => {
  it("posts the note, resumes the same session once under confinement, then writes a confined recap and replaces it", async () => {
    h.store.upsertClot("graphite");
    h.folders.put("graphite", "a.md", "a");
    h.runner.script = [{ say: ["done"] }, { say: ["RECAP"] }];
    await clot.onMessage(h.msg("/close"));
    await h.settled(() => expect(active().seed).toBe("RECAP"));

    expect(h.kinds()).toEqual(["turn", "audit", "recap"]);
    expect(audit()).toMatchObject({ resume: "s-graphite", effort: "low" });
    expect(audit().typed).toBeFalsy();
    expect(audit().prompt).toContain("The user has been told");
    expect(audit().prompt).toContain("item ");
    expect(audit().prompt).toContain("a.md");
    expect(audit().roster).toBe(h.runner.calls[0] && (h.runner.calls[0] as MainTurnRequest).roster);
    expect(confined(h.runner.calls[2]!)).toEqual({});
    expect(said()).toContain(CLOSE_NOTE);
    expect(notes()).not.toContain(CLOSE_NOTE);
    expect(h.conv.posts.findIndex((p) => p.text === CLOSE_NOTE)).toBeLessThan(h.conv.posts.findIndex((p) => p.text === "Closing this session at your request. Writing a recap..."));
    // What the audit wrote is its own: nothing of it reaches the chat.
    expect(h.conv.texts()).not.toContain("done");
    expect(finished()).toMatchObject({ audit: "completed", phase: "complete" });
    // What it did not say it reviewed is free for the next audit.
    expect(h.inventory.cycle("graphite")?.completedAt).toBeNull();
  });

  it("says it rolls over when the context filled up, and tells the audit what the owner said", async () => {
    h.runner.script = [{ contextPercent: 80 }, {}, { say: ["RECAP"] }];
    const id = h.owner("Use gh for GitHub.");
    await clot.onMessage(h.msg("fill it"));
    await h.settled(() => expect(active().seed).toBe("RECAP"));
    expect(said()).toContain(NOTE);
    expect(audit().prompt).toContain(id);
  });

  it("is not run for a usage rollover, which claims nothing", async () => {
    let window: number | undefined;
    await started({ usageRollover: () => window });
    h.folders.put("graphite", "a.md", "a");
    window = h.clock.now + 3_600_000;
    h.runner.script = [{ say: ["RECAP"] }];
    clot.kick();
    await h.settled(() => expect(active().seed).toBe("RECAP"));
    expect(audits()).toEqual([]);
    expect(h.inventory.cycle("graphite")).toBeUndefined();
    expect(confined(h.runner.calls.at(-1)!)).toBeUndefined();
  });

  it("yields to the recap when there is no measurement or no room, without a note", async () => {
    for (const context of [undefined, { tokens: 199_000, window: 200_000 }]) {
      await started();
      h.runner.script = [{ say: ["RECAP"] }];
      h.store.setContext(active().id, context);
      await clot.onMessage(h.msg("/close"));
      await h.settled(() => expect(active().seed).toBe("RECAP"));
      expect(audits()).toEqual([]);
      expect(said()).not.toContain(CLOSE_NOTE);
      expect(finished().audit).toBe("budget");
    }
  });

  it("books what the audit cost even when it failed, and recaps all the same", async () => {
    const booked: (number | undefined)[] = [];
    await started({ deps: () => ({ spend: { book: async (a) => void booked.push(a.total), report: async () => "" } }) });
    h.runner.script = [{ ok: false, say: [], cost: 0.25 }, { say: ["RECAP"] }];
    await clot.onMessage(h.msg("/close"));
    await h.settled(() => expect(active().seed).toBe("RECAP"));
    expect(finished().audit).toBe("failed");
    expect(booked).toContain(0.25);
  });

  it("stops an audit after 90 seconds, and the owner's stop ends it at once, both keeping the recap", async () => {
    for (const how of ["timeout", "stop"] as const) {
      await started();
      h.runner.script = [{ hold: true, say: [] }, { say: ["RECAP"] }];
      const closing = clot.onMessage(h.msg("/close"));
      await h.settled(() => expect(h.runner.release).toBeDefined());
      if (how === "timeout") h.advance(90_000);
      else await clot.stopTurn();
      await closing;
      await h.settled(() => expect(active().seed).toBe("RECAP"));
      expect(finished().audit).toBe(how === "timeout" ? "failed" : "interrupted");
      expect(notes().includes("Stopped.")).toBe(how === "stop");
    }
  });

  it("refuses the tools of a stopped audit", async () => {
    let late: (() => Promise<string>) | undefined;
    h.runner.script = [{ hold: true, say: [], act: (req) => void (late = () => confined(req).tools!.memoryHistory()) }, { say: ["RECAP"] }];
    const closing = clot.onMessage(h.msg("/close"));
    await h.settled(() => expect(h.runner.release).toBeDefined());
    expect(await late!()).not.toBe("Refused: this review has ended.");
    await clot.stopTurn();
    expect(await late!()).toBe("Refused: this review has ended.");
    await closing;
  });

  it("waits out a usage limit before the recap, and never audits twice", async () => {
    const resetsAt = Math.floor(h.clock.now / 1000) + 3600;
    h.runner.script = [{ ok: false, say: [], limit: { resetsAt } }];
    await clot.onMessage(h.msg("/close"));
    expect(h.store.getClot("graphite")!.pausedUntil).toBe(resetsAt);
    expect(finished()).toMatchObject({ audit: "limited", phase: "waiting" });
    h.runner.script = [{ say: ["RECAP"] }];
    h.advance(3_600_000);
    await h.settled(() => expect(active().seed).toBe("RECAP"));
    expect(h.kinds()).toEqual(["turn", "audit", "recap"]);
  });

  it("an audit a restart caught is spent: its claims are free and the recap goes on", async () => {
    h.folders.put("graphite", "a.md", "a");
    let tools: (() => Promise<string>) | undefined;
    h.runner.script = [{ hold: true, say: [], act: (req) => void (tools = () => confined(req).tools!.memoryHistory()) }];
    void clot.onMessage(h.msg("/close"));
    await h.settled(() => expect(h.runner.release).toBeDefined());

    h.runner.script = [{ say: ["RECAP"] }];
    const restarted = h.build();
    await restarted.init();
    await h.settled(() => expect(active().seed).toBe("RECAP"));
    expect(audits()).toHaveLength(1);
    expect(finished().audit).toBe("interrupted");
    expect(await tools!()).toBe("Refused: this review has ended.");
    expect((await h.inventory.claim({ ...finished(), sessionId: "other" }, 6)).map((c) => c.file)).toEqual(["a.md"]);
  });
});
