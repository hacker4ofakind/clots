/**
 * A closing session for the fake daemon: the real handoff, decision window and confined tools over the fake memory, with a
 * scripted session for the audit, a card's discussion and the recap, and a clock the test moves.
 *
 * Controls (POST, JSON):
 *   /audit/scenario {"name":"MV-1"}   empties everything and sets one checklist case up (MV-1 to MV-5, MV-11)
 *   /audit/advance  {"ms":299000}     moves the daemon's clock and runs what has come due
 *   /audit/restart  {"clot":"home"}   replaces a Clot with a new one over the same store, as a daemon restart does
 *   /audit/fail-send {"count":1}      the next sends from the chat fail
 *   /audit/state    {}                each Clot's session and handoff, its queue, and what its sessions were given
 *
 * In a scenario the audit runs (ordinary turns report how full the session is), and ordinary turns propose nothing for the
 * `gh` corrections, which are the audit's to find. A comment on a card that says "shorter" replaces it with a shorter one.
 */
import { randomUUID } from "node:crypto";
import type { TurnRequest } from "@clots/daemon/agent/runner.js";
import { Inventory } from "@clots/daemon/audit/inventory.js";
import { storedFor, takeSnapshot, type AuditSupport, type ConfinedTools } from "@clots/daemon/audit/tools.js";
import type { Clot, ClotDeps } from "@clots/daemon/clot.js";
import type { Store } from "@clots/daemon/store.js";
import type { createFakeMemory } from "./fake-memory.mts";

const GH = /\b(use|using)\b.*\bgh\b/i;
const CONTEXT = { tokens: 1000, window: 200_000 };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Script {
  /** Whether sessions say how full they are, without which no audit is run. */
  audit: boolean;
  propose: "preference" | "none";
  /** The audit goes on after its card until it is stopped. */
  hold: boolean;
  failRecaps: number;
  /** A setup case's own review and discussion. */
  setup?: { audit: (tools: ConfinedTools) => Promise<void>; discuss?: (tools: ConfinedTools, id: number) => Promise<string> };
}

const PLAIN: Script = { audit: false, propose: "none", hold: false, failRecaps: 0 };

