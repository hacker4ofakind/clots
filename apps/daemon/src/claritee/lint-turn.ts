import type { Diagnostic } from "@clots/claritee";
import type { WidgetBlock } from "@clots/ui-api-schemas";
import type { BlockRow } from "../conversation/store.js";
import type { Snapshot } from "../files/snapshot.js";
import { fenceText, findFences, replaceFence } from "@clots/claritee";
import type { CheckedBlock, Checker } from "./check.js";

/** How many times a turn may be sent back to write a widget again. */
export const MAX_REWRITES = 2;

/** What a turn's widgets need of the conversation. */
export interface WidgetOps {
  blocksOf(messageId: string): WidgetBlock[];
  textOf(messageId: string): string | undefined;
  /** Replaces the state of a message's widgets; the UI is told of each one that changed. */
  setBlocks(clot: string, messageId: string, blocks: BlockRow[]): void;
  /** Replaces a message's text (a widget written again) and its widgets; the UI is sent the message as it now stands. */
  replaceText(clot: string, messageId: string, text: string, blocks: BlockRow[]): void;
}

/** The state a block is stored in when its message is posted: shown once it has nothing wrong and no file still to copy. */
export function postedRows(checked: CheckedBlock[]): BlockRow[] {
  return checked.map((b) => ({ index: b.index, status: b.errors.length === 0 && b.filePaths.length === 0 && b.imagePaths.length === 0 ? "ok" : "retrying", ...(b.errors.length === 0 ? {} : { errors: b.errors }) }));
}

const fileError = (reason: string): Diagnostic => ({ severity: "error", rule: "file", line: 1, column: 1, message: reason });

const where = (d: Diagnostic): string => `line ${d.line}${d.column > 1 ? `, column ${d.column}` : ""}`;

/** The errors of the blocks that need writing again, as the turn is told them. */
export function rewriteReason(failing: { number: number; errors: Diagnostic[] }[]): string {
  const blocks = failing.map((f) => `Block ${f.number}:\n${f.errors.map((d) => `- ${where(d)}: ${d.message} (${d.rule})${d.suggestion ? ` Did you mean \`${d.suggestion}\`?` : ""}`).join("\n")}`).join("\n\n");
  return `The user cannot see ${failing.length === 1 ? "a widget" : `${failing.length} widgets`} you wrote, because the checker found errors (line numbers count from the first line inside the fence):\n\n${blocks}\n\nReply with only the corrected \`\`\`claritee block${failing.length === 1 ? "" : "s, in the same order"}: no other text. The rest of your message stays as it was.`;
}

/** The note a Clot is given, before its next turn, about a widget that was shown with warnings. */
export function warningNote(warnings: Diagnostic[]): string {
  return `The last widget you wrote was shown, with style warnings. Avoid them next time:\n${warnings.map((d) => `- ${where(d)}: ${d.message}`).join("\n")}`;
}

export interface TurnWidgetsDeps {
  clot: string;
  check: Checker;
  ops: WidgetOps;
  /** Copies one file a widget names out of the container, with the checks; for an `Image`'s path (`"image"`) only a PNG, JPEG, WebP or GIF of at most 10 MB. */
  snapshot: (path: string, kind?: "image") => Promise<Snapshot>;
  /** Tells the Clot something before its next turn. */
  note: (text: string) => void;
  /** The daemon's log: one line each time the Stop hook sends the turn back, and one when it gives up. */
  log?: (text: string) => void;
}

/**
 * The widgets of one main-session turn. Each reply the turn posts is remembered; when the turn is about to end, every widget in
 * them is checked again, its files are copied, and one that is wrong sends the turn back to write it again (twice at most). The
 * corrected block is put into the message it belongs to, where it was, so the text around it stays and no second message appears.
 */
export class TurnWidgets {
  private messages: string[] = [];
  private attempts = 0;
  private targets: { id: string; index: number }[] | undefined;
  /** The widgets whose warnings the Clot has been told of, so it is told once. */
  private noted = new Set<string>();

  constructor(private d: TurnWidgetsDeps) {}

  /** Whether the turn is writing widgets again: its text then goes into the messages, not to the chat. */
  get rewriting(): boolean {
    return this.targets !== undefined;
  }

  /** A reply of the turn was posted (the same ID as the message's). */
  remember(messageId: string): void {
    if (!this.messages.includes(messageId)) this.messages.push(messageId);
  }

