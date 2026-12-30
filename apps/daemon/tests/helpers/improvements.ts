import { FolderLocks, type MemoryFolders } from "../../src/agent/memory-folder.js";
import { Asks, type AskKind } from "../../src/asks.js";
import { improvementCards, improvementKind } from "../../src/asks/improvement.js";
import { memoryKind } from "../../src/asks/memory.js";
import { ConversationService } from "../../src/conversation/conversation.js";
import { GlobalMemory } from "../../src/global-memory.js";
import { MemoryEffects } from "../../src/improvements/memory.js";
import { Improvements, type ImprovementsDeps, type Submission } from "../../src/improvements/service.js";
import type { SetupSupport } from "../../src/improvements/setup-proposals.js";
import type { Store } from "../../src/store.js";
import { EventBus } from "../../src/ui-api/events.js";
import { FakeFolders } from "./folders.js";

export const CLOTS = ["home", "graphite", "widgets"];

/** The proposal parts of the daemon, wired as the daemon wires them, over a store and folders that outlive a "restart". */
export function harness<F extends MemoryFolders = FakeFolders>(store: Store, folders: F = new FakeFolders() as unknown as F, clock = { now: 1_000_000 }, clots: string[] = CLOTS, makeSetup?: (parts: { store: Store; folders: F; locks: FolderLocks; memory: GlobalMemory; clots: string[]; asks: Asks }) => SetupSupport, secrets: () => string[] = () => ["daemon-own-secret-value"], extra: (parts: { store: Store; asks: Asks; conv: ConversationService; service: () => Improvements }) => Partial<ImprovementsDeps> = () => ({}), kinds: AskKind<any>[] = []) {
  for (const clot of clots) {
    store.upsertClot(clot);
    if (!store.activeSession(clot)) store.createSession({ id: `s-${clot}`, clot, seed: null });
  }
  let ids = 0;
  const bus = new EventBus();
  const conv = new ConversationService({ store, bus, now: () => clock.now, newId: () => `id-${clock.now}-${(ids += 1)}` });
  const locks = new FolderLocks();
  const say = async (clot: string, text: string) => void (await conv.post(clot, text, { kind: "note" }));
  const denied = new Set<string>();
  let service!: Improvements;
  let memory!: GlobalMemory;
  const kind = improvementKind(() => service);
  const legacy = memoryKind({
    resolve: (clot, payload, answer) => memory.resolve(clot, payload, answer),
    restore: (clot, payload) => memory.restore(clot, payload),
    inForce: (payload) => memory.inForce(payload),
    moot: (clot, payload) => memory.moot(clot, payload),
    secret: (text) => memory.holdsSecret(text),
  });
  const asks = new Asks({ store, conv, now: () => clock.now, kick: () => undefined, after: () => () => undefined, emit: () => undefined, timeoutMs: () => 10 * 60_000, kinds: [kind, legacy, ...kinds] });
  memory = new GlobalMemory({ store, folders, locks, clots, say, asks: { withdraw: (id, reason) => asks.withdraw(id, reason) }, secrets, retryMs: 1, now: () => clock.now });
  const effects = new MemoryEffects({ store, folders, locks, memory, clots, denied: (clot, file) => (denied.has(`${clot}/${file}`) ? "Write(memory)" : undefined) });
  const support = makeSetup?.({ store, folders, locks, memory, clots, asks });
  service = new Improvements({ store, effects, clots, now: () => clock.now, secrets, cards: improvementCards(() => asks, kind, () => store.openAsks()), ...(support ? { setup: support } : {}), ...extra({ store, asks, conv, service: () => service }) });

  /** A message the user typed in a Clot's chat, a moment after the last one. */
  const owner = (clot: string, text: string): string => {
    clock.now += 1000;
    const id = `u-${clock.now}-${(ids += 1)}`;
    conv.addUser(clot, { id, text, at: clock.now });
    return id;
  };
  const cards = (clot?: string) => store.openAsks(clot).filter((ask) => ask.kind === "improvement");
  const view = (id: number) => asks.snapshot(store.askById(id)!)!.view;
  /** Answers a card as the user's click does. */
  const choose = (askId: number, scope: "clot" | "all" | "deny") => {
    const revision = view(askId).proposal!.revision;
    return asks.answer(askId, scope === "deny" ? { action: "deny", revision } : { action: "apply", scope, revision });
  };
  /** A proposal about the GitHub CLI, unless said otherwise. */
  const propose = async (clot: string, o: Partial<Submission> & { evidence?: string[] } = {}) => {
    const result = await service.submit(clot, {
      topic: "github-cli",
      action: "save",
      title: "Use gh for GitHub",
      description: "how to reach GitHub",
      text: "Use the authenticated `gh` CLI for GitHub operations.",
      reason: "You've corrected me twice about using the GitHub integration.",
      evidenceSummary: "Two corrections to use gh.",
      recommend: "all",
      whyScope: "This preference appears independent of the project.",
      ...o,
      evidence: o.evidence ?? [owner(clot, "Use gh for GitHub."), owner(clot, "Again, use the gh CLI, not the web.")],
    });
    await new Promise((resolve) => setImmediate(resolve));
    return result;
  };
  return { store, folders, locks, clock, bus, conv, asks, legacy, memory, effects, service, denied, owner, cards, view, choose, propose, say };
}
