import type { WidgetBlock } from "@clots/ui-api-schemas";
import type { Checker } from "../claritee/check.js";
import { postedRows } from "../claritee/lint-turn.js";
import type { TurnActivity } from "../types.js";
import type { Store } from "../store.js";
import type { EventBus } from "../ui-api/events.js";
import type { ActivityLine } from "./activity-lines.js";
import type { BlockRow, ImageRow, MessageKind, MessageRow } from "./store.js";

export type ClotState = "idle" | "working" | "paused" | "failed";

/** A message as the UI is sent it: its row, and the widgets of a reply. */
export type MessageView = Omit<MessageRow, "seq"> & { blocks?: WidgetBlock[] };

export const toView = (row: MessageRow, blocks?: WidgetBlock[]): MessageView => {
  const { seq: _seq, ...view } = row;
  return blocks === undefined || blocks.length === 0 ? view : { ...view, blocks };
};

export interface PostOptions {
  kind?: "clot" | "note" | "onboarding" | "setup";
  /** What the UI draws the message from, for a kind that is more than text. */
  data?: Record<string, unknown>;
  /** The text is a recap: the UI folds it. */
  recap?: boolean;
  /** The ID to store it under. For a streamed reply it is the ID its deltas were sent under. */
  id?: string;
  /** The text is a main session's reply: its ```claritee blocks are checked, and drawn only once they pass. */
  widgets?: boolean;
  /** A notice about work that is queued: while onboarding holds this Clot's queue, it waits too. */
  holdDuringSetup?: true;
}

/**
 * Everything the daemon says in a Clot's chat goes through here: a row in the conversation store and an
 * event for the UI. It replaces the chat adapter, and is keyed by Clot, not by channel.
 */
export interface Conversation {
  /** Posts the Clot's text or a daemon note. Returns the message's ID. Never rejects. */
  post(clot: string, text: string, o?: PostOptions): Promise<string>;
  /** A message the user sent. A repeated ID is not stored again (`created` is false). */
  addUser(clot: string, m: { id: string; text: string; images?: ImageRow[]; at: number; data?: Record<string, unknown> }): { message: MessageView; created: boolean };
  /** What a turn changed and ran, as one message after it. */
  postActivity(clot: string, activity: TurnActivity): Promise<void>;
  /** One tool call of a turn. */
  activityLine(clot: string, line: ActivityLine): void;
  setState(clot: string, state: ClotState, reason?: string): void;
  stateOf(clot: string): { state: ClotState; reason?: string };

  /** Replaces what a message is drawn from; the returned function tells the UI, once any transaction around it has committed. */
  setData(clot: string, messageId: string, data: Record<string, unknown>): () => void;
  /** Puts an ask in the Clot's chat. Returns the message's ID. */
  postAsk(clot: string, askId: number): Promise<string>;
  /** Puts the workers a turn started in the Clot's chat, once. Returns the message's ID. */
  postWorkers(clot: string, turnId: string): Promise<string>;
  /** Puts a Teach recording's card in the Clot's chat, once. Returns the message's ID. */
  postTeach(clot: string, recordingId: string): Promise<string>;
  /** Streamed text of a reply being written, under the ID the final post will use. */
  delta(clot: string, messageId: string, text: string): void;
  /** The widgets of a stored message. */
  blocksOf(messageId: string): WidgetBlock[];
  /** The text of a stored message. */
  textOf(messageId: string): string | undefined;
  /** Replaces the state of a message's widgets; the UI is told of each one that changed. */
  setBlocks(clot: string, messageId: string, blocks: BlockRow[]): void;
  /** Replaces a message's text and widgets (a widget written again); the UI is sent the message as it now stands. */
  replaceText(clot: string, messageId: string, text: string, blocks: BlockRow[]): void;
  /** A widget was submitted: the UI is told, so it shows what was sent on every device. */
  widgetSubmitted(clot: string, messageId: string, index: number): void;
  /** Deletes a message and everything after it from a Clot's chat, and tells every open window. Returns the rows removed, oldest first; none when the message is not there. */
  removeFrom(clot: string, messageId: string): MessageRow[];
}

