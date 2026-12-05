import { canonicalTimeZone, type AddressState, type MessageView, type OnboardingAnswer, type OnboardingKeyName, type OnboardingStatus, type SetupCard, type SetupWidgetData, type Use } from "@clots/ui-api-schemas";
import type { ClaudeAccounts } from "../agent/claude-account.js";
import { createChecker } from "../claritee/check.js";
import { inlineLint } from "../claritee/lint-pool.js";
import { postedRows } from "../claritee/lint-turn.js";
import { slugOf } from "../clot-name.js";
import type { ConfigStore } from "../config-store.js";
import { toView, type ConversationService } from "../conversation/conversation.js";
import type { BlockRow } from "../conversation/store.js";
import { repoName } from "../github-api.js";
import type { LiveEnv } from "../live-env.js";
import type { PublicAddress } from "../public-address.js";
import type { Store } from "../store.js";
import type { ClotCreator } from "./create.js";
import { checkGithubToken } from "./github-token.js";
import { holdNote, releasedNotes } from "./holds.js";
import { OnboardingKeys, type ComposioSetup, type PendingRestart } from "./keys.js";
import { answer, bubbleOf, buildCard, cardFor, doneText, NOT_SIGNED_IN, projectSignInCard, signInOutcome, SKIP_LINE, STALE, start, summaryNote, type Answers, type Post, type ProjectBuild, type ScriptAnswer, type ScriptResult, type TokenFound } from "./script.js";
import { doneRecord, isDone, newSnapshot, readSnapshot, writeDone, writeSnapshot, type Snapshot } from "./snapshot.js";

/**
 * The scripted onboarding chat as the daemon runs it: `script.ts` decides what to say and where to go, and this keeps the snapshot,
 * posts the messages, takes the answers and ends it. Everything that changes the chat runs one at a time, and every change is written
 * with the messages it causes in one transaction.
 */
export interface OnboardingDeps {
  store: Store;
  conv: Pick<ConversationService, "put" | "setData" | "putUser" | "widgetSubmitted">;
  config: Pick<ConfigStore, "current" | "save" | "setOnboardingKey">;
  /** The server's public address, asked for when a project Clot needs it and none is found. */
  address: Pick<PublicAddress, "find" | "set">;
  liveEnv: Pick<LiveEnv, "get">;
  creator: Pick<ClotCreator, "create" | "isBuilding">;
  accounts: Pick<ClaudeAccounts, "account">;
  /** The names of the Clots, in the rail's order. */
  clots: () => string[];
  /** Whether a Clot's container is up and it takes turns. */
  isUp: (clot: string) => boolean;
  kick: (clot: string) => void;
  /** Tells the UI where onboarding stands. */
  emit: (status: OnboardingStatus) => void;
  composio: ComposioSetup;
  onGithubToken: (login: string) => void;
  fetchFn?: typeof fetch;
  log?: (text: string) => void;
}

export type Refusal = { ok: false; status: 400 | 409; error: string; unreached?: true } | { ok: false; status: 400; errors: Record<string, string> };
export type ChatResult = { ok: true } | Refusal;
export type WidgetResult = { ok: true; message: MessageView; duplicate?: true } | Refusal;
export type KeyResult = { ok: true; login?: string; restart?: "auto" | "manual" } | { ok: false; status: 400 | 409; error: string };

const NO_INBOX = "No inbox is connected yet.";

const stale = (): { ok: false; status: 409; error: string } => ({ ok: false, status: 409, error: STALE });
const refused = (result: Extract<ScriptResult, { ok: false }>): Refusal => ({ ok: false, status: result.reason === "stale" ? 409 : 400, error: result.error });

/** Card IDs are made from the step and the posting, so a post that is made again after a stop is stored once. */
const cardId = (step: string, gen: number) => `onboarding:${step}:${gen}`;
const buildCardId = (clot: string) => `onboarding:project-build:${slugOf(clot)}`;
const signInCardId = (clot: string) => `onboarding:project-sign-in:${slugOf(clot)}`;

