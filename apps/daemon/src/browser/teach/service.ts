import type { TeachCard } from "@clots/ui-api-schemas";
import type { BrowserControl } from "../control.js";
import type { BrowserManager } from "../manager.js";
import type { BrowserStore, TeachRow, TeachStatus } from "../store.js";
import { type TeachContainer, teachDir } from "./container.js";
import type { RecordingResult } from "./recorder.js";
import { type Step, clickEventIndexes, mergeEvents } from "./recording.js";
import { ALL, type SkillStore, validateSkill } from "./skills.js";

export const LOST_TEXT = "The recording was lost when the daemon restarted.";
export const NOTHING_RECORDED = "Nothing was recorded.";

export type Result<T = unknown> = ({ ok: true } & T) | { ok: false; reason: string };

/** What the daemon needs of `Workers` to run the Teach worker. */
export interface TeachWorkers {
  /** Starts a worker (Sonnet 5.6 at medium) with this id; `started` is false when it was refused or could not start. */
  startTeach(clot: string, a: { id: string; title: string; brief: string }): Promise<{ started: boolean; text: string }>;
  /** Stops a worker, as the main session's stop_worker does. */
  stop(clot: string, id: string): Promise<string>;
  /** The worker's row status, for the restart check. */
  statusOf(id: string): string | undefined;
}

export interface TeachDeps {
  store: Pick<BrowserStore, "createTeach" | "getTeach" | "teachByWorker" | "teachWithStatus" | "moveTeach">;
  manager: Pick<BrowserManager, "on" | "pages" | "tabOwner" | "show" | "shownTab" | "start" | "page" | "notify" | "hold" | "release">;
  control: Pick<BrowserControl, "beginTeach" | "release" | "isUser" | "intervention" | "view">;
  workers: TeachWorkers;
  skills: SkillStore;
  /** A Clot's scope in the skill store. */
  scopeOf(clot: string): string;
  container: TeachContainer;
  /** A recorder for one Clot's browser. */
  recorder(clot: string): { start(): Promise<void>; stop(): Promise<RecordingResult> };
  /** Puts the Teach card in the Clot's chat. */
  post(clot: string, id: string): Promise<void>;
  /** Tells the UI the card changed. */
  emit(clot: string, card: TeachCard): void;
  newId(): string;
  now(): number;
  log?(line: string): void;
}

interface Active {
  id: string;
  recorder: { stop(): Promise<RecordingResult> };
  startedAt: number;
}

/** The brief the Teach worker gets: where the recording and its crops are, where the skill goes, and what a dry run is. */
export function teachBrief(a: { id: string; scope: "clot" | "all"; steps: number }): string {
  const dir = teachDir(a.id);
  return [
    `The user recorded themselves doing a task in the browser, and you turn it into a skill another Clot can use later.`,
    ``,
    `The recording: ${dir}/recording/steps.json holds ${a.steps} step${a.steps === 1 ? "" : "s"} in order (clicks by role and name, typing, selects, navigations). A click's \`crop\` names a picture of the page around the click in the same folder: look at the ones you need. A value of \`<secret>\` is something the user typed that must never be recorded (a password, a code): the skill must say the user does that part, with ask_for_computer_intervention.`,
    ``,
    `Write the skill into ${dir}/skill/: a SKILL.md whose front matter has \`name\` (a short lowercase-and-hyphens name for the task, which you choose) and \`description\` (one sentence: what it does and when to use it). It may have more .md files beside it, 200 KB at most all told. Nothing else goes in that folder.`,
    `The skill captures the intent and its parameters (what changes from one run to the next: a name, a date, a search), not a literal replay. It describes the steps the way the browser tools act: by role and accessible name, taking a snapshot first, never by coordinates. Name the task and the skill yourself; the user did not.`,
    `Choose the name with care: the user sees it on a card, and it is how the skill is told apart from others.`,
    ``,
    `Then do one dry run in the browser while the user watches: open the page the task starts on (browser_open) and follow your skill's steps with the browser tools. This is a dry run: every step that would be checked (a click, Enter or a dialog's accept on a page that is not local) is not performed, and the tool says so. Describe that step ("here I would click Send") and stop there. If the skill is wrong, fix it in the folder.`,
    ``,
    `Your last message is a short report: the skill's name, what it does in a sentence, and what you saw in the dry run. It goes to the user's card, not to the main session. Do not write to the repository, and do not start other workers.`,
    a.scope === "all" ? `The user chose to give this skill to every Clot, so write it without anything that is only true for this Clot.` : `The user chose to keep this skill with this Clot.`,
  ].join("\n");
}

