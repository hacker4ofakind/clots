/**
 * Memory for the fake daemon: the real proposal, decision, delivery and global-memory code over memory folders held here, a
 * session that acts on a few phrases typed in the chat, and controls that set each scenario up (see `POST /improve/*`).
 *
 * Phrases a chat message can start a tool call with:
 *   a correction naming `gh` ("Use gh for GitHub.")   two of them propose the GitHub preference
 *   remember <topic>: <text>                           proposes a memory, recommending this Clot
 *   forget <topic>                                     proposes removing one
 *   What did you improve recently?                     says what became of each suggestion
 *   undo that                                          proposes the reverse of the latest change in place
 *   stop suggesting that                               stops suggestions about the latest proposal's topic
 *   you may suggest that again                         lifts it
 *   try publishing it again                            another try for an approved project change that was stopped
 */
import { randomUUID } from "node:crypto";
import { FolderLocks, type FolderChange, type FolderState, type MemoryFolders } from "@clots/daemon/agent/memory-folder.js";
import type { TurnRequest } from "@clots/daemon/agent/runner.js";
import type { Asks } from "@clots/daemon/asks.js";
import { improvementCards, improvementKind } from "@clots/daemon/asks/improvement.js";
import type { Clot } from "@clots/daemon/clot.js";
import type { ConversationService } from "@clots/daemon/conversation/conversation.js";
import { GlobalMemory } from "@clots/daemon/global-memory.js";
import { MemoryEffects } from "@clots/daemon/improvements/memory.js";
import { Improvements, type ImprovementsDeps } from "@clots/daemon/improvements/service.js";
import type { SetupSupport } from "@clots/daemon/improvements/setup-proposals.js";
import { memoryTools } from "@clots/daemon/improvements/tools.js";
import type { Store } from "@clots/daemon/store.js";
import type { DaemonTools, TurnContext } from "@clots/daemon/tools.js";

class Folders implements MemoryFolders {
  folders = new Map<string, FolderState>();
  /** Clots whose folder cannot be read or written, as a container that is down. */
  down = new Set<string>();
  writes: { clot: string; files: string[] }[] = [];

  async read(clot: string): Promise<FolderState> {
    if (this.down.has(clot)) throw new Error("the container is not answering");
    const folder = this.folders.get(clot);
    return { files: new Map(folder?.files), index: folder?.index ?? null };
  }

  async write(clot: string, change: FolderChange): Promise<void> {
    if (this.down.has(clot)) throw new Error("the container is not answering");
    const folder = this.folders.get(clot) ?? { files: new Map<string, string>(), index: null };
    for (const [file, text] of Object.entries(change.put)) folder.files.set(file, text);
    for (const file of change.remove) folder.files.delete(file);
    if (change.index !== undefined) folder.index = change.index;
    this.folders.set(clot, folder);
    this.writes.push({ clot, files: [...Object.keys(change.put), ...change.remove] });
  }
}

/** What a control's request may carry. */
interface ControlBody {
  clot?: string;
  text?: string;
  put?: Record<string, string>;
  remove?: string[];
  index?: string;
  file?: string;
  on?: boolean;
}

const GH = /\b(use|using)\b.*\bgh\b/i;
const GITHUB_PREFERENCE = {
  topic: "github-cli",
  action: "save" as const,
  title: "Use gh for GitHub",
  description: "how to reach GitHub",
  text: "Use the authenticated `gh` CLI for GitHub operations.",
  reason: "You've corrected me twice about using the GitHub integration. I'd like to remember this preference.",
  evidence_summary: "Two corrections to use gh.",
  recommend: "all_clots" as const,
  why_scope: "This preference appears independent of the project.",
};