/** Collects what to tell the UI once a transaction has committed. */
type Later = (() => void)[];

export class OnboardingChat {
  private readonly keys: OnboardingKeys;
  private readonly checkWidgets = createChecker(inlineLint);
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private d: OnboardingDeps) {
    this.keys = new OnboardingKeys({
      config: d.config,
      liveEnv: d.liveEnv,
      composio: d.composio,
      building: () => d.clots().find((name) => d.creator.isBuilding(name)),
      onGithubToken: d.onGithubToken,
      ...(d.fetchFn ? { fetchFn: d.fetchFn } : {}),
      ...(d.log ? { log: d.log } : {}),
    });
  }

  // ---------------------------------------------------------------- state

  /**
   * Whether onboarding runs, decided from the store alone and before anything can reach the first Clot: it begins only on an
   * install where no chat has a message, and never again once that was found not to be so.
   */
  decide(): void {
    const { store } = this.d;
    if (isDone(store)) return;
    const names = this.d.clots();
    const current = readSnapshot(store);
    if (current !== undefined) {
      // The Clot that was setting the user up is gone from the configuration: there is nobody left to talk.
      if (!names.includes(current.clot)) writeDone(store, { project: current.answers.project });
      return;
    }
    if (isDone(store)) return;
    const first = names[0];
    if (first === undefined || store.conversation.hasAny()) return writeDone(store);
    const { state } = start(first);
    writeSnapshot(store, newSnapshot({ clot: first, step: state.step, gen: 1, card: cardId(state.step, 1), answers: state.answers }));
  }

  running(clot?: string): boolean {
    const snapshot = readSnapshot(this.d.store);
    return snapshot !== undefined && (clot === undefined || snapshot.clot === clot);
  }

  status(): OnboardingStatus {
    const snapshot = readSnapshot(this.d.store);
    const composio = this.d.composio.key !== undefined;
    if (snapshot === undefined) return { running: false, composio };
    const restart = this.keys.pendingRestart()?.restart;
    const project = snapshot.answers.project?.name;
    // The import's card is held back while it waits for the project Clot's sign-in: there is no card to name yet.
    const card = snapshot.step === "import" && !this.posted(snapshot.card) ? undefined : snapshot.card;
    return { running: true, clot: snapshot.clot, step: snapshot.step, ...(card === undefined ? {} : { card }), composio, ...(restart === undefined ? {} : { restart }), ...(project === undefined ? {} : { project }) };
  }

  holdNote(clot: string, text: string): boolean {
    return holdNote(this.d.store, clot, text);
  }

  /** What an import brought over, from its own record. After the end its note in chat is all there is. */
  imported(importId: string, summary: string): void {
    this.record({ imported: { importId, summary } });
  }

  // ---------------------------------------------------------------- what changes it

  /** Once the onboarding Clot runs: posts its first card, or posts the card it was at again after a restart. */
  start(): Promise<void> {
    return this.serial(async () => {
      const snapshot = readSnapshot(this.d.store);
      if (snapshot === undefined) return;
      // The address may have come since the card was posted: a restart is often how Funnel gets turned on.
      const address = snapshot.step === "address" ? await this.d.address.find() : undefined;
      if (address?.url !== undefined) await this.advance(snapshot, { step: "address", address });
      // Stopped right after the project Clot was made: it is not asked for again.
      else if (snapshot.step === "project" && snapshot.answers.project !== undefined) await this.advance(snapshot, { step: "project", ...snapshot.answers.project, composio: this.composioMissing() });
      // This start is the restart that wired the key.
      else if (snapshot.step === "composio" && !this.composioMissing()) await this.advance(snapshot, { step: "composio" });
      // A card still held back goes out only once nothing holds it.
      else if (snapshot.step === "import" && !this.posted(snapshot.card)) await this.postImport();
      else await this.repost(snapshot);
      this.changed();
      const project = readSnapshot(this.d.store)?.answers.project;
      if (project !== undefined && this.d.isUp(project.name)) await this.projectReady(project.name);
    });
  }

  /** A Clot's container is up. For the project Clot: its build card is done, and while onboarding runs it gets its sign-in card. */
  onClotReady(clot: string): Promise<void> {
    return this.serial(() => this.projectReady(clot));
  }

  /**
   * The project Clot's build failed, or the Clot was removed: no sign-in card will come, so the import stops waiting for it.
   * Nothing to await, on purpose: it is called from a change of the configuration, which an answer under way may be saving, and
   * waiting for that answer's turn there would hold both for good.
   */
  onClotsChanged(): void {
    void this.serial(() => this.postImport()).catch((error) => (this.d.log ?? console.error)(`[onboarding] posting the import's card failed: ${error instanceof Error ? error.message : String(error)}`));
  }

  /** "Skip setup": everything is in Settings. */
  skip(): Promise<void> {
    return this.serial(async () => {
      this.commit((later) => {
        const snapshot = readSnapshot(this.d.store);
        if (snapshot === undefined) return;
        later.push(this.freeze(snapshot.clot, snapshot.card, "withdrawn", { skipped: true }));
        this.end(later, snapshot, snapshot.answers, { skipped: true });
      });
    });
  }

  /** An app-native card's answer. */
  answer(messageId: string, a: OnboardingAnswer): Promise<ChatResult> {
    return this.serial(async () => {
      const { store } = this.d;
      const message = store.conversation.get(messageId);
      const data = message?.data as SetupCard | null | undefined;
      // The project Clot's sign-in card is no step: it is answered whether or not onboarding still runs, and that only freezes it.
      if (message && data?.card === "sign-in" && data.secondary) return this.secondarySignIn(message.clot, messageId, data, a);
      const snapshot = readSnapshot(store);
      if (a.step === "project" && snapshot?.step !== "project") {
        // The same Create sent twice.
        const made = (snapshot?.answers ?? doneRecord(store)).project;
        if (made !== undefined && made.name === a.name.trim() && made.repo === repoName(a.repo)) return { ok: true };
      }
      if (snapshot === undefined || message === undefined || messageId !== snapshot.card || a.step !== snapshot.step) return stale();
      switch (a.step) {
        case "sign-in": {
          const signedIn = a.signedIn ? await this.signedIn(snapshot.clot) : undefined;
          if (a.signedIn && signedIn === undefined) return { ok: false, status: 400, error: NOT_SIGNED_IN };
          const zone = canonicalTimeZone(a.zone ?? "") ?? this.d.config.current.timeZone;
          return this.advance(snapshot, { step: "sign-in", signedIn: a.signedIn, zone, ...(signedIn?.email ? { email: signedIn.email } : {}) });
        }
        case "github-key":
          return this.advance(snapshot, { step: "github-key", ...(await this.project()) });
        case "address": {
          if (a.skip) return this.advance(snapshot, { step: "address", skip: true });
          if (a.url !== undefined) {
            const saved = await this.d.address.set(a.url, { anyway: a.anyway });
            if (!saved.ok) return { ok: false, status: 400, error: saved.error, ...(saved.unreached ? { unreached: true as const } : {}) };
          }
          return this.advance(snapshot, { step: "address", address: await this.d.address.find() });
        }
        case "project": {
          const name = a.name.trim();
          const repo = repoName(a.repo);
          const project = { name, repo, ...(a.icon === undefined ? {} : { icon: a.icon }) };
          if (snapshot.answers.project?.name !== name || snapshot.answers.project.repo !== repo) {
            const made = await this.d.creator.create(project);
            if (!made.ok) return { ok: false, status: 400, errors: made.errors };
            // Recorded before anything more is said: a restart from here on never asks again.
            this.record({ project });
          }
          return this.advance(snapshot, { step: "project", ...project, composio: this.composioMissing() });
        }
        case "composio":
          this.keys.cancelRestart();
          return this.advance(snapshot, { step: "composio", skipped: true });
        case "import":
          return this.advance(snapshot, { step: "import", services: a.services, ...(a.importId === undefined ? {} : { importId: a.importId }), ...(a.skipped ? { skipped: true } : {}) });
        case "inbox": {
          const inbox = a.connected ? this.d.config.current.sources.email.at(-1) : undefined;
          if (a.connected && inbox === undefined) return { ok: false, status: 400, error: NO_INBOX };
          return this.advance(snapshot, { step: "inbox", connected: a.connected, ...(inbox === undefined ? {} : { address: inbox.address }) });
        }
      }
    });
  }

  /**
   * A scripted widget's submit. Everything that can refuse it happens before anything is stored, so a refused widget unlocks. The
   * user's bubble, the submission and the next card are stored together, so the answer is above the reply and one that failed
   * can be sent again.
   */
  answerWidget(o: { clot: string; id: string; messageId: string; block: number; values: Record<string, string>; at: number }): Promise<WidgetResult> {
    return this.serial(async () => {
      const { store, conv } = this.d;
      const stored = store.conversation.get(o.id);
      if (stored) return { ok: true, message: toView(stored), duplicate: true };
      const snapshot = readSnapshot(store);
      if (snapshot === undefined || snapshot.clot !== o.clot || o.messageId !== snapshot.card || o.block !== 0) return stale();
      let a: Extract<ScriptAnswer, { step: "time-zone" | "time-zone-pick" | "what-for" }>;
      // Pressing the picked one again unpicks it, which the script refuses.
      if (snapshot.step === "time-zone") a = { step: "time-zone", choice: o.values.choice as "right" | "change" };
      else if (snapshot.step === "time-zone-pick") a = { step: "time-zone-pick", zone: o.values.zone ?? "" };
      else if (snapshot.step === "what-for") {
        const use = (o.values.use ?? "").split(", ").filter((v) => v !== "") as Use[];
        // Asked now, not when the daemon started: the network may not have been up then.
        a = { step: "what-for", use, ...(use.includes("projects") ? await this.project() : { token: "missing" as const }), composio: this.composioMissing() };
      } else return stale();
      const result = answer({ step: snapshot.step, answers: snapshot.answers }, a);
      if (!result.ok) return refused(result);
      const zone = a.step === "time-zone-pick" ? a.zone : a.step === "time-zone" && a.choice === "right" ? snapshot.answers.zone : undefined;
      if (zone !== undefined) {
        const saved = await this.d.config.save({ timeZone: zone });
        if (!saved.ok) return { ok: false, status: 400, error: Object.values(saved.errors)[0] ?? "The time zone could not be saved." };
      }
      let message: MessageView | undefined;
      const went = await this.advance(snapshot, a, (later) => {
        // Marked as setup's: a rewind to it is refused, since setup cannot be gone through again.
        const bubble = conv.putUser(o.clot, { id: o.id, text: bubbleOf(a), at: o.at, data: { setup: true } });
        message = bubble.message;
        later.push(bubble.tell);
        if (store.conversation.addSubmission(o.messageId, o.block, o.values, o.at)) later.push(() => conv.widgetSubmitted(o.clot, o.messageId, o.block));
      });
      if (!went.ok) return went;
      return { ok: true, message: message! };
    });
  }

  /** One of onboarding's own keys, taken only while the live card waits for it. */
  setKey(name: OnboardingKeyName, value: string): Promise<KeyResult> {
    return this.serial(async () => {
      const snapshot = readSnapshot(this.d.store);
      const waits = name === "CLOT_GITHUB_TOKEN" ? snapshot?.step === "github-key" : snapshot?.step === "composio" && this.keys.composioWanted();
      if (snapshot === undefined || !waits) return stale();
      if (name === "CLOT_GITHUB_TOKEN") {
        const saved = await this.keys.setGithubToken(value);
        if (!saved.ok) return { ok: false, status: 400, error: saved.error };
        await this.advance(snapshot, { step: "github-key", token: "works", login: saved.login, address: await this.d.address.find() });
        return { ok: true, login: saved.login };
      }
      const saved = await this.keys.setComposioKey(value);
      if (!saved.ok) return { ok: false, status: 400, error: saved.error };
      this.changed();
      return saved;
    });
  }

  /**
   * The same keys from Settings, Integrations, Keys: at any time, set or replaced, with the same checks as the setup chat's key
   * cards. A card that was waiting for the key is answered by it.
   */
  saveKey(name: OnboardingKeyName, value: string): Promise<KeyResult> {
    return this.serial(async () => {
      if (name === "CLOT_GITHUB_TOKEN") {
        const saved = await this.keys.setGithubToken(value);
        if (!saved.ok) return { ok: false, status: 400, error: saved.error };
        const snapshot = readSnapshot(this.d.store);
        if (snapshot?.step === "github-key") await this.advance(snapshot, { step: "github-key", token: "works", login: saved.login, address: await this.d.address.find() });
        return { ok: true, login: saved.login };
      }
      const saved = await this.keys.setComposioKey(value);
      if (!saved.ok) return { ok: false, status: 400, error: saved.error };
      this.changed();
      return saved;
    });
  }

  /** What a saved Composio key that is not in force waits for. */
  keyRestart(): PendingRestart | undefined {
    return this.keys.pendingRestart();
  }

  /** "Try again" on a build card whose failed build was lost with a restart: the project Clot is made again from the stored answer. */
  retryProject(clot: string): Promise<boolean> {
    return this.serial(async () => {
      const project = (readSnapshot(this.d.store)?.answers ?? doneRecord(this.d.store)).project;
      if (project?.name !== clot || this.d.clots().includes(clot) || this.d.creator.isBuilding(clot)) return false;
      return (await this.d.creator.create(project)).ok;
    });
  }

  // ---------------------------------------------------------------- the parts

  /** Runs one change at a time: a second one waits, then reads the state the first one left. */
  private serial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private commit(write: (later: Later) => void): void {
    const later: Later = [];
    this.d.store.inTransaction(() => write(later));
    for (const tell of later) tell();
  }

  private changed(): void {
    this.d.emit(this.status());
  }

  private record(answers: Partial<Answers>): void {
    const snapshot = readSnapshot(this.d.store);
    if (snapshot !== undefined) writeSnapshot(this.d.store, { ...snapshot, answers: { ...snapshot.answers, ...answers } });
  }

  /** The state of a scripted widget's blocks. Checked here and not in the lint pool, whose time limit a cold Pi can miss. */
  private async blocksOf(post: Post): Promise<BlockRow[] | undefined> {
    if (post.kind !== "clot" || !post.widgets) return undefined;
    const rows = postedRows(await this.checkWidgets(post.text));
    if (rows.some((row) => row.status !== "ok")) (this.d.log ?? console.error)(`[onboarding] a scripted widget did not pass the checker: ${JSON.stringify(rows)}`);
    return rows;
  }

  private put(clot: string, post: Post, id: string, blocks: BlockRow[] | undefined): () => void {
    if (post.kind === "setup") return this.d.conv.put(clot, post.text, { id, kind: "setup", data: post.data });
    const widget: SetupWidgetData = { setup: true, state: "live" };
    return this.d.conv.put(clot, post.text, { id, ...(post.widgets ? { data: widget, blocks } : {}) });
  }

  /** Marks a card answered or withdrawn. Every card is withdrawn this way: no values are submitted for it. */
  private freeze(clot: string, messageId: string, state: "answered" | "withdrawn", o: { outcome?: string; skipped?: true } = {}): () => void {
    const data = this.d.store.conversation.get(messageId)?.data;
    if (!data) return () => undefined;
    // A widget shows what was submitted in it, and needs no words of its own.
    const outcome = o.outcome === undefined || "setup" in data ? {} : { outcome: o.outcome };
    return this.d.conv.setData(clot, messageId, { ...data, state, ...outcome, ...(o.skipped ? { skipped: true } : {}) });
  }

  private posted(messageId: string): boolean {
    return this.d.store.conversation.get(messageId) !== undefined;
  }

  private composioMissing(): boolean {
    return this.d.composio.key === undefined;
  }

  /**
   * Whether the import can be asked for: the project Clot's sign-in card is answered, or no such card will come (there is no
   * project Clot, or its build failed).
   */
  private signInSettled(answers: Answers): boolean {
    const project = answers.project?.name;
    if (project === undefined || (!this.d.clots().includes(project) && !this.d.creator.isBuilding(project))) return true;
    return answers.signInCard !== undefined && this.d.store.conversation.get(answers.signInCard)?.data?.state === "answered";
  }

  /** Posts the import's card once nothing holds it back. It keeps the ID it was given when the step began, so it is posted once. */
  private async postImport(): Promise<void> {
    const snapshot = readSnapshot(this.d.store);
    if (snapshot?.step !== "import" || this.posted(snapshot.card) || !this.signInSettled(snapshot.answers)) return;
    const post = cardFor({ step: snapshot.step, answers: snapshot.answers }, snapshot.clot)!;
    this.commit((later) => {
      later.push(this.put(snapshot.clot, post, snapshot.card, undefined));
      later.push(() => this.changed());
    });
  }

  private async repost(snapshot: Snapshot): Promise<void> {
    const post = cardFor({ step: snapshot.step, answers: snapshot.answers }, snapshot.clot);
    if (post === undefined) return;
    // A card never posted (the daemon stopped between the decision and the post) keeps its ID.
    const posted = this.posted(snapshot.card);
    const gen = posted ? snapshot.gen + 1 : snapshot.gen;
    const id = posted ? cardId(snapshot.step, gen) : snapshot.card;
    const blocks = await this.blocksOf(post);
    this.commit((later) => {
      const now = readSnapshot(this.d.store);
      if (now === undefined) return;
      if (posted) later.push(this.freeze(now.clot, now.card, "withdrawn"));
      later.push(this.put(now.clot, post, id, blocks));
      // The Composio card stays above the project Clot's sign-in card, which is therefore posted again below it.
      const signIn = now.step === "composio" && now.answers.signInCard !== undefined ? this.d.store.conversation.get(now.answers.signInCard) : undefined;
      let answers = now.answers;
      if (posted && signIn?.data?.state === "live") {
        const again = `${signInCardId(answers.project!.name)}:${gen}`;
        later.push(this.freeze(now.clot, signIn.id, "withdrawn"), this.put(now.clot, projectSignInCard(answers.project!.name), again, undefined));
        answers = { ...answers, signInCard: again };
      }
      writeSnapshot(this.d.store, { ...now, gen, card: id, answers });
    });
  }

  /** Takes the script's next step from the card that is live. `first` writes in the same transaction, above what the step posts. */
  private async advance(from: Snapshot, a: ScriptAnswer, first?: (later: Later) => void): Promise<ChatResult> {
    const result = answer({ step: from.step, answers: readSnapshot(this.d.store)?.answers ?? from.answers }, a);
    if (!result.ok) return refused(result);
    const blocks = await Promise.all(result.posts.map((post) => this.blocksOf(post)));
    let went = false;
    this.commit((later) => {
      const now = readSnapshot(this.d.store);
      if (now === undefined || now.card !== from.card) return;
      went = true;
      first?.(later);
      const { step } = result.state;
      // The script's answers are from before the wait above: what an import recorded since is kept.
      const answers = { ...result.state.answers, ...(now.answers.imported === undefined ? {} : { imported: now.answers.imported }) };
      const gen = now.gen + 1;
      // A step that stays where it is posts its card anew (the GitHub card that learned more): the old one was replaced, not answered.
      later.push(step === now.step ? this.freeze(now.clot, now.card, "withdrawn") : this.freeze(now.clot, now.card, "answered", { outcome: result.outcome }));
      let card = now.card;
      result.posts.forEach((post, i) => {
        const isCard = i === result.posts.length - 1 && step !== "done";
        const id = isCard ? cardId(step, gen) : post.kind === "setup" && post.data.card === "project-build" ? buildCardId(post.data.clot) : `onboarding:reply:${gen}`;
        if (isCard) {
          card = id;
          // Held back until the project Clot's sign-in card is answered: `postImport` posts it under this ID.
          if (step === "import" && !this.signInSettled(answers)) return;
        }
        later.push(this.put(now.clot, post, id, blocks[i]));
      });
      if (step === "done") return this.end(later, now, answers, {});
      writeSnapshot(this.d.store, { ...now, step, answers, gen, card });
      later.push(() => this.changed());
    });
    return went ? { ok: true } : stale();
  }

  /** The end, done or skipped, inside the caller's transaction. */
  private end(later: Later, snapshot: Snapshot, answers: Answers, o: { skipped?: boolean }): void {
    const { store, conv } = this.d;
    const { clot } = snapshot;
    writeDone(store, { project: answers.project });
    later.push(conv.put(clot, o.skipped ? SKIP_LINE : doneText(answers, this.buildOf(answers.project?.name))));
    for (const note of releasedNotes(snapshot)) later.push(conv.put(clot, note, { kind: "note" }));
    store.addNote(clot, summaryNote(answers, o));
    later.push(
      () => this.changed(),
      // What waited in the Clot's queue runs now.
      () => this.d.kick(clot),
    );
  }

  /** Where the project Clot's build stands. A failed one has left the configuration. */
  private buildOf(clot: string | undefined): ProjectBuild {
    if (clot === undefined) return "done";
    if (this.d.creator.isBuilding(clot)) return "building";
    if (!this.d.clots().includes(clot)) return "failed";
    return this.d.isUp(clot) ? "done" : "building";
  }

  private async projectReady(clot: string): Promise<void> {
    const { store } = this.d;
    const snapshot = readSnapshot(store);
    if ((snapshot?.answers ?? doneRecord(store)).project?.name !== clot) return;
    this.commit((later) => {
      // The build card is done for good: it never reads a Clot deleted later as a build that failed.
      const build = store.conversation.get(buildCardId(clot));
      if (build?.data?.state === "live") later.push(this.freeze(build.clot, build.id, "answered"));
      if (snapshot !== undefined && snapshot.answers.signInCard === undefined) {
        later.push(this.put(snapshot.clot, projectSignInCard(clot), signInCardId(clot), undefined));
        this.record({ signInCard: signInCardId(clot) });
      }
    });
    await this.postImport();
  }

  private async secondarySignIn(clot: string, messageId: string, data: Extract<SetupCard, { card: "sign-in" }>, a: OnboardingAnswer): Promise<ChatResult> {
    if (a.step !== "sign-in" || data.state !== "live") return stale();
    const signedIn = a.signedIn ? await this.signedIn(data.clot) : undefined;
    if (a.signedIn && signedIn === undefined) return { ok: false, status: 400, error: NOT_SIGNED_IN };
    this.commit((later) => void later.push(this.freeze(clot, messageId, "answered", { outcome: signInOutcome(a.signedIn, signedIn?.email) })));
    await this.postImport();
    return { ok: true };
  }

  /** The Clot's account when it is signed in; the email is "" when the CLI does not say it. */
  private async signedIn(clot: string): Promise<{ email: string } | undefined> {
    const account = await this.d.accounts.account(clot);
    return account.state === "signed-in" ? { email: account.email } : undefined;
  }

  /** What a project Clot needs: a GitHub token that works, and then the public address GitHub is to reach. */
  private async project(): Promise<{ token: TokenFound; login?: string; address?: AddressState }> {
    const github = await this.github();
    return github.token === "works" ? { ...github, address: await this.d.address.find() } : github;
  }

  /** Whether the GitHub token there is works. */
  private async github(): Promise<{ token: TokenFound; login?: string }> {
    const token = this.d.liveEnv.get("CLOT_GITHUB_TOKEN") ?? "";
    if (token === "") return { token: "missing" };
    const checked = await checkGithubToken({ token, ...(this.d.fetchFn ? { fetchFn: this.d.fetchFn } : {}) });
    if (checked.ok) return { token: "works", login: checked.login };
    return { token: checked.kind === "unreachable" ? "unreachable" : "missing" };
  }
}