/** The steps as the worker reads them, with each click's crop named. Returns the file contents for the container. */
export function recordingFiles(result: RecordingResult): { steps: Step[]; files: Map<string, Buffer> } {
  const steps = mergeEvents(result.events);
  const indexes = clickEventIndexes(result.events);
  const files = new Map<string, Buffer>();
  let click = 0;
  steps.forEach((step, i) => {
    if (step.kind !== "click") return;
    const at = indexes[click++];
    const png = at === undefined ? undefined : result.crops.get(at);
    if (!png) return;
    const name = `${String(i + 1).padStart(2, "0")}.png`;
    step.crop = name;
    files.set(name, png);
  });
  files.set("steps.json", Buffer.from(JSON.stringify(steps.map((s, i) => ({ n: i + 1, ...s })), null, 2)));
  return { steps, files };
}

/**
 * Teach: the user records a task in the live view, the daemon starts a worker that writes a skill from the recording and does a dry run,
 * and a card in the chat offers Save, Redo and Discard. The card is a row (`teach_recordings`), so it survives a restart; a recording
 * that was only in memory does not, and its card says so.
 */
export class Teach {
  private active = new Map<string, Active>();
  /** Clots whose recording is starting (the browser is being shown): a second Teach click is refused until it has settled. */
  private starting = new Set<string>();
  private shown = new Set<string>();

  constructor(private d: TeachDeps) {
    // The one time a tab is shown without the user picking it: the Teach worker's first tab, when its dry run starts.
    d.manager.on("tabOpened", (e) => {
      const owner = d.manager.tabOwner(e.clot, e.tabId);
      if (owner === undefined || owner === "main" || this.shown.has(owner)) return;
      const row = d.store.teachByWorker(owner);
      if (row?.status !== "writing" || d.control.isUser(e.clot)) return;
      this.shown.add(owner);
      void d.manager.show(e.clot, e.tabId).catch(() => undefined);
    });
  }

  private log(line: string): void {
    this.d.log?.(`[teach] ${line}`);
  }

  /** For the live view: while a recording runs. */
  recording(clot: string): { startedAt: number } | undefined {
    const a = this.active.get(clot);
    return a && { startedAt: a.startedAt };
  }

  card(id: string): TeachCard | undefined {
    const r = this.d.store.getTeach(id);
    return r && cardOf(r);
  }

  private changed(id: string): void {
    const r = this.d.store.getTeach(id);
    if (r) this.d.emit(r.clot, cardOf(r));
  }

  // ---- recording -----------------------------------------------------------------------------------------------------

  async start(clot: string, scope: "clot" | "all"): Promise<Result<{ id: string }>> {
    if (this.active.has(clot) || this.starting.has(clot)) return { ok: false, reason: "A recording is already running." };
    this.starting.add(clot);
    try {
      return await this.startClaimed(clot, scope);
    } finally {
      this.starting.delete(clot);
    }
  }