  /** Checks every widget of the turn that is not settled. Returns those that are wrong, and why. */
  private async evaluate(): Promise<{ id: string; index: number; errors: Diagnostic[] }[]> {
    const failing: { id: string; index: number; errors: Diagnostic[] }[] = [];
    for (const id of this.messages) {
      const text = this.d.ops.textOf(id);
      if (text === undefined) continue;
      const stored = this.d.ops.blocksOf(id);
      if (stored.length === 0) continue;
      const checked = await this.d.check(text);
      const rows: BlockRow[] = [];
      for (const b of checked) {
        const before = stored.find((s) => s.index === b.index);
        this.warn(id, b);
        if (before?.status === "ok") {
          rows.push({ index: b.index, status: "ok", ...(before.files ? { files: before.files } : {}) });
          continue;
        }
        const errors = [...b.errors];
        const files: NonNullable<BlockRow["files"]> = [];
        if (errors.length === 0) {
          // A path an `Image` names is held to the picture rules, even when a `File` names it too.
          const pictures = new Set(b.imagePaths);
          for (const path of [...new Set([...b.filePaths, ...b.imagePaths])]) {
            const s = await this.d.snapshot(path, pictures.has(path) ? "image" : undefined);
            if (s.ok) files.push({ path, id: s.row.id, name: s.row.name, size: s.row.size });
            else errors.push(fileError(s.reason));
          }
        }
        if (errors.length > 0) {
          failing.push({ id, index: b.index, errors });
          rows.push({ index: b.index, status: "retrying", errors });
        } else {
          rows.push({ index: b.index, status: "ok", ...(files.length > 0 ? { files } : {}) });
        }
      }
      this.d.ops.setBlocks(this.d.clot, id, rows);
    }
    return failing;
  }

  /** A widget that passed with warnings is shown; the Clot is told of them before its next turn, once. */
  private warn(messageId: string, b: CheckedBlock): void {
    if (b.errors.length > 0 || b.warnings.length === 0) return;
    const key = `${messageId}:${b.index}:${b.source}`;
    if (this.noted.has(key)) return;
    this.noted.add(key);
    this.d.note(warningNote(b.warnings));
  }

  private markFailed(failing: { id: string; index: number }[]): void {
    for (const id of new Set(failing.map((f) => f.id))) {
      const rows = this.d.ops.blocksOf(id).map((b): BlockRow => (failing.some((f) => f.id === id && f.index === b.index) ? { index: b.index, status: "failed", ...(b.errors ? { errors: b.errors } : {}) } : { index: b.index, status: b.status, ...(b.errors ? { errors: b.errors } : {}), ...(b.files ? { files: b.files } : {}) }));
      this.d.ops.setBlocks(this.d.clot, id, rows);
    }
  }

  /** The turn is about to end. Returns what to tell it when a widget has to be written again, or undefined to let it end. */
  async onStop(): Promise<string | undefined> {
    // Whatever rewrite was under way has ended with this stop.
    this.targets = undefined;
    const failing = await this.evaluate();
    if (failing.length === 0) return undefined;
    const what = failing.map((f) => `${f.id}#${f.index} (${[...new Set(f.errors.map((e) => e.rule))].join(", ")})`).join("; ");
    if (this.attempts >= MAX_REWRITES) {
      this.d.log?.(`[${this.d.clot}] widget Stop hook: giving up after ${MAX_REWRITES} rewrites, shown as failed: ${what}`);
      this.markFailed(failing);
      return undefined;
    }
    this.attempts += 1;
    this.d.log?.(`[${this.d.clot}] widget Stop hook: blocked the stop, rewrite ${this.attempts} of ${MAX_REWRITES}: ${what}`);
    this.targets = failing.map((f) => ({ id: f.id, index: f.index }));
    return rewriteReason(failing.map((f, i) => ({ number: i + 1, errors: f.errors })));
  }

  /** What the turn wrote while it was writing widgets again: each ```claritee fence takes the place of the block it corrects. */
  async onRewriteText(text: string): Promise<void> {
    const targets = this.targets;
    if (!targets) return;
    const corrected = findFences(text).filter((f) => f.closed);
    for (const [i, target] of targets.entries()) {
      const fence = corrected[i];
      const original = this.d.ops.textOf(target.id);
      if (!fence || original === undefined) continue;
      const place = findFences(original)[target.index];
      if (!place) continue;
      const next = replaceFence(original, place, fenceText(text, fence));
      const checked = await this.d.check(next);
      const kept = this.d.ops.blocksOf(target.id);
      const rows = postedRows(checked.filter((b) => b.index === target.index));
      const all: BlockRow[] = checked.map((b) => rows.find((r) => r.index === b.index) ?? this.keep(kept, b.index));
      this.d.ops.replaceText(this.d.clot, target.id, next, all);
    }
  }

  private keep(kept: WidgetBlock[], index: number): BlockRow {
    const b = kept.find((k) => k.index === index);
    return b ? { index, status: b.status, ...(b.errors ? { errors: b.errors } : {}), ...(b.files ? { files: b.files } : {}) } : { index, status: "failed" };
  }

  /** The turn is over, whether or not it was stopped: whatever is still unsettled is settled now, and nothing stays a skeleton. */
  async finish(): Promise<void> {
    this.targets = undefined;
    const failing = await this.evaluate();
    this.markFailed(failing);
  }
}