export function createFakeMemory(d: { store: Store; conv: ConversationService; names: string[]; /** Ordinary turns propose nothing for the `gh` corrections: an audit is to find them. */ quiet?: () => boolean; /** The clock, where a test moves it. */ now?: () => number }) {
  const folders = new Folders();
  const locks = new FolderLocks();
  /** What each Clot's sessions were given, newest last: the context and the prompt of every turn. */
  const inputs = new Map<string, string[]>();
  let asks: Asks;
  let improvements: Improvements;
  let projects: ImprovementsDeps["projects"];
  const now = () => d.now?.() ?? Date.now();
  const say = async (clot: string, text: string) => void (await d.conv.post(clot, text, { kind: "note" }));
  const memory = new GlobalMemory({ store: d.store, folders, locks, clots: d.names, say, asks: { withdraw: (id, reason) => asks.withdraw(id, reason) }, retryMs: 50 });
  const kind = improvementKind(() => improvements);

  /** Called once the asks component exists, with the kind above among its kinds. */
  function attach(component: Asks, setup?: () => SetupSupport, extra: Partial<ImprovementsDeps> = {}): void {
    asks = component;
    improvements = new Improvements({ ...(setup ? { setup: setup() } : {}), store: d.store, effects: new MemoryEffects({ store: d.store, folders, locks, memory, clots: d.names }), clots: d.names, now, cards: improvementCards(() => asks, kind, () => d.store.openAsks()), ...extra });
    projects = extra.projects;
  }

  /** What a Clot says after a memory tool: the tool's result is for the session, never for the chat. */
  const spoken = (result: string): string => {
    if (/^(Put to the user|The reversal is with the user)/.test(result)) return "I've put it on a card for you to decide.";
    if (result.startsWith("Already with the user")) return "That one still waits for your answer on its card.";
    if (result.includes("turned this down")) return "You turned this down before, so I'll leave it unless you tell me something new.";
    if (result.includes("stop suggesting")) return "You asked me to stop suggesting that, so I'll leave it.";
    if (result.includes("already wait")) return "Several of my memory suggestions are waiting for you. Try again once one is answered.";
    if (result.startsWith("Noted: no Clot suggests")) return "Okay, no more suggestions about that part of the project until you say so.";
    if (result.startsWith("Noted: it may be suggested again")) return "Okay, I may suggest changes there again when there is something new.";
    if (result.startsWith("Noted: it is tried again")) return "Okay, I'm having it published again, under the same approval.";
    if (result.includes("not ours to undo") || result.includes("would write over")) return result.replace(/^Not proposed: /, "I can't undo that: ");
    if (result.startsWith("Noted: nothing more about")) return result.replace("Noted:", "Okay,").replace("will be suggested until the user says otherwise", "from me until you say so");
    return "I couldn't suggest that.";
  };

  /** A Clot's own account of what became of its suggestions. */
  const account = (clot: string): string => {
    const lines = d.store.improvements.recent(clot, 20).map((p) => {
      const where = p.chosen === "all" ? "every Clot" : "me only";
      const became = p.decision === "pending" ? "waiting for you" : p.decision === "denied" ? "you declined it" : p.decision === "approved" ? `${p.action === "remove" ? "removed for" : "saved for"} ${where}${p.reversedBy !== null ? ", undone since" : ""}` : "withdrawn";
      const published = p.decision === "approved" && p.project ? projects?.status(p)?.text : undefined;
      return `- ${p.text.title}: ${published ?? became}`;
    });
    return lines.length === 0 ? "I haven't suggested anything yet." : `Here's what I've suggested:\n\n${lines.join("\n")}`;
  };

  const ownerMessages = (clot: string) => d.store.conversation.fromSeq(clot, 0).filter((m) => m.kind === "user" && m.data?.composed !== true);

  /** What the scripted session does with a turn, and the words it replies with; undefined when it has nothing to do. */
  async function act(clot: string, req: TurnRequest): Promise<string | undefined> {
    const given = [req.context, req.prompt].filter((part) => part !== undefined).join("\n\n");
    inputs.set(clot, [...(inputs.get(clot) ?? []), given]);
    const tools = req.role === "main" ? req.tools : undefined;
    if (!tools?.memoryPropose) return undefined;
    const line = req.prompt.split("\n").pop()!.trim();
    const mine = ownerMessages(clot);
    const current = [...mine].reverse().find((m) => m.text.trim().endsWith(line));
    if (!current) return undefined;
    const latest = () => d.store.improvements.recent(clot, 1)[0];
    const about = /^(remember|forget) ([a-z0-9-]+)(?::\s*(.+))?$/i.exec(line);
    if (about) {
      const action = about[1]!.toLowerCase() === "forget" ? ("remove" as const) : ("save" as const);
      return spoken(await tools.memoryPropose({ topic: about[2]!.toLowerCase(), action, ...(action === "save" ? { text: about[3] ?? "" } : {}), reason: "You asked me to.", evidence: [current.id], evidence_summary: "Asked in chat.", recommend: "this_clot", why_scope: "It is about this Clot's work." }));
    }
    if (GH.test(line)) {
      if (d.quiet?.()) return "Noted.";
      const corrections = mine.filter((m) => GH.test(m.text)).map((m) => m.id);
      if (corrections.length < 2) return "Noted.";
      return spoken(await tools.memoryPropose({ ...GITHUB_PREFERENCE, evidence: corrections.slice(-10) }));
    }
    if (/what did you (improve|change)/i.test(line)) return account(clot);
    if (/^undo that/i.test(line)) {
      const applied = d.store.improvements.recent(clot, 20).find((p) => (p.project ? p.decision === "approved" && !p.project.inverse : p.effect === "applied") && p.reversedBy === null);
      return applied ? spoken(await tools.memoryUndo!({ proposal: applied.id, evidence: current.id })) : "I have nothing to undo.";
    }
    if (/\b(may|can) suggest/i.test(line) || /try (publishing|it|that) .*again/i.test(line)) {
      const p = latest();
      return p ? spoken(await tools.memoryFeedback!({ proposal: p.id, message: current.id, feedback: /suggest/i.test(line) ? "resume" : "retry" })) : "I have suggested nothing.";
    }
    if (/stop suggesting/i.test(line)) {
      const p = latest();
      return p ? spoken(await tools.memoryFeedback!({ proposal: p.id, message: current.id, feedback: "stop" })) : "I have suggested nothing.";
    }
    return undefined;
  }

  /** The dependencies a fake Clot takes for its memory. */
  const clotDeps = (name: string) => ({
    beforeTurn: (clot: string) => memory.beforeTurn(clot),
    onTurnEnd: (clot: string) => memory.afterTurn(clot),
    memoryReady: (clot: string) => memory.ready(clot),
    memory: { list: (clot: string) => memory.list(clot), undo: (id: string) => memory.undo(id) },
    makeTools: (ctx: TurnContext) => memoryTools(improvements, { ...ctx, clot: name }) as unknown as DaemonTools,
  });

  /** Clears everything memory and chat hold, for a test that starts from nothing. */
  async function reset(): Promise<void> {
    const db = (d.store as unknown as { db: { exec(sql: string): void } }).db;
    for (const ask of d.store.openAsks()) d.store.closeAsk(ask.id, ask.clot, null);
    db.exec(
      "DELETE FROM improvements; DELETE FROM improvement_revisions; DELETE FROM improvement_suppressions; DELETE FROM memory_overrides; DELETE FROM improvement_deliveries; DELETE FROM memory_commands; DELETE FROM memory_quarantine; DELETE FROM global_memories; DELETE FROM memory_changes; DELETE FROM memory_restores; DELETE FROM notes; DELETE FROM inbox; DELETE FROM messages; DELETE FROM ask_history",
    );
    folders.folders.clear();
    folders.down.clear();
    folders.writes.length = 0;
    inputs.clear();
  }

  const state = () => ({
    proposals: d.names.flatMap((clot) => d.store.improvements.recent(clot, 50)).map(({ id, revision, clot, topic, decision, effect, chosen }) => ({ id, revision, clot, topic, decision, effect, chosen })),
    cards: d.store.openAsks().filter((ask) => ask.kind === "improvement").map((ask) => ({ id: ask.id, clot: ask.clot, state: ask.state })),
    shared: Object.fromEntries(d.store.approvedMemories()),
    folders: Object.fromEntries([...folders.folders].map(([clot, folder]) => [clot, { files: Object.fromEntries(folder.files), index: folder.index }])),
    writes: folders.writes,
    updates: Object.fromEntries(d.names.map((clot) => [clot, d.store.improvements.pending(clot).map((u) => u.text)])),
    inputs: Object.fromEntries(inputs),
    pending: Object.fromEntries(d.names.map((clot) => [clot, d.store.pendingRows(clot).map((row) => row.text)])),
    suppressions: Object.fromEntries(d.names.map((clot) => [clot, d.store.improvements.suppressions(clot).map((s) => s.topic)])),
  });

  /** A message as the user types it, handled by the Clot as the send route handles one: the turn is not waited for. */
  async function type(clot: Clot, name: string, text: string): Promise<void> {
    const id = randomUUID();
    d.conv.addUser(name, { id, text, at: now() });
    void clot.onMessage({ id, text, at: new Date() }).catch((error) => console.error(`[${name}] handling a message failed:`, error));
    // Long enough for the message to be queued and its turn to start.
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  /** The `/improve/*` controls. */
  async function control(path: string, data: ControlBody, clots: Map<string, Clot>): Promise<unknown> {
    const name: string = data.clot ?? "home";
    if (path === "/improve/reset") await reset();
    else if (path === "/improve/state") return state();
    else if (path === "/improve/type") await type(clots.get(name)!, name, data.text ?? "");
    // A file in a Clot's folder, as only the daemon (or an earlier version) could put it there: { clot, put?, index? }.
    else if (path === "/improve/folder") await folders.write(name, { put: data.put ?? {}, remove: data.remove ?? [], ...(data.index === undefined ? {} : { index: data.index }) });
    // A shared memory changed by someone else, under whatever card is open: { file, text }.
    else if (path === "/improve/shared") {
      const file = data.file!;
      const text = data.text ?? null;
      d.store.inTransaction(() => {
        const old = d.store.approvedMemories().get(file) ?? null;
        d.store.applyMemoryChange(file, text, "widgets");
        memory.spread(file, old, text, "widgets");
      });
      await memory.replicate();
    } else if (path === "/improve/down") {
      if (data.on === false) folders.down.delete(name);
      else folders.down.add(name);
    } else if (path === "/improve/restart") {
      // What the daemon does at its start: finish what was caught half-way, put up missing cards, close or reopen busy asks.
      for (const clot of d.names) await improvements.reconcile(clot);
      await asks.sweep(true);
      asks.startTimers();
      await improvements.repair();
      await memory.replicate();
    } else if (path === "/improve/index") {
      // An index whose next line falls past what a session reads: many lines of letters that take two bytes each.
      await folders.write(name, { put: {}, remove: [], index: `${"- notes on the éééééééééééééééééééééééééé\n".repeat(150)}${"é".repeat(9000)}\n` });
    } else return undefined;
    return { ok: true };
  }

  return { kind, attach, act, clotDeps, control, reset, state, folders, locks, memory, service: () => improvements };
}