  private async startClaimed(clot: string, scope: "clot" | "all"): Promise<Result<{ id: string }>> {
    if (this.d.control.intervention(clot)) return { ok: false, reason: "The browser is waiting for you on a request: finish that first." };
    const view = this.d.control.view(clot);
    if (view.mode === "user" && view.via === "intervention") return { ok: false, reason: "The browser is waiting for you on a request: finish that first." };
    try {
      await this.d.manager.start(clot);
      await this.mainTabShown(clot);
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : "The browser could not be started." };
    }
    const id = this.d.newId();
    const recorder = this.d.recorder(clot);
    // Claimed before the first await below, so two Teach clicks cannot both record.
    this.active.set(clot, { id, recorder, startedAt: this.d.now() });
    try {
      this.d.store.createTeach({ id, clot, scope });
      await recorder.start();
    } catch (error) {
      this.active.delete(clot);
      await recorder.stop().catch(() => undefined);
      this.d.store.moveTeach(id, ["recording"], "failed", { problem: "The recording could not start." });
      return { ok: false, reason: error instanceof Error ? error.message : "The recording could not start." };
    }
    if (this.d.control.intervention(clot)) {
      // An intervention opened while the recording started: it owns the browser.
      this.active.delete(clot);
      await recorder.stop().catch(() => undefined);
      this.d.store.moveTeach(id, ["recording"], "failed", { problem: "The browser is waiting for you on a request." });
      return { ok: false, reason: "The browser is waiting for you on a request: finish that first." };
    }
    this.d.control.beginTeach(clot);
    await this.d.post(clot, id).catch((error) => this.log(`posting the card failed: ${String(error)}`));
    this.changed(id);
    return { ok: true, id };
  }

  /** Teach records the user's own tab, not a worker's: if the shown tab is a worker's, the main session's is shown first. */
  private async mainTabShown(clot: string): Promise<void> {
    const { manager } = this.d;
    const shown = manager.shownTab(clot);
    if (shown !== undefined && manager.tabOwner(clot, shown) === "main") return;
    const mine = manager.pages(clot).find((p) => p.owner === "main");
    if (mine) {
      await manager.show(clot, mine.id);
      return;
    }
    await manager.page(clot, { kind: "main" });
    const made = manager.pages(clot).find((p) => p.owner === "main");
    if (made) await manager.show(clot, made.id);
  }

  /** Stop, or any end of the user's control (Give back, the lapse, the pane closing): the recording ends and the worker starts. */
  async stop(clot: string): Promise<Result> {
    if (!this.active.has(clot)) return { ok: false, reason: "There is no recording to stop." };
    this.d.control.release(clot, "recording stopped");
    // `release` ends it through `released`; when control was not the user's any more, it is ended here.
    if (this.active.has(clot)) await this.finish(clot);
    return { ok: true };
  }

  /** `BrowserControl`'s `onRelease`. */
  released(clot: string): void {
    if (this.active.has(clot)) void this.finish(clot).catch((error) => this.log(`finishing the recording failed: ${String(error)}`));
  }

  private async finish(clot: string): Promise<void> {
    const a = this.active.get(clot);
    if (!a) return;
    this.active.delete(clot);
    const { store } = this.d;
    const result = await a.recorder.stop();
    const { steps, files } = recordingFiles(result);
    if (steps.length === 0) {
      store.moveTeach(a.id, ["recording"], "failed", { problem: NOTHING_RECORDED });
      this.changed(a.id);
      return;
    }
    const row = store.getTeach(a.id)!;
    try {
      await this.d.container.writeRecording(clot, a.id, files);
    } catch (error) {
      store.moveTeach(a.id, ["recording"], "failed", { problem: `The recording could not be saved: ${error instanceof Error ? error.message : String(error)}` });
      this.changed(a.id);
      return;
    }
    // The worker's id is on the row before it starts: its first turn asks whether it is a dry run.
    const workerId = this.d.newId();
    store.moveTeach(a.id, ["recording"], "writing", { workerId, steps: steps.length });
    this.changed(a.id);
    const started = await this.d.workers.startTeach(clot, { id: workerId, title: "Teach: write a skill from a recording", brief: teachBrief({ id: a.id, scope: row.scope, steps: steps.length }) }).catch((error) => ({ started: false, text: error instanceof Error ? error.message : String(error) }));
    if (!started.started) {
      store.moveTeach(a.id, ["writing"], "failed", { problem: `The skill could not be written: ${started.text}` });
      this.changed(a.id);
    }
  }

  // ---- the worker ------------------------------------------------------------------------------------------------------

  /** Whether this worker is a Teach worker still writing: its report goes to the card, and its turn is a dry run. */
  owns(workerId: string): boolean {
    return this.d.store.teachByWorker(workerId)?.status === "writing";
  }

  /** The Teach worker's turn ended. The skill folder is read and checked; the card shows it, or why it cannot be saved. */
  async report(workerId: string, outcome: { ok: boolean; text: string }): Promise<void> {
    const row = this.d.store.teachByWorker(workerId);
    if (!row || row.status !== "writing") return;
    const { store } = this.d;
    if (!outcome.ok) {
      store.moveTeach(row.id, ["writing"], "failed", { problem: `The skill could not be written: ${outcome.text}` });
      this.changed(row.id);
      return;
    }
    const read = await this.d.container.readSkill(row.clot, row.id).catch((error) => ({ problem: `The skill folder could not be read: ${error instanceof Error ? error.message : String(error)}` }));
    if ("problem" in read) {
      store.moveTeach(row.id, ["writing"], "ready", { problem: read.problem });
    } else {
      const check = validateSkill(read.files);
      const md = read.files.get("SKILL.md")?.toString("utf8") ?? null;
      const report = outcome.text.trim().slice(0, 1000) || null;
      store.moveTeach(row.id, ["writing"], "ready", check.ok ? { skillName: check.name, summary: check.description, skillMd: check.skillMd, report, problem: null } : { skillMd: md, report, problem: check.reason });
    }
    this.changed(row.id);
  }

  /** The Teach worker was stopped from the main session: its card cannot finish. */
  workerStopped(workerId: string): void {
    const row = this.d.store.teachByWorker(workerId);
    if (row?.status === "writing" && this.d.store.moveTeach(row.id, ["writing"], "failed", { problem: "The skill writer was stopped." })) this.changed(row.id);
  }

  // ---- the card's buttons ----------------------------------------------------------------------------------------------

  /** Save: the skill is checked again, and stored for this Clot or every Clot. Takes effect once: the state check and the claim are one statement. */
  async save(id: string): Promise<Result<{ name: string }>> {
    const { store } = this.d;
    const row = store.getTeach(id);
    if (!row) return { ok: false, reason: "That recording is gone." };
    if (row.status !== "ready") return { ok: false, reason: cannotNow(row.status) };
    const refuse = (reason: string): Result<{ name: string }> => {
      store.moveTeach(id, ["ready"], "ready", { problem: reason });
      this.changed(id);
      return { ok: false, reason };
    };
    const read = await this.d.container.readSkill(row.clot, id).catch(() => ({ problem: "The skill folder could not be read." }));
    if ("problem" in read) return refuse(read.problem);
    const check = validateSkill(read.files);
    if (!check.ok) return refuse(check.reason);
    if (row.skillMd !== null && check.skillMd !== row.skillMd) {
      // The folder changed after the card showed it: the card shows what is there now, and Save needs a second press.
      const reason = "The skill changed after the card showed it. Read the text again, then save.";
      store.moveTeach(id, ["ready"], "ready", { problem: reason, skillMd: check.skillMd });
      this.changed(id);
      return { ok: false, reason };
    }
    const scope = row.scope === "all" ? ALL : this.d.scopeOf(row.clot);
    if (scope !== ALL && check.name.startsWith("all-")) return refuse(`A skill's name cannot start with "all-": ${check.name}.`);
    if (this.d.skills.has(scope, check.name)) return refuse(`A skill named ${check.name} already exists here. Delete it in Settings first, or record the task again.`);
    if (!store.moveTeach(id, ["ready"], "saved", { skillName: check.name, summary: check.description, skillMd: check.skillMd, problem: null })) return { ok: false, reason: cannotNow(store.getTeach(id)?.status) };
    try {
      this.d.skills.save(scope, check.name, read.files);
    } catch (error) {
      const reason = `The skill could not be stored: ${error instanceof Error ? error.message : String(error)}`;
      store.moveTeach(id, ["saved"], "ready", { problem: reason });
      this.changed(id);
      return { ok: false, reason };
    }
    this.changed(id);
    void this.d.container.remove(row.clot, id).catch(() => undefined);
    return { ok: true, name: check.name };
  }

  async discard(id: string): Promise<Result> {
    const row = this.d.store.getTeach(id);
    if (!row) return { ok: false, reason: "That recording is gone." };
    if (!this.d.store.moveTeach(id, ["ready", "failed", "lost"], "discarded")) return { ok: false, reason: cannotNow(row.status) };
    this.changed(id);
    void this.d.container.remove(row.clot, id).catch(() => undefined);
    return { ok: true };
  }

  /** Redo: this recording is set aside and a new one starts, for the same Clot and scope. */
  async redo(id: string): Promise<Result<{ id: string }>> {
    const row = this.d.store.getTeach(id);
    if (!row) return { ok: false, reason: "That recording is gone." };
    if (!this.d.store.moveTeach(id, ["ready", "failed", "lost"], "redone")) return { ok: false, reason: cannotNow(row.status) };
    const started = await this.start(row.clot, row.scope);
    if (!started.ok) {
      this.d.store.moveTeach(id, ["redone"], row.status);
      return started;
    }
    this.changed(id);
    void this.d.container.remove(row.clot, id).catch(() => undefined);
    return started;
  }

  // ---- startup -------------------------------------------------------------------------------------------------------

  /** At boot, after control is restored: a recording lived only in memory and is lost; a writer that is gone ends its card. */
  recover(): void {
    const { store } = this.d;
    for (const row of store.teachWithStatus("recording")) {
      store.moveTeach(row.id, ["recording"], "lost");
      const v = this.d.control.view(row.clot);
      if (v.mode === "user" && v.via === "teach") this.d.control.release(row.clot, "the daemon restarted");
    }
    for (const row of store.teachWithStatus("writing")) {
      const state = row.workerId === null ? undefined : this.d.workers.statusOf(row.workerId);
      if (state === undefined || state === "failed" || state === "stopped" || state === "closed") store.moveTeach(row.id, ["writing"], "failed", { problem: "The skill writer stopped before it finished." });
    }
  }
}

const cannotNow = (status: TeachStatus | undefined): string => (status === undefined ? "That recording is gone." : `That recording is ${status === "saved" ? "already saved" : status === "discarded" ? "already discarded" : status === "redone" ? "being recorded again" : "not ready yet"}.`);

/** What the chat's card shows. */
export function cardOf(r: TeachRow): TeachCard {
  return {
    id: r.id,
    clot: r.clot,
    scope: r.scope,
    status: r.status,
    ...(r.skillName === null ? {} : { skillName: r.skillName }),
    ...(r.summary === null ? {} : { summary: r.summary }),
    ...(r.skillMd === null ? {} : { skillMd: r.skillMd }),
    ...(r.report === null ? {} : { report: r.report }),
    ...(r.status === "lost" ? { problem: LOST_TEXT } : r.problem === null ? {} : { problem: r.problem }),
    steps: r.steps,
  };
}