export interface ConversationDeps {
  store: Store;
  bus: EventBus;
  now: () => number;
  newId: () => string;
  /** Called after each of the Clot's replies is stored. Used for push notifications. */
  onReply?: (clot: string, message: MessageView) => void;
  /** Called when a Clot's state changes. */
  onState?: (clot: string, state: ClotState, reason?: string) => void;
  /** Checks the widgets of a text. Without it a reply's widgets are never drawn. */
  check?: Checker;
  /** Keeps a notice for later instead of posting it; whether it did. */
  holdNote?: (clot: string, text: string) => boolean;
}

/** The conversation store with the event stream. */
export class ConversationService implements Conversation {
  private states = new Map<string, { state: ClotState; reason?: string }>();
  /** Messages whose text arrived in deltas: their final post is a `message.done`. */
  private streaming = new Set<string>();

  constructor(private d: ConversationDeps) {}

  private get conv() {
    return this.d.store.conversation;
  }

  private store(clot: string, kind: MessageKind, text: string, o: { id?: string; ref?: string | null; data?: Record<string, unknown> | null } = {}): { row: MessageRow; created: boolean } {
    return this.conv.add({ id: o.id ?? this.d.newId(), clot, sessionId: this.d.store.activeSession(clot)?.id ?? null, kind, text, ref: o.ref ?? null, data: o.data ?? null, createdAt: this.d.now() });
  }

  /** A message as the UI is sent it, with its widgets. */
  private view(row: MessageRow): MessageView {
    return toView(row, this.conv.blocksOf(row.id));
  }

  async post(clot: string, text: string, o: PostOptions = {}): Promise<string> {
    // A held notice has no message yet, so there is no ID to give.
    if (o.holdDuringSetup && this.d.holdNote?.(clot, text)) return "";
    const kind = o.kind ?? "clot";
    const { row, created } = this.store(clot, kind, text, { id: o.id, data: o.recap ? { recap: true } : (o.data ?? null) });
    // A reply's widgets are checked before the UI is told of the message, so it never draws one the checker has not passed.
    if (created && o.widgets && this.d.check) {
      const rows = postedRows(await this.d.check(text).catch(() => []));
      if (rows.length > 0) this.conv.setBlocks(row.id, rows);
    }
    const view = this.view(row);
    const streamed = o.id !== undefined && this.streaming.delete(o.id);
    if (created || streamed) this.d.bus.emit(streamed ? "message.done" : "message.created", { clot, message: view });
    if (created && kind === "clot") this.d.onReply?.(clot, view);
    return row.id;
  }

  /**
   * Stores a message without telling anyone, for a caller's transaction: the returned function tells the UI, once the transaction
   * has committed. `blocks` are the state of its widgets, already checked.
   */
  put(clot: string, text: string, o: { id?: string; kind?: PostOptions["kind"]; data?: Record<string, unknown>; blocks?: BlockRow[] } = {}): () => void {
    const kind = o.kind ?? "clot";
    const { row, created } = this.store(clot, kind, text, { id: o.id, data: o.data ?? null });
    if (created && o.blocks) this.conv.setBlocks(row.id, o.blocks);
    return () => {
      const now = this.conv.get(row.id);
      if (!created || !now) return;
      const view = this.view(now);
      this.d.bus.emit("message.created", { clot, message: view });
      if (kind === "clot") this.d.onReply?.(clot, view);
    };
  }

  /** Replaces what a message is drawn from; like `put`, the returned function tells the UI. */
  setData(clot: string, messageId: string, data: Record<string, unknown>): () => void {
    this.conv.setData(messageId, data);
    return () => {
      const row = this.conv.get(messageId);
      if (row) this.d.bus.emit("message.updated", { clot, message: this.view(row) });
    };
  }

  addUser(clot: string, m: { id: string; text: string; images?: ImageRow[]; at: number; data?: Record<string, unknown> }): { message: MessageView; created: boolean } {
    const { message, created, tell } = this.putUser(clot, m);
    tell();
    return { message, created };
  }