export function createFakeAudit(d: { store: Store; names: string[]; memory: ReturnType<typeof createFakeMemory>; setup?: () => Pick<AuditSupport, "inspector" | "setupReadable" | "inPlace" | "projects" | "projectReadable" | "projectStatus" | "projectUndoes"> }) {
  let skew = 0;
  let script: Script = { ...PLAIN };
  let failSends = 0;
  let timers: { at: number; run: () => void }[] = [];
  /** Which instance of each Clot is the live one: an old one is as dead as a stopped daemon's. */
  const live = new Map<string, number>();
  let make: (name: string) => Clot;
  let clots: Map<string, Clot>;
  const now = () => Date.now() + skew;

  const support: AuditSupport = {
    get inspector() {
      return d.setup?.().inspector;
    },
    get projects() {
      return d.setup?.().projects;
    },
    projectReadable: (clot, project) => d.setup!().projectReadable!(clot, project),
    projectStatus: (p) => d.setup!().projectStatus!(p),
    projectUndoes: (p) => d.setup!().projectUndoes!(p),
    setupReadable: (clot, plan) => d.setup!().setupReadable!(clot, plan),
    inPlace: (plan) => d.setup!().inPlace!(plan),
    store: d.store,
    get improvements() {
      return d.memory.service();
    },
    inventory: new Inventory({ store: d.store, folders: d.memory.folders, locks: d.memory.locks, now, readable: () => true }),
    rules: () => ({ ask: [], deny: [] }),
    snapshot: (clot) => takeSnapshot({ folders: d.memory.folders, locks: d.memory.locks, memory: d.memory.memory, userRules: () => "" }, clot),
    stored: (clot, file, text) => storedFor({ folders: d.memory.folders, locks: d.memory.locks }, clot, file, text),
  };

  /** What a Clot takes of this: the clock, the timers and the audit, all gone once a newer instance takes its place. */
  function deps(name: string, held: () => boolean): Partial<ClotDeps> {
    const instance = (live.get(name) ?? 0) + 1;
    live.set(name, instance);
    const current = () => live.get(name) === instance;
    return {
      audit: support,
      now: () => new Date(now()),
      held: () => !current() || held(),
      schedule: (ms, fn) => {
        let done = false;
        const run = () => {
          if (done || !current()) return;
          done = true;
          fn();
        };
        timers.push({ at: now() + ms, run });
        setTimeout(run, ms).unref();
      },
    };
  }

  function attach(o: { clots: Map<string, Clot>; make: (name: string) => Clot }): void {
    clots = o.clots;
    make = o.make;
  }

  async function restart(name: string): Promise<void> {
    const clot = make(name);
    clots.set(name, clot);
    void clot.init().catch((error) => console.error(`[${name}] restarting failed:`, error));
    await wait(100);
  }

  function advance(ms: number): void {
    skew += ms;
    const due = timers.filter((t) => t.at <= now());
    timers = timers.filter((t) => t.at > now());
    for (const timer of due) timer.run();
  }

  /** The ordinary recap of the fake: it names only what was not saved. */
  const recapOf = (prompt: string): string => {
    const open = [...prompt.matchAll(/^- #\d+ “(.+?)”: (?!saved)(?!removed)(\w+)/gm)].map((match) => `- ${match[1]} (not in force)`);
    return ["Goal: carry on where we left off.", ...(open.length === 0 ? ["Nothing is waiting."] : ["Still open:", ...open])].join("\n");
  };

  async function discussion(tools: ConfinedTools, req: TurnRequest): Promise<string> {
    const id = Number(/(?:memory|setup) proposal #(\d+)/.exec(req.context ?? "")?.[1]);
    const p = d.store.improvements.latest(id)!;
    if ((p.plans.length > 0 || p.project) && script.setup?.discuss) return script.setup.discuss(tools, id);
    if (!/short/i.test(req.prompt)) return "I'd keep it: it saves you saying it again.";
    await tools.memoryRevise({
      proposal: id,
      action: "save",
      title: p.text.title,
      text: p.topic === "github-cli" ? "Use `gh`." : "Use tabs.",
      reason: "You asked for shorter wording.",
      evidence_summary: "Asked in chat.",
      recommend: p.recommended === "all" ? "all_clots" : "this_clot",
      why_scope: p.text.recommendedWhy,
    });
    return "Here is a shorter wording, on a new card.";
  }

  async function audit(clot: string, tools: ConfinedTools, stopped: () => boolean): Promise<string> {
    await script.setup?.audit(tools);
    if (script.propose === "preference") {
      const evidence = d.store.conversation
        .fromSeq(clot, 0)
        .filter((m) => m.kind === "user" && GH.test(m.text))
        .map((m) => m.id);
      if (evidence.length >= 2) {
        await tools.memoryPropose!({
          topic: "github-cli",
          action: "save",
          title: "Use gh for GitHub",
          description: "how to reach GitHub",
          text: "Use the authenticated `gh` CLI for GitHub operations.",
          reason: "You've corrected me twice about using the GitHub integration. I'd like to remember this preference.",
          evidence: evidence.slice(-10),
          evidence_summary: "Two corrections to use gh.",
          recommend: "all_clots",
          why_scope: "This preference appears independent of the project.",
        });
      }
    }
    while (script.hold && !stopped()) await wait(40);
    return "done";
  }

  /** What the scripted session does with a confined turn; undefined for any other. */
  async function act(clot: string, req: TurnRequest, stopped: () => boolean): Promise<{ text: string; ok: boolean } | undefined> {
    if (req.role !== "main" || !req.confined) return undefined;
    const tools = req.confined.tools;
    if (!tools) {
      if (script.failRecaps > 0) {
        script.failRecaps -= 1;
        return { text: "", ok: false };
      }
      return { text: recapOf(req.prompt), ok: true };
    }
    const text = tools.memoryFeedback ? await discussion(tools, req) : await audit(clot, tools, stopped);
    return { text, ok: !stopped() };
  }

  /** Every Clot stopped and made new over empty records, with a fresh session and no script. */
  async function reset(empty: () => Promise<unknown>): Promise<void> {
    script = { ...PLAIN };
    failSends = 0;
    for (const name of d.names) {
      await clots.get(name)?.stopTurn();
      live.set(name, (live.get(name) ?? 0) + 1);
    }
    await wait(150);
    timers = [];
    await empty();
    const db = (d.store as unknown as { db: { exec(sql: string): void } }).db;
    db.exec("DELETE FROM session_handoffs; DELETE FROM audit_cycles; DELETE FROM audit_manifest; DELETE FROM audit_reviews; DELETE FROM audit_encounters");
    for (const name of d.names) {
      d.store.createSession({ id: randomUUID(), clot: name, seed: null });
      d.store.setPausedUntil(name, null);
      await restart(name);
    }
  }

  async function scenario(name: string, empty: () => Promise<unknown>): Promise<boolean> {
    if (!["MV-1", "MV-2", "MV-3", "MV-4", "MV-5", "MV-11"].includes(name)) return false;
    await reset(empty);
    script = { audit: true, propose: name === "MV-4" ? "none" : "preference", hold: name === "MV-5", failRecaps: name === "MV-5" ? 1 : 0 };
    const type = async (text: string) => {
      await d.memory.control("/improve/type", { clot: "home", text }, clots);
      for (let i = 0; i < 100 && (clots.get("home")!.isBusy() || d.store.pendingRows("home").length > 0); i += 1) await wait(50);
      await wait(100);
    };
    if (name === "MV-2" || name === "MV-4" || name === "MV-11") await type("remember tabs: Prefers tabs for indentation.");
    if (name === "MV-4") {
      // The card is carried over from a session before this one.
      d.store.createSession({ id: randomUUID(), clot: "home", seed: null });
      await type("hello");
      return true;
    }
    await type("Use gh for GitHub.");
    await type("Again, use the gh CLI, not the web.");
    if (name === "MV-11") for (let i = 1; i <= 8; i += 1) await type(`Note ${i}: nothing to do, only filling the chat.`);
    return true;
  }

  const state = () => ({
    now: now(),
    clots: Object.fromEntries(
      d.names.map((clot) => {
        const session = d.store.activeSession(clot)!;
        return [clot, { session: session.id, handoff: d.store.audit.current(clot) ?? null, pending: d.store.pendingRows(clot).map((row) => row.text) }];
      }),
    ),
  });

  async function control(path: string, data: { name?: string; ms?: number; clot?: string; count?: number }, empty: () => Promise<unknown>): Promise<unknown> {
    if (path === "/audit/scenario") return (await scenario(data.name ?? "", empty)) ? { ok: true } : { error: "no such scenario" };
    if (path === "/audit/advance") advance(data.ms ?? 0);
    else if (path === "/audit/restart") await restart(data.clot ?? "home");
    else if (path === "/audit/fail-send") failSends = data.count ?? 1;
    else if (path === "/audit/state") return state();
    else return undefined;
    return { ok: true };
  }

  return {
    deps,
    now,
    /** Moves the clock and runs what has come due, for the other parts that go by it. */
    advance,
    /** A timer on that clock; returns its cancel. */
    after(ms: number, fn: () => void): () => void {
      let done = false;
      const run = () => {
        if (done) return;
        done = true;
        fn();
      };
      timers.push({ at: now() + ms, run });
      setTimeout(run, ms).unref();
      return () => void (done = true);
    },
    attach,
    act,
    /** Empties everything and makes every Clot anew, then lets `empty` clear the rest. */
    fresh: reset,
    /** The closing session from now on runs the review of a setup case. */
    async script(setup: NonNullable<Script["setup"]>) {
      script = { ...PLAIN, audit: true, setup };
    },
    control,
    reset,
    state,
    quiet: () => script.audit,
    context: () => (script.audit ? CONTEXT : undefined),
    /** Whether this send is to fail. */
    failSend: () => failSends > 0 && (failSends -= 1) >= 0,
  };
}
