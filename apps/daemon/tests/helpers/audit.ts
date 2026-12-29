import type { SetupEntry } from "../../src/audit/inventory.js";
import type { AuditSupport } from "../../src/audit/tools.js";
import { vi } from "vitest";
import type { AgentRunner, RewindResult, TurnHandle, TurnRequest, TurnResult } from "../../src/agent/runner.js";
import { Inventory } from "../../src/audit/inventory.js";
import { memoryPath, permitted, storedFor, takeSnapshot } from "../../src/audit/tools.js";
import { Clot, type ClotDeps, type UserMessage } from "../../src/clot.js";
import type { ResolvedRules } from "../../src/permissions/rules.js";
import type { ClotEvent } from "../../src/events/types.js";
import { Store } from "../../src/store.js";
import { asRead } from "./as-read.js";
import { FakeConversation } from "./conversation.js";
import { FakeFolders } from "./folders.js";
import { harness } from "./improvements.js";

export interface Step {
  say?: string[];
  contextPercent?: number;
  context?: { tokens: number; window: number };
  ok?: boolean;
  limit?: { resetsAt: number };
  cost?: number;
  /** The turn ends only when `release` is called, or it is stopped. */
  hold?: boolean;
  act?: (req: TurnRequest) => Promise<void> | void;
}

export class FakeRunner implements AgentRunner {
  calls: TurnRequest[] = [];
  made: TurnRequest[] = [];
  script: Step[] = [];
  release?: () => void;
  stops = 0;
  /** What a rewind cuts: "empty" takes the session back to its start. */
  cuts: "some" | "empty" = "some";

  async rewindSession(sessionId: string): Promise<RewindResult> {
    return { sessionId, cut: true, ...(this.cuts === "empty" ? { empty: true } : {}) };
  }

  startTurn(req: TurnRequest): TurnHandle {
    this.made.push(req);
    this.calls.push(asRead(req));
    const step = this.script.shift() ?? {};
    let stopped = false;
    let release: (() => void) | undefined;
    const done = (async (): Promise<TurnResult> => {
      for (const line of step.say ?? ["ok"]) req.onText(line);
      if (step.act) await step.act(req);
      if (step.hold && !stopped) await new Promise<void>((resolve) => (this.release = release = resolve));
      return {
        sessionId: req.resume ?? req.newSessionId ?? "",
        contextPercent: step.contextPercent ?? 10,
        context: step.context ?? { tokens: 1000, window: 200_000 },
        ok: stopped ? false : (step.ok ?? true),
        limit: step.limit,
        responded: true,
        ...(step.cost === undefined ? {} : { totalCostUsd: step.cost }),
      };
    })();
    return {
      push: () => false,
      stop: () => {
        stopped = true;
        this.stops += 1;
        release?.();
      },
      done,
    };
  }
}