  /** `addUser` for a caller's transaction: `tell` tells the UI, once it has committed. */
  putUser(clot: string, m: { id: string; text: string; images?: ImageRow[]; at: number; data?: Record<string, unknown> }): { message: MessageView; created: boolean; tell: () => void } {
    const { row, created } = this.conv.add({ id: m.id, clot, sessionId: this.d.store.activeSession(clot)?.id ?? null, kind: "user", text: m.text, data: m.data, createdAt: m.at, images: m.images });
    const message = toView(row);
    return { message, created, tell: () => void (created && this.d.bus.emit("message.created", { clot, message })) };
  }

  async postActivity(clot: string, activity: TurnActivity): Promise<void> {
    const { row } = this.store(clot, "activity", "", { data: { type: "summary", files: activity.files, commands: activity.commands } });
    this.d.bus.emit("message.created", { clot, message: toView(row) });
  }

  activityLine(clot: string, line: ActivityLine): void {
    const { row } = this.store(clot, "activity", line.text, { data: { type: "line", icon: line.icon } });
    this.d.bus.emit("activity", { clot, message: toView(row) });
  }

  setState(clot: string, state: ClotState, reason?: string): void {
    const before = this.states.get(clot);
    if (before?.state === state && before.reason === reason) return;
    this.states.set(clot, { state, ...(reason === undefined ? {} : { reason }) });
    this.d.bus.emit("clot.state", { clot, state, ...(reason === undefined ? {} : { reason }) });
    this.d.onState?.(clot, state, reason);
  }

  stateOf(clot: string): { state: ClotState; reason?: string } {
    const paused = this.d.store.getClot(clot)?.pausedUntil;
    if (paused !== null && paused !== undefined && paused * 1000 > this.d.now()) return { state: "paused", reason: "usage limit" };
    return this.states.get(clot) ?? { state: "idle" };
  }

  async postAsk(clot: string, askId: number): Promise<string> {
    const { row } = this.store(clot, "ask", "", { ref: String(askId) });
    this.d.bus.emit("message.created", { clot, message: toView(row) });
    return row.id;
  }

  async postWorkers(clot: string, turnId: string): Promise<string> {
    const { row, created } = this.store(clot, "workers", "", { id: `workers:${turnId}`, ref: turnId });
    if (created) this.d.bus.emit("message.created", { clot, message: toView(row) });
    return row.id;
  }

  async postTeach(clot: string, recordingId: string): Promise<string> {
    const { row, created } = this.store(clot, "teach", "", { id: `teach:${recordingId}`, ref: recordingId });
    if (created) this.d.bus.emit("message.created", { clot, message: toView(row) });
    return row.id;
  }

  delta(clot: string, messageId: string, text: string): void {
    this.streaming.add(messageId);
    this.d.bus.emit("message.delta", { clot, id: messageId, delta: text });
  }

  blocksOf(messageId: string): WidgetBlock[] {
    return this.conv.blocksOf(messageId);
  }

  textOf(messageId: string): string | undefined {
    return this.conv.get(messageId)?.text;
  }

  setBlocks(clot: string, messageId: string, blocks: BlockRow[]): void {
    const before = this.conv.blocksOf(messageId);
    this.conv.setBlocks(messageId, blocks);
    for (const b of this.conv.blocksOf(messageId)) {
      const was = before.find((x) => x.index === b.index);
      if (!was || was.status !== b.status || JSON.stringify(was.files ?? null) !== JSON.stringify(b.files ?? null)) this.d.bus.emit("widget.status", { clot, messageId, block: b });
    }
  }

  replaceText(clot: string, messageId: string, text: string, blocks: BlockRow[]): void {
    this.conv.setText(messageId, text);
    this.conv.setBlocks(messageId, blocks);
    const row = this.conv.get(messageId);
    if (row) this.d.bus.emit("message.updated", { clot, message: this.view(row) });
  }

  removeFrom(clot: string, messageId: string): MessageRow[] {
    const row = this.conv.get(messageId);
    if (!row || row.clot !== clot) return [];
    const removed = this.conv.deleteFrom(clot, row.seq);
    for (const r of removed) this.streaming.delete(r.id);
    this.d.bus.emit("message.removed", { clot, from: messageId });
    return removed;
  }

  widgetSubmitted(clot: string, messageId: string, index: number): void {
    const block = this.conv.blocksOf(messageId).find((b) => b.index === index);
    if (block) this.d.bus.emit("widget.status", { clot, messageId, block });
  }
}
