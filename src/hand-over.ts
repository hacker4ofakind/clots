import { randomUUID } from "node:crypto";
import { handoffData } from "./handoff-note.js";
import type { ClotPort } from "./pipeline.js";
import type { Store } from "./store.js";
import { handedOverKey } from "./tools.js";

/** A Clot that can be handed work: an event to look into, or a task. */
export interface HandOverPort extends ClotPort {
  queueTask(task: { id: string; from: string; text: string; byRequest: boolean; outsider: boolean }): Promise<void>;
  queueReply(reply: { id: string; from: string; text: string; parent: string | null; outsider: boolean }): Promise<void>;
}

export interface HandOverDeps {
  store: Store;
  clots: Map<string, HandOverPort>;
  /** Posts a note in a Clot's live channel, with what the UI draws it from. Never throws. */
  note: (clot: string, text: string, data: Record<string, unknown>) => Promise<void>;
}

export interface HandOverRequest {
  from: string;
  to: string;
  /** What the other Clot is to do: its brief, which the user sees folded in the hand-over note. */
  task: string;
  /** An event routed to `from` that moves to `to` with the task. */
  event?: string;
  /** The user asked for it, in a turn their message started. */
  byRequest: boolean;
  /** The turn it comes from carries an outsider's text; so does the work it hands over. */
  outsider: boolean;
  /** The hand-over the giver's own turn was for, when it was. */
  parent?: string;
}

/**
 * Hands work to another Clot: a task, with the event it is about when there is one (the event then belongs to the other Clot, and
 * triage does not run again). Both chats get a hand-over note, whose text is the task. There is no ask: it is undone by handing back.
 */
export async function handOver(d: HandOverDeps, r: HandOverRequest): Promise<string> {
  const { from, to, task, byRequest } = r;
  if (to === from) return "Refused: that is you. Name another Clot.";
  const port = d.clots.get(to);
  if (!port) return `Refused: there is no Clot named ${to}. The Clots are: ${[...d.clots.keys()].join(", ")}.`;
  if (task.trim() === "") return "Refused: say what the other Clot is to do.";
  const note = async () => {
    await d.note(from, task, handoffData(from, to, "to"));
  };
  const id = randomUUID();
  if (r.event === undefined) {
    d.store.createHandoff({ id, giver: from, receiver: to, byRequest, parent: r.parent ?? null });
    await note();
    await port.queueTask({ id, from, text: task, byRequest, outsider: r.outsider });
    return `Handed to ${to}, who will look into it. Tell the user in your reply if it matters to them; do not wait for ${to}.`;
  }
  const event = d.store.getEvent(r.event);
  if (!event) return `Refused: there is no event with the ID ${r.event}. Use the id line of the event's block.`;
  if (event.clot !== from) return "Refused: that event was not routed to you.";
  d.store.createHandoff({ id, giver: from, receiver: to, byRequest, parent: r.parent ?? null });
  d.store.setEventClot(event.id, to);
  // Still waiting in this Clot's queue, it would be looked into here as well. One already running is left to its turn.
  d.store.withdrawPendingEvent(from, event.id);
  // Outside a turn the user's message started, an event is handed over once.
  if (!byRequest) d.store.setState(handedOverKey(event.id), from);
  await note();
  await port.queueEvent(event, task, true, { id, from, byRequest });
  return `Handed to ${to}. If this shows a pattern (every mail to one address, a word in every title), propose a routing rule with rulebook_routing.`;
}

/**
 * What a Clot wrote on work it was handed goes back to the Clot that handed it over: a note in each chat, whose text is the report, and
 * a turn for the giver to read it. It is called after every turn the work causes, the first and the ones a worker finishing wakes, so the
 * giver hears where it stands each time. A giver that is gone (the Clot was deleted) hears nothing.
 */
export async function reportHandoff(d: HandOverDeps, handoffId: string, text: string, outsider: boolean): Promise<void> {
  const handoff = d.store.getHandoff(handoffId);
  const giver = handoff === undefined ? undefined : d.clots.get(handoff.giver);
  if (handoff === undefined || giver === undefined) return;
  await d.note(handoff.receiver, text, handoffData(handoff.receiver, handoff.giver, "to", "report"));
  await giver.queueReply({ id: randomUUID(), from: handoff.receiver, text, parent: handoff.parent, outsider });
}