/** A Clot over a real store, with a scripted runner, a clock and timers the test moves. `restart` builds it again over the same store. */
export function clotHarness(o: { store?: Store; deps?: () => Partial<ClotDeps>; rolloverPercent?: number; clock?: { now: number }; counters?: { ids: number; seq: number } } = {}) {
  const store = o.store ?? new Store(":memory:");
  const conv = new FakeConversation();
  const runner = new FakeRunner();
  // A process opened again over the same store goes on by the same clock.
  const clock = o.clock ?? { now: Date.parse("2026-12-16T12:00:00Z") };
  const timers: { at: number; fn: () => void; done: boolean }[] = [];
  // A process opened again goes on counting too, so that no ID is used twice.
  const counters = o.counters ?? { ids: 0, seq: 0 };

  const build = (extra: Partial<ClotDeps> = {}): Clot =>
    new Clot({
      name: "graphite",
      store,
      conv,
      runner,
      timeZone: "UTC",
      rolloverPercent: o.rolloverPercent ?? 65,
      now: () => new Date(clock.now),
      newId: () => `sess-${(counters.ids += 1)}`,
      schedule: (ms, fn) => void timers.push({ at: clock.now + ms, fn, done: false }),
      ...o.deps?.(),
      ...extra,
    });

  /** Moves the clock and runs every timer that has come due. */
  const advance = (ms: number): void => {
    clock.now += ms;
    for (const timer of timers) {
      if (!timer.done && timer.at <= clock.now) {
        timer.done = true;
        timer.fn();
      }
    }
  };

  const msg = (text: string, overrides: Partial<UserMessage> = {}): UserMessage => {
    counters.seq += 1;
    return { id: `m${counters.seq}`, text, at: new Date(clock.now), ...overrides };
  };

  const event = (id: string, overrides: Partial<ClotEvent> = {}): ClotEvent => {
    const e: ClotEvent = { id, source: "github", kind: "issue_opened", account: "github", place: "octo/widgets", actor: "someone", title: id, body: "", url: "https://github.com/octo/widgets/issues/7", ref: "7", subject: id, automated: false, outsider: false, receivedAt: clock.now, ...overrides };
    store.insertEvent(e);
    return e;
  };

  /** The prompt of each turn, in a word: what it was for. */
  const kinds = () => runner.calls.map((c) => (/Write a recap/.test(c.prompt) ? "recap" : c.role === "main" && c.confined ? "audit" : "turn"));

  const settled = async (check: () => void) => vi.waitFor(check, { timeout: 2000, interval: 5 });

  return { store, conv, runner, clock, timers, counters, build, advance, msg, event, kinds, settled };
}

/** A Clot that audits: the real proposals, asks and memory code over folders held here, with a scripted session. */
export function auditHarness(
  o: Parameters<typeof clotHarness>[0] & {
    usageRollover?: ClotDeps["usageRollover"];
    folders?: FakeFolders;
    /** What makes setup changes, and what a review is given of them. */
    setup?: Parameters<typeof harness<FakeFolders>>[4];
    review?: () => Partial<AuditSupport>;
    reviewEntries?: (clot: string) => SetupEntry[];
    /** Project changes, over a scripted GitHub. */
    project?: { extra: Parameters<typeof harness<FakeFolders>>[6]; kinds: Parameters<typeof harness<FakeFolders>>[7]; secrets: () => string[]; whole: (clot: string, path: string, revision: string) => boolean };
  } = {},
) {
  const store = o.store ?? new Store(":memory:");
  let memory!: ReturnType<typeof harness<FakeFolders>>;
  let inventory!: Inventory;
  const rules: ResolvedRules = { deny: [], ask: [] };
  const h = clotHarness({
    ...o,
    store,
    deps: () => ({
      audit: {
        ...o.review?.(),
        store,
        improvements: memory.service,
        inventory,
        rules: () => rules,
        snapshot: (clot) => takeSnapshot({ folders: memory.folders, locks: memory.locks, memory: memory.memory, userRules: () => "" }, clot),
        stored: (clot, file, text) => storedFor({ folders: memory.folders, locks: memory.locks }, clot, file, text),
      },
      ...(o.usageRollover ? { usageRollover: o.usageRollover } : {}),
      ...o.deps?.(),
    }),
  });
  memory = harness(store, o.folders ?? new FakeFolders(), h.clock, ["graphite", "widgets"], o.setup, o.project?.secrets, o.project?.extra, o.project?.kinds);
  inventory = new Inventory({ store, folders: memory.folders, locks: memory.locks, now: () => h.clock.now, readable: (_clot, file) => permitted(rules, memoryPath(file)), ...(o.reviewEntries ? { setup: o.reviewEntries } : {}), ...(o.project ? { projectWhole: o.project.whole } : {}) });
  h.conv.onSetData = (id, data) => store.conversation.setData(id, data);
  /** A message the owner typed earlier, as evidence. */
  const owner = (text: string): string => memory.owner("graphite", text);
  return { ...h, ...{ folders: memory.folders, inventory, memory, rules, owner } };
}

export type AuditHarness = ReturnType<typeof auditHarness>;
